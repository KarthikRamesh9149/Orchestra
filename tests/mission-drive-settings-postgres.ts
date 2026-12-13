import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import type { GoogleDriveService } from "../src/modules/google-drive/service.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { authorizeDocumentEvidence } from "../src/lib/retrieval/source-access.js";
import { hostedDriveScope } from "../src/lib/retrieval/sparse/drive.js";

// Run only within --drive on its private socket cluster. These PATCH calls
// use the signed HTTP route and restricted role. The observer holds real
// database locks, never timing sleeps to predict when either writer starts.
export async function verifyDriveSettings(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  observer: GoogleDriveService, { userId, email, projectId, orgId, connectionId, versions }: {
    userId: string; email: string; projectId: string; orgId: string; connectionId: string; versions: [string, string];
  }) {
  const { prisma, services } = engine.context;
  const password = randomUUID() + randomUUID();
  await db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password, 4) } });
  const signIn = () => services.authService.login({ email, password, sessionMode: "bearer" });
  const patch = async (session: Awaited<ReturnType<typeof signIn>>, files: string[], mode = "selected_files") => {
    const response = await engine.app.inject({
      method: "PATCH", url: "/v1/projects/" + projectId + "/connectors/google-drive/sync-roots",
      headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + session.accessToken },
      payload: { accessMode: mode, roots: files.map(googleFileId => ({
        googleFileId, rootType: "selected_file", name: "Confidential " + googleFileId, includeChildren: false
      })) }
    });
    assert.doesNotMatch(response.body, /Confidential|synthetic-fixture|credentialRef/);
    const result = response.json();
    if (response.statusCode !== 200) assert.equal(result.data, null);
    return { status: response.statusCode, code: result.error?.code, selected: result.data?.selectedRootCount };
  };
  const where = { projectId, orgId, connectionId };
  const snapshot = async () => ({
    roots: await db.projectDriveSyncRoot.findMany({ where, orderBy: { id: "asc" } }),
    events: await db.auditEvent.findMany({
      where: { projectId, orgId, eventType: "google_drive.sync_roots_updated", entityId: connectionId },
      orderBy: { id: "asc" }, select: { actorUserId: true, payloadJson: true }
    })
  });
  const verifyScope = async (expected: string[]) => {
    const inputs = versions.map(documentVersionId => ({ documentVersionId, documentVersion: { sourceLabel: "google_drive" } }));
    const files = await authorizeDocumentEvidence(prisma, projectId, inputs);
    const sparse = await prisma.$queryRaw<{ id: string; permitted: boolean }[]>(Prisma.sql`
      WITH ${hostedDriveScope(projectId)} SELECT id, permitted FROM hosted_drive
      WHERE id IN (${Prisma.join(versions.map(id => Prisma.sql`${id}::uuid`))})`);
    assert.equal(sparse.length, 2);
    assert.deepEqual(files.map(file => file.documentVersionId).sort(), [...expected].sort());
    assert.deepEqual(sparse.filter(row => row.permitted).map(row => row.id).sort(), [...expected].sort());
  };
  const original = await snapshot();
  assert.equal(original.events.length, 0);
  await verifyScope(versions);
  const signed = await signIn();
  const refused = await patch(signed, ["two"], "full_drive");
  assert.equal(refused.status, 409);
  assert.equal(refused.code, "google_drive_access_mode_reconnect_required");
  assert.deepEqual(await snapshot(), original);
  await verifyScope(versions);
  console.log("PASS signed Drive reconnect rejection left original roots, audit, canonical and sparse retrieval unchanged");

  // Inject an actual permission failure at the final insert on this
  // disposable runtime role. The owner observes only committed effects.
  const [runtime] = await prisma.$queryRaw<{ local: boolean }[]>`
    SELECT current_user = 'decision_runtime' AND inet_server_addr() IS NULL AS local`;
  assert.equal(runtime.local, true);
  await db.$executeRaw`REVOKE INSERT ON audit_events FROM decision_runtime`;
  try {
    assert.equal((await patch(signed, ["two"])).status, 500);
  } finally {
    await db.$executeRaw`GRANT INSERT ON audit_events TO decision_runtime`;
  }
  assert.deepEqual(await snapshot(), original);
  await verifyScope(versions);
  console.log("PASS signed Drive audit failure rolled back selection and preserved both authorized files");

  const blockedBy = async (pid: number, pattern: string) => {
    const deadline = Date.now() + 3500;
    for (;;) {
      const [waiting] = await db.$queryRaw<{ pid: number }[]>`
        SELECT pid FROM pg_stat_activity WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
          AND query ILIKE ${pattern} AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (waiting) return waiting.pid;
      if (Date.now() >= deadline) assert.fail("Drive writer did not reach " + pattern);
      await delay(15);
    }
  };
  const member = { projectId_userId: { projectId, userId } };
  const grant = await db.projectDriveConnection.findUniqueOrThrow({ where: { id: connectionId } });
  for (const change of ["role", "rotated grant", "logout", "logout during audit"]) {
    const login = await signIn();
    const writes: Array<ReturnType<typeof patch>> = [];
    await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const duringAudit = change === "logout during audit";
      if (duringAudit) await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
      else await tx.$queryRaw`SELECT id FROM project_drive_connections WHERE id = ${connectionId}::uuid FOR UPDATE`;
      writes.push(patch(login, ["two"]));
      await blockedBy(pid, duringAudit ? "%INSERT INTO%audit_events%" : "%project_drive_connections%FOR UPDATE%");
      if (change === "role") await tx.projectMember.update({ where: member, data: { projectRole: "dev" } });
      else if (change === "rotated grant") await tx.projectDriveConnection.update({
        where: { id: connectionId }, data: { credentialRef: "synthetic-rotation" }
      });
      else await services.authService.logout(login.refreshToken);
    }, { timeout: 12_000 });
    const [result] = await Promise.all(writes);
    if (change === "role") await db.projectMember.update({ where: member, data: { projectRole: "manager" } });
    if (change === "rotated grant") await db.projectDriveConnection.update({
      where: { id: connectionId }, data: { credentialRef: grant.credentialRef }
    });
    assert.equal(result.status, change === "role" ? 403 : change === "rotated grant" ? 409 : 401, change);
    assert.deepEqual(await snapshot(), original);
    await verifyScope(versions);
    console.log("PASS signed Drive settings rolled back after concurrent " + change);
  }

  // Empty selections previously permitted both inserts to commit. Keep
  // writer A at its audit and observe B waiting on A before releasing it.
  await db.projectDriveSyncRoot.updateMany({ where, data: { selected: false } });
  await verifyScope([]);
  const second = await signIn();
  const writes: Array<ReturnType<typeof patch>> = [];
  await db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
    writes.push(patch(signed, ["one"]));
    const writer = await blockedBy(pid, "%INSERT INTO%audit_events%");
    writes.push(patch(second, ["two"]));
    await blockedBy(writer, "%FROM projects%FOR NO KEY UPDATE%");
    await verifyScope([]);
  }, { timeout: 12_000 });
  assert.deepEqual((await Promise.all(writes)).map(r => [r.status, r.selected]), [[200, 1], [200, 1]]);
  const committed = await snapshot();
  assert.deepEqual(committed.roots.filter(root => root.selected).map(root => root.googleFileId), ["two"]);
  assert.equal(committed.events.length, 2);
  for (const event of committed.events) assert.deepEqual(event, {
    actorUserId: userId, payloadJson: { rootCount: 1, accessMode: "selected_files" }
  });
  await verifyScope([versions[1]]);
  assert.equal((await patch(signed, ["one", "two"])).selected, 2);
  await verifyScope(versions);
  console.log("PASS serialized signed Drive replacements from empty roots exposed only the last scope in both readers");

  // Isolate pending OAuth attempts from the other project's active account.
  const oauthProject = await db.project.create({ data: {
    orgId, createdBy: userId, status: "active", name: "Scoped consent", slug: "scoped-consent"
  } });
  await db.projectMember.create({ data: { projectId: oauthProject.id, userId, projectRole: "manager" } });
  const native = services.googleDriveService;
  let exchanges = 0;
  try {
    Reflect.set(services, "googleDriveService", observer);
    const path = "/v1/projects/" + oauthProject.id + "/connectors/google-drive";
    const headers = (token: string) => ({ "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + token });
    const start = async (token: string) => {
      const started = await engine.app.inject({
        method: "POST", url: path + "/connect", headers: headers(token), payload: { accessMode: "selected_files" }
      });
      assert.equal(started.statusCode, 200);
      const issued = started.json().data;
      return { connectionId: issued.connectionId as string, state: new URL(issued.redirectUrl).searchParams.get("state")! };
    };
    for (const phase of ["before callback", "during claim", "during account lookup"]) {
      const login = await signIn();
      const issued = await start(login.accessToken);
      const about = async () => {
        await services.authService.logout(login.refreshToken);
        return { sub: "synthetic-account" };
      };
      Object.assign(observer, { exchangeCode: async () => {
        exchanges++;
        return { accessToken: "synthetic", scopes: ["https://www.googleapis.com/auth/drive.file"] };
      }, fetchAbout: about });
      if (phase === "before callback") await services.authService.logout(login.refreshToken);
      const callback = () => observer.handleOAuthCallback({ code: "synthetic", state: issued.state });
      if (phase === "during claim") {
        const pending: Array<Promise<void>> = [];
        await db.$transaction(async tx => {
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await tx.$queryRaw`SELECT id FROM project_drive_connections WHERE id = ${issued.connectionId}::uuid FOR UPDATE`;
          pending.push(assert.rejects(callback(), { code: "session_revoked" }));
          await blockedBy(pid, "%UPDATE%project_drive_connections%");
          await services.authService.logout(login.refreshToken);
        }, { timeout: 12_000 });
        await Promise.all(pending);
      } else {
        await assert.rejects(callback(), { code: phase === "before callback" ? "project_access_denied" : "google_drive_oauth_failed" });
      }
      assert.equal(exchanges, phase === "during account lookup" ? 1 : 0);
      const stored = await db.projectDriveConnection.findUniqueOrThrow({ where: { id: issued.connectionId } });
      assert.equal(stored.status, phase === "during account lookup" ? "error" : "pending_auth");
      assert.equal(stored.credentialRef, null);
      assert.equal(stored.connectedAt, null);
      assert.equal(await db.projectDriveSyncRoot.count({ where: { connectionId: stored.id } }), 0);
      assert.equal(await db.auditEvent.count({ where: { entityId: stored.id, eventType: "google_drive.connected" } }), 0);
      console.log("PASS signed Drive OAuth denied logout " + phase + " with no published credential or selected root");
    }
    const active = await db.projectDriveConnection.create({ data: {
      projectId: oauthProject.id, orgId, connectedByUserId: userId, accessMode: "selected_files",
      connectedAt: new Date(), status: "connected", credentialRef: "synthetic-existing"
    } });
    const manager = await signIn();
    const late = await start(manager.accessToken);
    const auth = headers(manager.accessToken);
    const status = await engine.app.inject({ method: "GET", url: path + "/status", headers: auth });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().data.connection.id, active.id);
    let revoked = 0;
    Object.assign(observer, { revokeGoogleCredential: async () => { revoked++; return true; } });
    const closed = await engine.app.inject({ method: "POST", url: path + "/disconnect", headers: auth });
    assert.equal(closed.statusCode, 200);
    assert.equal(revoked, 1);
    assert.equal(await db.projectDriveConnection.count({
      where: { projectId: oauthProject.id, status: { in: ["pending_auth", "connected", "syncing"] } }
    }), 0);
    const previous = await db.projectDriveConnection.findUniqueOrThrow({ where: { id: active.id } });
    assert(previous.disconnectedAt && previous.credentialRef === null);
    await assert.rejects(observer.handleOAuthCallback({ code: "synthetic", state: late.state }),
      { code: "google_drive_oauth_invalid_state" });
    assert.equal(exchanges, 1);
    console.log("PASS signed Drive disconnect kept the active grant visible, removed it and cancelled every pending OAuth tab");
  } finally {
    Reflect.set(services, "googleDriveService", native);
  }
}
