import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";

// Only the disposable mission-decisions runner has the builder connection
// used for the trigger. All requests use the regular signed runtime role.
export async function verifyDashboardDelivery(
  db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>, sql: (query: string) => string
) {
  const home = await db.organization.create({ data: { name: "Dashboard home", slug: "dashboard-home" } });
  const org = await db.organization.create({ data: { name: "Dashboard secondary", slug: "dashboard-secondary" } });
  const password = randomUUID() + randomUUID();
  const passwordHash = await hashPassword(password, 4);
  const person = async (name: string, role: "dev" | "manager") => {
    const email = name + "@dashboard.invalid";
    const user = await db.user.create({ data: { orgId: home.id, email, normalizedEmail: email, displayName: name,
      globalRole: "member", workspaceRoleDefault: "dev", passwordHash } });
    const key = { organizationId: home.id, userId: user.id };
    await db.organizationMembership.upsert({ where: { organizationId_userId: key },
      create: { ...key, globalRole: "member", workspaceRoleDefault: "dev" }, update: { isActive: true } });
    const membership = await db.organizationMembership.create({ data: { organizationId: org.id, userId: user.id,
      globalRole: "member", workspaceRoleDefault: role } });
    return { email, id: user.id, membership: { id: membership.id } };
  };
  const actor = await person("dashboard-reader", "manager");
  const peer = await person("dashboard-peer", "dev");
  const project = await db.project.create({ data: {
    orgId: org.id, name: "Dashboard permitted", slug: "dashboard-permitted", status: "active", createdBy: actor.id,
    members: { create: [{ userId: actor.id, projectRole: "manager" }, { userId: peer.id, projectRole: "dev" }] }
  } });
  const other = await db.project.create({ data: {
    orgId: org.id, name: "Dashboard unassigned", slug: "dashboard-unassigned", status: "active", createdBy: peer.id,
    members: { create: [{ userId: peer.id, projectRole: "manager" }] }
  } });
  const projectId = project.id;
  const grant = { projectId_userId: { projectId, userId: actor.id } };
  const path = "/v1/projects/" + projectId + "/dashboard";
  const general = "/v1/dashboard/general";
  const { accessToken } = await engine.context.services.authService.login({ email: actor.email, password, sessionMode: "bearer" });
  const headers = { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + accessToken };
  const switched = await engine.app.inject({ method: "POST", url: "/v1/me/workspaces/switch", headers, payload: { projectId } });
  assert.equal(switched.statusCode, 200, "dashboard workspace switch");
  assert.equal(switched.json().data.user.orgId, org.id);
  headers.authorization = "Bearer " + switched.json().data.accessToken;
  const read = async (url: string) => engine.app.inject({ method: "GET", url, headers });
  const permitted = async (url: string) => {
    const response = await read(url);
    assert.equal(response.statusCode, 200, "dashboard baseline " + (response.json().error?.code ?? ""));
    return response.json().data;
  };
  const initial = await permitted(general);
  assert.deepEqual(initial.summary.orgRoleBreakdown, { manager: 1, dev: 1 });
  assert.equal(initial.summary.orgHeadcount, 2);
  assert.deepEqual(initial.projects.map((row: { projectId: string }) => row.projectId), [projectId]);
  assert.ok(!JSON.stringify(initial).includes(other.name));
  await db.organizationMembership.update({ where: peer.membership, data: { workspaceRoleDefault: "client" } });
  const changed = await permitted(general);
  assert.deepEqual(changed.summary.orgRoleBreakdown, { manager: 1, client: 1 });
  assert.equal(changed.projects[0].team.headcount, 1);
  assert.equal((await permitted(path)).project.memberCount, 1);
  await db.organizationMembership.update({ where: peer.membership, data: { isActive: false } });
  assert.equal((await permitted(general)).summary.orgHeadcount, 1);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: actor.id } })).workspaceRoleDefault, "dev");
  console.log("PASS signed secondary manager saw scoped projects, effective membership counts and isolated peer downgrade");

  const wait = async (url: string, event: string, change: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    sql(`CREATE FUNCTION dashboard_audit_wait() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(76245428); RETURN NEW; END $$;
      CREATE TRIGGER dashboard_audit_wait BEFORE INSERT ON audit_events FOR EACH ROW
        WHEN (NEW.event_type='${event}' AND NEW.actor_user_id='${actor.id}') EXECUTE FUNCTION dashboard_audit_wait();`);
    const pending: ReturnType<typeof read>[] = [];
    try {
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(76245428)::text`;
        pending.push(read(url));
        const end = Date.now() + 6500;
        for (;;) {
          const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=76245428 AND NOT granted) AS waiting`;
          if (row.waiting) break;
          if (Date.now() > end) assert.fail("Dashboard did not wait at the selected audit event");
          await delay(10);
        }
        await change(tx);
      }, { timeout: 10000 });
      return await pending[0];
    } finally {
      sql("DROP TRIGGER dashboard_audit_wait ON audit_events; DROP FUNCTION dashboard_audit_wait();");
    }
  };
  const opened = "dashboard.fde_readiness.viewed", section = "dashboard.fde_readiness.section_viewed";
  const record = (title: string) => db.decisionRecord.create({ data: {
    projectId, title, statement: title, status: "accepted", acceptedBy: actor.id, acceptedAt: new Date()
  } });
  await record("Independent approved decision");
  const withdrawn = await record("Removed approval");
  assert.equal((await permitted(path)).decisionLog.acceptedDecisionCount, 2);
  const fresh = await wait(path + "/readiness", section, tx =>
    tx.decisionRecord.update({ where: { id: withdrawn.id }, data: { acceptedBy: null } }));
  assert.equal(fresh.statusCode, 200);
  assert.equal(fresh.json().data.data.decisionsToday.value, 1);
  assert.equal((await permitted(path)).decisionLog.acceptedDecisionCount, 1);
  console.log("PASS section audit wait observed withdrawn approval and retained the independently approved decision");


  // Let the signed request reach its last data read before committing a
  // withdrawal from another connection. The reader must not return the
  // projection it already prepared, even when the last result is empty.
  const target = "/v1/projects/" + projectId;
  const waitForRead = async (url: string, table: string, change: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    let pending!: ReturnType<typeof read>;
    await db.$transaction(async tx => {
      // Names are constants from this test only, never request parameters.
      await tx.$executeRaw(Prisma.sql`LOCK TABLE ${Prisma.raw(table)} IN ACCESS EXCLUSIVE MODE`);
      pending = read(url);
      const end = Date.now() + 6500;
      for (;;) {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='relation' AND NOT granted
            AND relation=${table}::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
        if (row.waiting) break;
        if (Date.now() > end) assert.fail("Dashboard did not wait on " + table);
        await delay(10);
      }
      await change(tx);
    }, { timeout: 10000 });
    return pending;
  };
  const aliases = ["/mission-control", "/dashboard/mission-control"];
  const simultaneous = await Promise.all(Array.from({ length: 4 }, (_, index) =>
    read(target + aliases[index % aliases.length])));
  assert.deepEqual(simultaneous.map(response => response.statusCode), [200, 200, 200, 200],
    "independent Mission Control viewers should not cause one another to fail");
  let updates = 0;
  const unrelatedChanges = (async () => {
    while (updates < 40) {
      await db.project.update({ where: { id: other.id }, data: { description: "Private draft " + updates++ } });
      await delay(2);
    }
  })();
  const concurrent = await read(target + aliases[0]);
  await unrelatedChanges;
  assert.equal(concurrent.statusCode, 200, "an unrelated project may keep changing while the dashboard is built");
  assert.ok(!concurrent.body.includes("Private draft"));
  console.log("PASS four concurrent dashboard readers and unrelated project writes");
  const pendingReads = [
    ...aliases.map(alias => [alias, "socrates_messages"]),
    ["/activity", "communication_sync_runs"], ["/recent-changes", "live_doc_section_revisions"],
    ["/socrates/recent-queries", "socrates_messages"], ["/calendar-events", "project_events"],
    ["/github/preview", "github_repository_project_links"]
  ];
  const failures: string[] = [];
  const checkDenial = (label: string, response: Awaited<ReturnType<typeof read>>) => {
    if (![401, 403].includes(response.statusCode) || response.json().data !== null ||
        response.body.includes(project.name) || response.body.includes(peer.email) ||
        !String(response.headers["cache-control"]).includes("no-store")) {
      failures.push(label + " returned " + response.statusCode);
    }
  };
  for (const [suffix, table] of pendingReads) {
    await permitted(target + suffix);
    const response = await waitForRead(target + suffix, table, tx =>
      tx.projectMember.update({ where: grant, data: { isActive: false } }));
    await db.projectMember.update({ where: grant, data: { isActive: true } });
    checkDenial(suffix + " membership", response);
    await permitted(target + suffix);
  }
  const meeting = await db.projectEvent.create({ data: {
    projectId, orgId: org.id, createdBy: actor.id, title: "Withdrawn viewer meeting",
    startsAt: new Date(Date.now() + 3600000), timezone: "UTC", eventType: "meeting"
  } });
  for (const alias of aliases) {
    const url = target + alias;
    assert.ok(JSON.stringify(await permitted(url)).includes(meeting.title));
    const changed = await waitForRead(url, "socrates_messages", tx =>
      tx.projectEvent.update({ where: { id: meeting.id }, data: { title: "Replacement meeting" } }));
    if (changed.body.includes(meeting.title) || ![200, 403, 409, 503].includes(changed.statusCode))
      failures.push(alias + " retained earlier meeting");
    assert.ok(JSON.stringify(await permitted(url)).includes("Replacement meeting"));
    await db.projectEvent.update({ where: { id: meeting.id }, data: { title: meeting.title } });
    const response = await waitForRead(url, "socrates_messages", tx =>
      tx.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "client" } }));
    await db.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "manager" } });
    checkDenial(alias + " workspace role", response);
    const revoked = await waitForRead(url, "socrates_messages", tx =>
      tx.refreshToken.updateMany({ where: { userId: actor.id, orgId: org.id, revokedAt: null }, data: { revokedAt: new Date() } }));
    checkDenial(alias + " session", revoked);
    const login = await engine.context.services.authService.login({ email: actor.email, password, sessionMode: "bearer" });
    headers.authorization = "Bearer " + login.accessToken;
    const active = await engine.app.inject({ method: "POST", url: "/v1/me/workspaces/switch", headers, payload: { projectId } });
    assert.equal(active.statusCode, 200);
    headers.authorization = "Bearer " + active.json().data.accessToken;
    await permitted(url);
  }
  const revokedDecision = await record("Withdrawn during final aggregate");
  assert.equal((await permitted(path)).decisionLog.acceptedDecisionCount, 2);
  const aggregate = await waitForRead(path, "project_editor_connectors", tx =>
    tx.decisionRecord.update({ where: { id: revokedDecision.id }, data: { acceptedBy: null } }));
  if (aggregate.body.includes(revokedDecision.title) || !(aggregate.statusCode === 200
    ? aggregate.json().data.decisionLog.acceptedDecisionCount === 1 : [403, 409, 503].includes(aggregate.statusCode)))
    failures.push("aggregate retained withdrawn approval");
  assert.equal((await permitted(path)).decisionLog.acceptedDecisionCount, 1);
  assert.deepEqual(failures, [], "viewer and source changes during final reads");
  console.log("PASS signed Mission Control aliases and standalone feeds denied final-read revocations, meeting replacements and aggregate source loss");

  const denied = async (url: string, event: string, change: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const response = await wait(url, event, change);
    assert.equal(response.statusCode, 403, "dashboard grant withdrawal");
    assert.equal(response.json().data, null);
    assert.ok(!response.body.includes(project.name));
    assert.match(String(response.headers["cache-control"]), /no-store/);
  };
  await denied(general, "dashboard_general_opened", tx =>
    tx.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "dev" } }));
  await db.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "manager" } });
  const removed = await wait(general, "dashboard_general_opened", tx =>
    tx.projectMember.update({ where: grant, data: { isActive: false } }));
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().data.summary.activeProjectCount, 0);
  assert.ok(!removed.body.includes(project.name));
  await db.projectMember.update({ where: grant, data: { isActive: true } });
  await denied(path, opened, tx => tx.projectMember.update({ where: grant, data: { isActive: false } }));
  await db.projectMember.update({ where: grant, data: { isActive: true } });
  await denied(path + "/readiness", section, tx =>
    tx.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "client" } }));
  await db.organizationMembership.update({ where: actor.membership, data: { workspaceRoleDefault: "manager" } });
  await denied(path, opened, tx => tx.organizationMembership.update({ where: actor.membership, data: { isActive: false } }));
  await db.organizationMembership.update({ where: actor.membership, data: { isActive: true } });
  await denied(path, opened, tx => tx.project.update({ where: { id: projectId }, data: { status: "archived" } }));
  await db.project.update({ where: { id: projectId }, data: { status: "active" } });
  await denied(path + "/readiness", section, async tx => {
    const result = await tx.refreshToken.updateMany({ where: { userId: actor.id, orgId: org.id, revokedAt: null },
      data: { revokedAt: new Date() } });
    assert.equal(result.count, 1);
  });
  console.log("PASS general, project and section audit waits rejected lost manager, membership, workspace, project and session authority");
}
