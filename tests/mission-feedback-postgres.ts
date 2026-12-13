// Only run through scripts/desktop/mission-decisions.ts --feedback, in its new socket-only cluster.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { sealLineage } from "../src/lib/retrieval/lineage.js";

export async function verifyFeedback(db: PrismaClient, options: { databaseUrl: string; installationRoot: string },
  sql: (input: string) => string) {
  const root = new URL(options.databaseUrl).searchParams.get("host");
  assert(root && /^\/(?:private\/)?tmp\/orch-dec-[a-zA-Z0-9]+$/.test(root));
  assert.equal(options.installationRoot, join(root, "app"));
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(sql("SELECT count(*) FROM projects").trim(), "0");
  const engine = await createLocalEngine(options);
  try {
    const org = await db.organization.create({ data: { name: "Feedback fixture", slug: "feedback-qa" } });
    const email = "feedback@example.invalid";
    const password = randomUUID() + randomUUID();
    const roles = { globalRole: "owner" as const, workspaceRoleDefault: "manager" as const };
    const { id: userId } = await db.user.create({ data: {
      orgId: org.id, email, normalizedEmail: email, displayName: "Feedback owner", ...roles,
      passwordHash: await hashPassword(password, 4)
    } });
    const key = { organizationId: org.id, userId };
    const membership = await db.organizationMembership.upsert({
      where: { organizationId_userId: key }, create: { ...key, ...roles }, update: roles
    });
    const auth = await engine.context.services.authService.login({ email, password, sessionMode: "bearer" });
    const headers = { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + auth.accessToken };
    const { id: projectId } = await engine.context.services.projectService.createProject({
      name: "Feedback project", orgId: org.id, actorUserId: userId
    });
    const session = await db.socratesSession.create({ data: { projectId, userId, pageContext: "dashboard_general" } });
    const context = await db.projectContextEntry.create({ data: {
      orgId: org.id, projectId, type: "manual_note", title: "Fixture", body: "First source", bodyHash: "first",
      createdByUserId: userId, updatedByUserId: userId
    } });
    const seal = await sealLineage(db, projectId, userId, [{ kind: "project_context", id: context.id }]);
    // The same transaction can create more than one audit event. PostgreSQL
    // timestamps can also differ below JavaScript Date resolution.
    const auditUrl = `/v1/projects/${projectId}/audit-events`;
    const events = ["000620", "000620", "000411", "000002"].map((fraction, index) => ({
      id: "8264bd58-6605-4b18-a881-00000000000" + (4 - index), fraction
    }));
    const auditPage = (cursor = "", eventType = "change_proposal_created") => engine.app.inject({
      method: "GET", headers, url: auditUrl + "?limit=1&eventType=" + eventType +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")
    });
    await db.$transaction(async tx => {
      for (const { id, fraction } of events) {
        await tx.$executeRaw`INSERT INTO audit_events (id, project_id, org_id, actor_user_id, event_type, entity_type, payload_json, created_at)
          VALUES (${id}::uuid, ${projectId}::uuid, ${org.id}::uuid, ${userId}::uuid, 'change_proposal_created',
            'spec_change_proposal', ${JSON.stringify({ newUnderstanding: { statement: "Retired fixture text" }, proposalType: "decision_change" })}::jsonb,
            ${"2025-01-01T10:10:00." + fraction + "Z"}::timestamptz)`;
      }
    });
    await db.projectContextEntry.update({ where: { id: context.id }, data: { status: "deleted" } });
    const observed: string[] = [];
    let pageCursor = "", initialCursor = "";
    let hadPrivateText = false;
    for (let n = 0; n <= events.length; n++) {
      const page = await auditPage(pageCursor);
      assert.equal(page.statusCode, 200);
      hadPrivateText ||= page.body.includes("Retired fixture text");
      const { data, meta } = page.json();
      observed.push(...data.map((row: { id: string }) => row.id));
      if (!meta.hasMore) { assert.equal(meta.nextCursor, null); break; }
      assert(meta.nextCursor && meta.nextCursor !== pageCursor);
      pageCursor = meta.nextCursor;
      initialCursor ||= pageCursor;
    }
    assert.deepEqual(observed, events.map(event => event.id));
    assert.equal(hadPrivateText, false);
    assert.equal((await auditPage(initialCursor, "change_proposal_updated")).statusCode, 400);
    assert.equal((await auditPage("2025-01-01T10:10:01.000Z")).json().data[0].id, events[0].id);
    await db.projectContextEntry.update({ where: { id: context.id }, data: { status: "active" } });
    console.log("PASS signed filtered audit pages retained matched and submillisecond rows, omitted source content");
    const alternate = await sealLineage(db, projectId, userId, [{ kind: "project", id: projectId }]);
    const answer = await db.socratesMessage.create({ data: {
      sessionId: session.id, role: "assistant", responseStatus: "completed", content: "Original answer",
      answerPayloadJson: { __lineage: seal }
    } });
    const citation = await db.socratesCitation.create({ data: {
      projectId, assistantMessageId: answer.id, citationType: "project_context", refId: context.id,
      label: "Original citation", orderIndex: 0
    } });
    const request = (helpful = false) => engine.app.inject({
      method: "POST", headers,
      url: `/v1/projects/${projectId}/socrates/sessions/${session.id}/messages/${answer.id}/feedback`,
      payload: helpful ? { reason: "helpful" } : { reason: "incorrect", correctionText: "Private correction" }
    });
    const state = async () => ({
      feedback: await db.socratesResponseFeedback.findMany({ where: { assistantMessageId: answer.id } }),
      audits: await db.auditEvent.count({ where: { projectId, eventType: "socrates_response_feedback_recorded" } })
    });

    const failures: string[] = [];
    sql("REVOKE INSERT ON audit_events FROM decision_runtime");
    try {
      const failed = await request();
      assert.equal(failed.statusCode, 500);
      if ((await state()).feedback.length !== 0) failures.push("audit failure left feedback");
      else console.log("PASS a failed audit rolled back the new feedback");
    } finally {
      sql("GRANT INSERT ON audit_events TO decision_runtime");
    }
    assert.equal((await request(true)).statusCode, 200);
    const baseline = await state();
    assert.equal(baseline.feedback.length, 1);
    assert.equal(baseline.feedback[0].reason, "helpful");
    assert.equal(baseline.audits, 1);
    console.log("PASS signed feedback and audit committed together");

    // Wait for the runtime query itself. Both races start after the original
    // authorization, one before the upsert and the other after it.
    const race = async (name: string, stage: "feedback" | "audit", change: (tx: Prisma.TransactionClient) => Promise<unknown>,
      restore?: () => Promise<unknown>) => {
      const before = await state();
      const pending: ReturnType<typeof request>[] = [];
      await db.$transaction(async tx => {
        if (stage === "feedback") await tx.$executeRaw`LOCK TABLE socrates_response_feedback IN SHARE MODE`;
        else await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        const pattern = stage === "feedback" ? "%socrates_response_feedback%" : "%audit_events%";
        pending.push(request());
        const deadline = Date.now() + 3000;
        for (;;) {
          const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime'
              AND wait_event_type = 'Lock' AND query ILIKE ${pattern}) AS waiting`;
          if (row.waiting) break;
          if (Date.now() > deadline) assert.fail("Request did not block on " + stage + " for " + name);
          await delay(10);
        }
        await change(tx);
      }, { timeout: 10000 });
      const response = await pending[0];
      if (![401, 403, 404, 409].includes(response.statusCode)) failures.push(name + " returned " + response.statusCode);
      else {
        assert.doesNotMatch(response.body, /Private correction|Original citation/);
        assert.deepEqual(await state(), before, name + " must preserve prior feedback and audit count");
        console.log("PASS " + name + " during blocked " + stage + " rolled back feedback and audit");
      }
      await restore?.();
    };
    const member = { projectId_userId: { projectId, userId } };
    await race("member removal", "feedback",
      tx => tx.projectMember.update({ where: member, data: { isActive: false } }),
      () => db.projectMember.update({ where: member, data: { isActive: true } }));
    await race("workspace client demotion", "audit",
      tx => tx.organizationMembership.update({ where: { id: membership.id }, data: { workspaceRoleDefault: "client" } }),
      () => db.organizationMembership.update({ where: { id: membership.id }, data: { workspaceRoleDefault: "manager" } }));
    await race("project archive", "audit",
      tx => tx.project.update({ where: { id: projectId }, data: { status: "archived" } }),
      () => db.project.update({ where: { id: projectId }, data: { status: "active" } }));
    await race("source withdrawal", "audit",
      tx => tx.projectContextEntry.update({ where: { id: context.id }, data: { status: "deleted" } }),
      () => db.projectContextEntry.update({ where: { id: context.id }, data: { status: "active" } }));
    await race("independently readable replacement seal", "audit",
      tx => tx.socratesMessage.update({ where: { id: answer.id }, data: { answerPayloadJson: { __lineage: alternate } } }),
      () => db.socratesMessage.update({ where: { id: answer.id }, data: { answerPayloadJson: { __lineage: seal } } }));
    await race("answer change with unchanged seal", "feedback",
      tx => tx.socratesMessage.update({ where: { id: answer.id }, data: { content: "Replacement" } }),
      () => db.socratesMessage.update({ where: { id: answer.id }, data: { content: answer.content } }));
    await race("citation replacement", "audit",
      tx => tx.socratesCitation.update({ where: { id: citation.id }, data: { label: "Replacement" } }),
      () => db.socratesCitation.update({ where: { id: citation.id }, data: { label: citation.label } }));
    const corrected = await request();
    assert.equal(corrected.statusCode, 200);
    const current = await state();
    assert.equal(current.feedback.length, 1);
    assert.equal(current.feedback[0].id, baseline.feedback[0].id);
    assert.equal(current.feedback[0].correctionText, "Private correction");
    if (!failures.length) assert.equal(current.audits, 2);
    console.log("PASS eligible feedback update preserved its identity");
    await race("logout", "audit",
      tx => tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }));
    assert.ok([401, 403].includes((await auditPage(initialCursor)).statusCode));
    assert.deepEqual(failures, []);
  } finally {
    await engine.close();
  }
}
