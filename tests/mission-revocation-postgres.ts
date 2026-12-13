import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

type Send = (url: string, payload?: object, token?: string) =>
  PromiseLike<{ statusCode: number; body: string; json(): any }>;

// A lost editor bearer cannot be used to repair an audit. Resume through a
// fresh signed session and exercise the real database uniqueness boundary.
export async function verifyRevocationRecovery(
  db: PrismaClient, sql: (query: string) => string, send: Send, projectId: string,
  actor: { orgId: string; userId: string }, restart: () => Promise<void>
) {
  const editor = "/v1/projects/" + projectId + "/editor-connectors/vscode";
  const pair = async () => {
    const response = await send(editor + "/pairings", { label: "Receipt fixture" });
    assert.equal(response.statusCode, 200);
    return response.json().data as { id: string; pairingCode: string };
  };
  const extension = await pair();
  const exchange = (pairingCode: string) => send("/v1/editor-connectors/vscode/exchange", { pairingCode });
  const issued = await exchange(extension.pairingCode);
  assert.equal(issued.statusCode, 200);
  const bearer = issued.json().data.token as string;
  const pending = [await pair(), await pair()];
  const grant = await send("/v1/mcp/tokens", { label: "Receipt fixture", mode: "team_internal",
    projectIds: [projectId], allowedTools: ["orchestra.list_projects"], allowControlledWrites: false });
  assert.equal(grant.statusCode, 201);
  const { token, tokenRecord } = grant.json().data;
  const id = tokenRecord.id as string;
  const mcp = () => send("/v1/mcp/tokens/" + id + "/revoke", {});
  const byProject = () => send(editor + "/revoke", {});
  const byToken = () => send("/v1/editor-connectors/vscode/revoke", {}, bearer);
  const receipts = () => db.auditEvent.findMany({ where: { orgId: actor.orgId, OR: [
    { eventType: "mcp_token_revoked", entityId: id }, { eventType: "vscode_connector_revoked", projectId }
  ] } });
  const readToken = () => db.mcpToken.findUniqueOrThrow({ where: { id } });
  sql(`CREATE FUNCTION fail_revoke_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic revocation audit outage'; END $$;
      CREATE TRIGGER fail_revoke_audit BEFORE INSERT ON audit_events FOR EACH ROW
      WHEN (NEW.event_type IN ('vscode_connector_revoked', 'mcp_token_revoked')) EXECUTE FUNCTION fail_revoke_audit();`);
  try {
    const disconnected = await byToken();
    const batch = await Promise.all([byProject(), byProject()]);
    const revoked = await Promise.all([mcp(), mcp()]);
    assert.equal((await readToken()).status, "revoked");
    assert.equal((await byToken()).statusCode, 401);
    assert.equal((await exchange(pending[0].pairingCode)).statusCode, 401);
    assert.equal((await send("/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, token)).statusCode, 401);
    assert.equal((await receipts()).length, 0);
    assert.equal(disconnected.statusCode, 200, "Retiring a bearer must succeed during an audit outage");
    assert.deepEqual(disconnected.json().data, { revoked: 1, auditPending: true });
    assert.deepEqual(batch.map(r => r.json().data.revoked).sort(), [0, 2]);
    assert.ok(revoked.every(r => r.statusCode === 200 && r.json().data.auditPending === true));
    assert.equal(revoked[0].json().data.revokedAt, revoked[1].json().data.revokedAt);
  } finally {
    sql("DROP TRIGGER fail_revoke_audit ON audit_events; DROP FUNCTION fail_revoke_audit();");
  }
  const original = await readToken();
  assert.ok(original.revokedAt && original.revokedByUserId === actor.userId);
  const rows = await db.projectEditorConnector.findMany({ where: { projectId } });
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.status === "revoked" && r.revokedAt && !r.tokenHash && !r.pairingCodeHash));
  const legacy = (revokedByUserId: string | null) => db.mcpToken.create({ data: {
    orgId: actor.orgId, createdByUserId: actor.userId, revokedByUserId, status: "revoked",
    revokedAt: new Date(123456789), label: "Historical grant", tokenPrefix: "synthetic", tokenHash: randomUUID(),
    mode: "team_internal", allowedProjectIdsJson: [projectId], allowedToolsJson: ["orchestra.list_projects"]
  } });
  const unknown = await legacy(null);
  const known = await legacy(actor.userId);
  const historical = await db.auditEvent.create({ data: { orgId: actor.orgId, actorUserId: actor.userId,
    eventType: "mcp_token_revoked", entityType: "mcp_token", entityId: known.id, payloadJson: {} } });
  await db.projectEditorConnector.create({ data: {
    ...actor, projectId, label: "Legacy", status: "revoked", revokedAt: new Date(123456789),
    scopesJson: [], metadataJson: { revocationReceipt: { id: "malformed", source: "project" } }
  } });
  await restart();
  const checks = await Promise.all([send(editor + "/status"), send(editor + "/status"),
    send("/v1/mcp/tokens"), send("/v1/mcp/tokens")]);
  assert.ok(checks.every(r => r.statusCode === 200 && !r.body.includes("revocationReceipt")));
  assert.equal((await receipts()).length, 3, "Owner status after restart must redeliver each revocation exactly once");
  await Promise.all([mcp(), mcp(), byProject(), byProject()]);
  assert.deepEqual((await readToken()).revokedAt, original.revokedAt);
  assert.equal((await send("/v1/mcp/tokens/" + unknown.id + "/revoke", {})).statusCode, 200);
  const old = await db.mcpToken.findUniqueOrThrow({ where: { id: unknown.id } });
  assert.equal(old.revokedByUserId, null);
  assert.deepEqual(old.revokedAt, unknown.revokedAt);
  assert.deepEqual(await db.auditEvent.findMany({ where: { eventType: "mcp_token_revoked",
    entityId: { in: [known.id, unknown.id] } } }), [historical]);
  const saved = await receipts();
  assert.equal(saved.length, 3);
  assert.ok(saved.every(r => r.actorUserId === actor.userId));
  for (const [entityId, count, date] of [[id, 1, original.revokedAt],
    [extension.id, 1, rows.find(r => r.id === extension.id)!.revokedAt],
    [projectId, 2, rows.find(r => r.id === pending[0].id)!.revokedAt]] as const) {
    const audit = saved.find(r => r.entityId === entityId);
    assert.ok(audit);
    assert.deepEqual(audit.createdAt, date);
    assert.equal((audit.payloadJson as { count: number }).count, count);
  }
  assert.ok(![bearer, token, extension.pairingCode].some(s => JSON.stringify(saved).includes(s)));
  assert.equal((await byToken()).statusCode, 401);
  console.log("PASS editor and MCP revocation survive audit outages, concurrent retries and restart with original time and actor");
  console.log("PASS legacy receipts stay unique and unknown revokers remain unknown");

  // An audit lock must not hold the credential update or hang sign-out. Hold
  // it until the response so releasing the lock cannot manufacture the pass.
  const waiting = await pair();
  await db.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
    const result = await byProject();
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json().data, { revoked: 1, auditPending: true });
    const locked = await db.projectEditorConnector.findUniqueOrThrow({ where: { id: waiting.id } });
    assert.ok(locked.revokedAt && !locked.pairingCodeHash);
  }, { timeout: 8000 });
  assert.equal((await receipts()).length, 3);
  assert.equal((await send(editor + "/status")).statusCode, 200);
  assert.equal((await receipts()).length, 4);
  console.log("PASS a blocked audit table cannot prevent credential removal or keep sign-out waiting");
}
