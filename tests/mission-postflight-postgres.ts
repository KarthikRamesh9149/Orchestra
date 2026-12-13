import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { lineageDigest, runIdentity, selectedDigest } from "../src/lib/retrieval/lineage-digest.js";

// Exercise the signed HTTP commands against the desktop runtime role. The
// builder connection observes actual waits, controls their order, and checks
// the committed rows and receipts independently of each HTTP response.
export async function verifyPostflight(
  db: PrismaClient, sql: (text: string) => string,
  engine: Awaited<ReturnType<typeof createLocalEngine>>, projectId: string, orgId: string, packId: string
) {
  const sign = async (role: "dev" | "manager", canApproveTruthChanges = false) => {
    const email = randomUUID() + "@example.invalid";
    const { id: userId } = await db.user.create({ data: { orgId, email, normalizedEmail: email,
      displayName: "Postflight " + role, globalRole: "member", workspaceRoleDefault: role } });
    const key = { organizationId: orgId, userId };
    await db.organizationMembership.upsert({ where: { organizationId_userId: key }, update: {},
      create: { ...key, globalRole: "member", workspaceRoleDefault: role } });
    const { id: memberId } = await db.projectMember.create({ data: { projectId, userId, projectRole: role, canApproveTruthChanges } });
    const session = await db.refreshToken.create({ data: { userId, orgId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 600_000) } });
    const jwt = engine.app.jwt.sign({ typ: "access", orgId, userId, sessionId: session.sessionId, exp: Math.floor(Date.now() / 1000) + 300 });
    const request = async (url: string, payload?: object, method: "PATCH" | "POST" | "GET" | "DELETE" = payload ? "POST" : "GET") =>
      engine.app.inject({ method, url: "/v1/projects/" + projectId + "/agent-runs" + url, payload,
        headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + jwt } });
    return { request, userId, memberId, sessionId: session.id };
  };
  const author = await sign("dev");
  const manager = await sign("manager");
  const delegate = await sign("dev", true);
  const observe = async (id: string) => db.agentRun.findUniqueOrThrow({ where: { id } });
  const receipts = (id: string) => db.auditEvent.findMany({ where: {
    orgId, projectId, entityType: "agent_run", entityId: id, eventType: { not: "agent_run_created" }
  } });
  const fresh = async (owner = author, fields: object = {}) => {
    const created = await owner.request("", { status: "completed", taskTitle: "Verify release evidence", taskType: "implementation",
      commitSha: "a".repeat(40), testStatus: "passed", testsRun: ["unit"], prUrl: "https://example.invalid/change/1", ...fields });
    assert.equal(created.statusCode, 201);
    const id: string = created.json().data.id;
    const before = await observe(id);
    const path = "/" + id;
    const view = await manager.request(path);
    assert.equal(view.statusCode, 200);
    const reviewedDigest: string = view.json().data.reviewDigest;
    return {
      id, path, before, reviewedDigest,
      review: (reviewer = manager, reviewResult = "accepted") => reviewer.request(path + "/review", { reviewResult, reviewedDigest }),
      edit: () => owner.request(path, { commitSha: "b".repeat(40), testsRun: ["modified"], prUrl: "https://example.invalid/change/2" }, "PATCH"),
      change: () => owner.request(path + "/status", { status: "running" })
    };
  };
  type Command = () => ReturnType<typeof author.request>;
  const blocked = async (id: string, commands: Command[], during?: (tx: Prisma.TransactionClient) => Promise<unknown>,
    at: "run" | "audit" = "run") => {
    const requests: ReturnType<Command>[] = [];
    await db.$transaction(async tx => {
      if (at === "audit") await tx.$queryRaw`SELECT pg_advisory_xact_lock(81051617)::text`;
      else await tx.$queryRaw`SELECT id FROM agent_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const pattern = at === "audit" ? "%INSERT INTO%audit_events%" : "%agent_runs%";
      for (const command of commands) {
        requests.push(command());
        const deadline = Date.now() + 4_000;
        for (;;) {
          const [row] = await db.$queryRaw<Array<{ count: number }>>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock' AND query ILIKE ${pattern}`;
          if (row.count === requests.length) break;
          assert.ok(Date.now() <= deadline, "Postflight command did not wait on " + at);
          await delay(8);
        }
      }
      await during?.(tx);
    }, { timeout: 12_000 });
    return Promise.all(requests);
  };
  const failures: string[] = [];
  const check = (ok: boolean, label: string) => { if (!ok) failures.push(label); };
  for (const contender of ["reject", "edit", "status"] as const) {
    const run = await fresh();
    const [won, lost] = await blocked(run.id, [run.review,
      contender === "reject" ? () => run.review(delegate, "rejected") : contender === "edit" ? run.edit : run.change]);
    const row = await observe(run.id);
    const events = await receipts(run.id);
    check(won.statusCode === 200 && lost.statusCode === 409 && lost.json().error.code === "agent_run_changed" &&
      row.status === "accepted" && row.humanReviewResult === "accepted" &&
      row.createdByUserId === author.userId && row.reviewedByUserId === manager.userId && !!row.reviewedAt &&
      !row.requiresHumanReview && !row.unverifiedClaims && row.commitSha === run.before.commitSha && row.prUrl === run.before.prUrl &&
      lineageDigest(row.testsRunJson) === lineageDigest(run.before.testsRunJson) && events.length === 1 &&
      events[0].eventType === "agent_run_accepted" && events[0].actorUserId === manager.userId, "review then " + contender);
    const payload = events[0]?.payloadJson as { reviewedDigest?: string; resultDigest?: string } | undefined;
    check(!!run.reviewedDigest && run.reviewedDigest === lineageDigest(run.before) &&
      payload?.reviewedDigest === run.reviewedDigest && payload.resultDigest === selectedDigest(row, runIdentity),
      "evidence receipt " + contender);
  }
  for (const contender of ["edit", "status"] as const) {
    const run = await fresh();
    const [won, lost] = await blocked(run.id, [contender === "edit" ? run.edit : run.change, run.review]);
    const row = await observe(run.id);
    check(won.statusCode === 200 && lost.statusCode === 409 && lost.json().error.code === "agent_run_changed" &&
      row.humanReviewResult === "unreviewed" &&
      row.reviewedAt === null && row.reviewedByUserId === null && (await receipts(run.id)).length === 1, contender + " then review");
  }
  const negative = await fresh();
  const [rejected, tooLate] = await blocked(negative.id, [() => negative.review(delegate, "rejected"), negative.review]);
  const original = await observe(negative.id);
  check(rejected.statusCode === 200 && tooLate.statusCode === 409 && original.reviewedByUserId === delegate.userId &&
    original.status === "rejected" && original.humanReviewResult === "rejected" && original.unverifiedClaims &&
    !original.requiresHumanReview && (await receipts(negative.id)).length === 1, "delegated rejection then manager approval");
  const privateRun = await fresh(author, { promptSource: "external", visibility: "redacted", promptSent: "PRIVATE INPUT",
    fullOutput: "PRIVATE OUTPUT", docsUpdated: ["plan.md"], possibleProductBrainImplications: true });
  const patched = await author.request(privateRun.path, { branchName: "release" }, "PATCH");
  const saved = await observe(privateRun.id);
  check(patched.statusCode === 200 && !patched.body.includes("PRIVATE") && patched.json().data.promptHash === null &&
    patched.json().data.visibility === "redacted" && saved.visibility === "redacted" &&
    saved.promptSource === "external" && saved.fullOutput === "PRIVATE OUTPUT" && saved.possibleProductBrainImplications &&
    lineageDigest(saved.testsRunJson) === lineageDigest(["unit"]) && lineageDigest(saved.docsUpdatedJson) === lineageDigest(["plan.md"]),
    "omitted evidence and redaction survive partial patch");
  const pending = await fresh(author, { status: "running" });
  check((await pending.review()).statusCode === 409 && !(await receipts(pending.id)).length, "unfinished acceptance");
  const stale = await fresh();
  await db.agentRun.update({ where: { id: stale.id }, data: { fullOutput: "Replaced evidence", updatedAt: stale.before.updatedAt } });
  check((await stale.review()).statusCode === 409 && !(await receipts(stale.id)).length, "same-time stale evidence");
  const absent = await fresh();
  check((await manager.request(absent.path + "/review", { reviewResult: "accepted" })).statusCode === 400 &&
    !(await receipts(absent.id)).length, "missing reviewed digest");
  const self = await fresh(manager);
  check((await self.review()).statusCode === 409 && !(await receipts(self.id)).length, "self-review");
  const revoked = await fresh();
  const [denied] = await blocked(revoked.id, [() => revoked.review(delegate)], tx =>
    tx.projectMember.update({ where: { id: delegate.memberId }, data: { canApproveTruthChanges: false } }));
  check(denied.statusCode === 403 && denied.json().error.code === "truth_approver_required" &&
    (await observe(revoked.id)).reviewedAt === null && !(await receipts(revoked.id)).length,
    "delegation revoked while waiting");
  const archived = await fresh();
  const [old] = await blocked(archived.id, [archived.review], tx =>
    tx.agentRun.update({ where: { id: archived.id }, data: { status: "archived", archivedAt: new Date() } }));
  check(old.statusCode === 409 && (await observe(archived.id)).status === "archived" && !(await receipts(archived.id)).length,
    "archived while waiting");
  sql(`CREATE FUNCTION postflight_outage() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic Postflight audit outage'; END $$;
      CREATE TRIGGER postflight_outage BEFORE INSERT ON audit_events FOR EACH ROW
      WHEN (NEW.event_type IN ('agent_run_accepted','agent_run_updated','agent_run_status_changed'))
      EXECUTE FUNCTION postflight_outage();`);
  try {
    for (const command of ["edit", "change", "review"] as const) {
      const run = await fresh();
      const result = await run[command]();
      check(result.statusCode === 500 && lineageDigest(await observe(run.id)) === lineageDigest(run.before) &&
        !(await receipts(run.id)).length, "audit rollback " + command);
    }
  } finally {
    sql("DROP TRIGGER postflight_outage ON audit_events; DROP FUNCTION postflight_outage();");
  }
  sql(`CREATE FUNCTION delay_postflight() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(81051617); RETURN NEW; END $$;
      CREATE TRIGGER delay_postflight BEFORE INSERT ON audit_events FOR EACH ROW
      WHEN (NEW.event_type='agent_run_accepted') EXECUTE FUNCTION delay_postflight();`);
  try {
    const linked = await fresh(author, { contextPackId: packId, promptSource: "context_pack" });
    const [withdrawn] = await blocked(linked.id, [linked.review], tx =>
      tx.agentContextPack.update({ where: { id: packId }, data: { status: "archived", archivedAt: new Date() } }), "audit");
    check(withdrawn.statusCode === 409 && withdrawn.json().error.code === "source_access_changed" &&
      lineageDigest(await observe(linked.id)) === lineageDigest(linked.before) && !(await receipts(linked.id)).length,
      "linked Preflight withdrawn during audit");
    const approver = await sign("dev", true);
    const live = await fresh();
    const [demoted] = await blocked(live.id, [() => live.review(approver)], tx =>
      tx.projectMember.update({ where: { id: approver.memberId }, data: { canApproveTruthChanges: false } }), "audit");
    check(demoted.statusCode === 403 && lineageDigest(await observe(live.id)) === lineageDigest(live.before) &&
      !(await receipts(live.id)).length, "delegation revoked during audit");
    await db.projectMember.update({ where: { id: approver.memberId }, data: { canApproveTruthChanges: true } });
    const replaced = await fresh();
    const [changed] = await blocked(replaced.id, [() => replaced.review(approver)], async tx => {
      await tx.projectMember.delete({ where: { id: approver.memberId } });
      await tx.projectMember.create({ data: { userId: approver.userId, projectId, projectRole: "dev", canApproveTruthChanges: true } });
    }, "audit");
    check(changed.statusCode === 409 && lineageDigest(await observe(replaced.id)) === lineageDigest(replaced.before) &&
      !(await receipts(replaced.id)).length, "grant retired and reissued during audit");
  } finally {
    sql("DROP TRIGGER delay_postflight ON audit_events; DROP FUNCTION delay_postflight();");
  }
  const retired = await fresh();
  check((await delegate.request(retired.path + "/archive", {})).statusCode === 403 &&
    (await author.request(retired.path + "/archive", {})).statusCode === 200 &&
    (await retired.edit()).statusCode === 409 && (await author.request(retired.path, undefined, "DELETE")).statusCode === 200 &&
    (await author.request(retired.path)).statusCode === 404 &&
    !(await manager.request("?status=deleted")).body.includes(retired.id),
    "archive and soft-delete remain owner-controlled and irreversible through mutation routes");
  const signedOut = await fresh();
  const [loggedOut] = await blocked(signedOut.id, [signedOut.edit], tx =>
    tx.refreshToken.update({ where: { id: author.sessionId }, data: { revokedAt: new Date() } }));
  check(loggedOut.statusCode === 409 && loggedOut.json().error.code === "source_access_changed" &&
    lineageDigest(await observe(signedOut.id)) === lineageDigest(signedOut.before) &&
    !(await receipts(signedOut.id)).length, "owner signed out while waiting");
  assert.deepEqual(failures, []);
  console.log("PASS signed Postflight serialized opposing decisions, edits and status changes in both orders with exact audit digests");
  console.log("PASS partial edit preserved redaction and tests, late Preflight loss, revoked or reissued grants during audit rolled back together");
  console.log("PASS stale same-clock evidence, missing pin, self-review, archive, delegation loss, sign-out and all three audit outages denied without mutation");
}
