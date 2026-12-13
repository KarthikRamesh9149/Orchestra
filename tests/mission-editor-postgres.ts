import { verifyExportGuard } from "./mission-exports-guard-postgres.js";
import { verifyPackLifecycle } from "./mission-pack-postgres.js";
import { verifyPostflight } from "./mission-postflight-postgres.js";
import { verifyRevocationRecovery } from "./mission-revocation-postgres.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { AuditService } from "../src/modules/audit/service.js";
import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import { OfflineGenerationProvider } from "../src/lib/ai/offline.js";
import { createLocalEngine } from "../src/desktop/engine.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { sealLineage } from "../src/lib/retrieval/lineage.js";
import { desktopMcpInspectionSchema } from "../src/desktop/mcp-inspection.js";
import { mcpEndpoint } from "../src/desktop/mcp-endpoint.js";
import { startMcpSocket } from "../src/desktop/mcp-socket.js";
import { createDesktopPairing, inspectDesktopPairings, pairingSetup, revokeDesktopPairing } from "../apps/desktop/src/mcp-pairing.js";
import { authorizePairedRpc, pairedRpcSchema, pairingStatus } from "../apps/desktop/src/mcp-relay-policy.js";
import { ProtectedSettingsStore } from "../apps/desktop/src/protected-settings.js";
import type { HostClient } from "../apps/desktop/src/host-client.js";

// OS credential encryption and real extension hosts are separate release gates.
// A volatile table supplies the opaque handles for the private fixture directory.
function syntheticProtection() {
  const entries = new Map<string, string>();
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => {
      const key = randomBytes(32);
      entries.set(key.toString("hex"), value);
      return key;
    },
    decryptString: (data: Buffer) => {
      const value = entries.get(data.toString("hex"));
      if (!value) throw new Error("Unknown fixture handle");
      return value;
    }
  };
}

async function rpcSocket(root: string, token: string, request: object) {
  const { path } = await mcpEndpoint(root, "connect");
  return new Promise<{ result?: unknown; error?: { code: number } }>((resolve, reject) => {
    const socket = connect(path);
    socket.setTimeout(12_000, () => socket.destroy(new Error("Socket timed out")));
    socket.on("error", reject);
    socket.setEncoding("utf8");
    let encoded = "";
    socket.on("data", text => { encoded += text; });
    socket.on("connect", () => socket.write(JSON.stringify({ token, request }) + "\n"));
    socket.on("end", () => {
      try { resolve(JSON.parse(encoded).response); }
      catch { reject(new Error("Missing MCP reply")); }
    });
  });
}

export async function verifyEditor(
  db: PrismaClient,
  options: { databaseUrl: string; installationRoot: string },
  sql: (input: string) => string
) {
  let engine = await createLocalEngine(options);
  const originalFetch = globalThis.fetch;
  const originalGeneration = OfflineGenerationProvider.prototype.generateObject;
  let socket: Awaited<ReturnType<typeof startMcpSocket>> | undefined;
  try {
    const org = await db.organization.create({ data: { name: "Agent fixture", slug: "agent-fixture" } });
    const email = "editor@example.invalid";
    const user = await db.user.create({ data: { email, normalizedEmail: email, orgId: org.id,
      displayName: "Editor", globalRole: "owner", workspaceRoleDefault: "manager" } });
    const actor = { orgId: org.id, userId: user.id };
    const where = { organizationId: actor.orgId, userId: actor.userId };
    await db.organizationMembership.upsert({ where: { organizationId_userId: where }, update: {},
      create: { ...where, globalRole: "owner", workspaceRoleDefault: "manager" } });
    const createProject = (name: string) => engine.context.services.projectService.createProject({
      orgId: actor.orgId, actorUserId: actor.userId, name
    });
    const { id: projectId } = await createProject("Editor permissions");
    const { id: otherProjectId } = await createProject("Separate project");
    const base = "/v1/projects/" + projectId;
    const bearer = () => engine.app.jwt.sign({ ...actor, typ: "access", globalRole: "owner", workspaceRoleDefault: "manager" });
    const send = (url: string, payload?: object, token = bearer()) => engine.app.inject({
      method: payload ? "POST" : "GET", url, payload,
      headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + token }
    });
    const upload = await send(base + "/documents/upload", { title: "Canary release criteria", visibility: "internal",
      kind: "reference", pastedText: "# Release gate\n\nCanary release requires precisely seventeen inspectors before handoff. The crew uses a plum register." });
    assert.equal(upload.statusCode, 200);
    const { documentId } = upload.json().data;
    for (let n = 0; n < 100 && await engine.worker.runOnce(); n++) { /* wait for offline processing */ }
    const createPack = async (label: string) => {
      const result = await send(base + "/agent-context-packs", { title: label,
        taskPrompt: "Review Canary release requirements and document inspector handoff", taskType: "implementation",
        sourceMode: "task_prompt", budgetPreset: "detailed", visibility: "internal", targetAgent: { kind: "codex" } });
      assert.equal(result.statusCode, 201);
      assert.ok(result.body.includes("seventeen inspectors"));
      return result.json().data.id as string;
    };
    const packId = await createPack("First release");
    const sibling = await createPack("Alternate release");
    const exportPath = base + "/agent-context-packs/" + packId + "/exports";
    const exported = await send(exportPath, { format: "codex_prompt" });
    assert.equal(exported.statusCode, 200);
    assert.ok(exported.body.includes("seventeen inspectors"));
    assert.doesNotMatch(exported.body, /__lineage|mcp_[A-Za-z0-9_-]{43}|orch_vscode_/);
    console.log("PASS upload, real processed source, two Preflights and a Codex export without credentials");

    const block = async <T>(lock: (tx: Prisma.TransactionClient) => Promise<unknown>, pattern: string,
      start: () => Promise<T>[], change: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => {}) => {
      let requests: Promise<T>[] = [];
      await db.$transaction(async tx => {
        await lock(tx);
        requests = start();
        const deadline = Date.now() + 4_000;
        for (;;) {
          const [row] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename='decision_runtime' AND wait_event_type='Lock' AND query ILIKE ${pattern}`;
          if (row.n >= requests.length) break;
          if (Date.now() > deadline) throw new Error("No observed contention for " + pattern + " (" + row.n + ")");
          await delay(8);
        }
        await change(tx);
      }, { timeout: 10_000 });
      return Promise.all(requests);
    };
    const editor = base + "/editor-connectors/vscode";
    const createCode = async () => {
      const created = await send(editor + "/pairings", { label: "Controlled test" });
      assert.equal(created.statusCode, 200);
      return created.json().data as { id: string; pairingCode: string };
    };
    const exchange = (pairingCode: string) => send("/v1/editor-connectors/vscode/exchange", {
      pairingCode, extensionVersion: "0.1.0", deviceLabel: "isolated"
    });
    const ask = (token: string) => send("/v1/editor-connectors/vscode/socrates/ask", {
      question: "How many inspectors does Canary release require?", selectedText: "fixture-only-editor-context"
    }, token);
    // Simulate an audit store outage without changing the connector API.
    // Both issued grants and redemptions must roll back with their receipts.
    const pairingCount = () => db.projectEditorConnector.count({ where: { projectId } });
    const beforePairing = await pairingCount();
    const rejectAudit = (event: "vscode_pairing_created" | "vscode_pairing_exchanged") =>
      sql(`CREATE FUNCTION fail_pairing_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'synthetic editor audit outage'; END $$;
          CREATE TRIGGER fail_pairing_audit BEFORE INSERT ON audit_events FOR EACH ROW
          WHEN (NEW.event_type='${event}') EXECUTE FUNCTION fail_pairing_audit();`);
    const recoverAudit = () =>
      sql("DROP TRIGGER fail_pairing_audit ON audit_events; DROP FUNCTION fail_pairing_audit();");
    rejectAudit("vscode_pairing_created");
    try {
      const denied = await send(editor + "/pairings", { label: "Offline audit" });
      assert.equal(denied.statusCode, 500);
      assert.doesNotMatch(denied.body, /ORCH-|orch_vscode_/);
      assert.equal(await pairingCount(), beforePairing, "unacknowledged editor pairing survived failed audit");
    } finally {
      recoverAudit();
    }
    const code = await createCode();
    const pending = await db.projectEditorConnector.findUniqueOrThrow({ where: { id: code.id } });
    rejectAudit("vscode_pairing_exchanged");
    try {
      const denied = await exchange(code.pairingCode);
      assert.equal(denied.statusCode, 500);
      assert.doesNotMatch(denied.body, /ORCH-|orch_vscode_/);
      const after = await db.projectEditorConnector.findUniqueOrThrow({ where: { id: code.id } });
      assert.equal(after.status, "pairing_pending");
      assert.ok(after.pairingCodeHash && after.pairingCodeHash === pending.pairingCodeHash);
      assert.equal(after.tokenHash, null);
      assert.equal(after.tokenPrefix, null);
      assert.equal(after.expiresAt?.getTime(), pending.expiresAt?.getTime());
    } finally {
      recoverAudit();
    }
    console.log("PASS editor pairing issue and redemption roll back on independent audit outages");
    const check = await send(editor + "/status");
    assert.equal(check.statusCode, 200);
    assert.ok(!check.body.includes(code.pairingCode));
    const lockCode = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT id FROM project_editor_connectors WHERE id = ${id}::uuid FOR UPDATE`;
    const exchanges = await block(lockCode(code.id), "%UPDATE%project_editor_connectors%", () =>
      [exchange(code.pairingCode), exchange(code.pairingCode)]);
    assert.deepEqual(exchanges.map(r => r.statusCode).sort(), [200, 401]);
    const token = exchanges.find(r => r.statusCode === 200)!.json().data.token as string;
    assert.ok(token.startsWith("orch_vscode_"));
    assert.equal((await exchange(code.pairingCode)).statusCode, 401);
    const connected = await db.projectEditorConnector.findUniqueOrThrow({ where: { id: code.id } });
    assert.equal(connected.pairingCodeHash, null);
    assert.ok(connected.tokenHash && connected.tokenHash !== token);
    for (const eventType of ["vscode_pairing_created", "vscode_pairing_exchanged"]) {
      assert.equal(await db.auditEvent.count({ where: { projectId, entityId: code.id, eventType } }), 1);
    }
    console.log("PASS retry after audit recovery consumed a single code and recorded each action once");
    assert.ok(!(await send(editor + "/status")).body.includes(token));
    const beforeTemporary = await db.socratesSession.count({ where: { projectId } });
    const offline = await ask(token);
    assert.equal(offline.statusCode, 503);
    assert.equal(offline.json().error.code, "ai_not_configured");
    // This editor endpoint requires configured generation. Use its deterministic
    // fallback only in this process and only after checking the actual evidence.
    let generated = 0;
    OfflineGenerationProvider.prototype.generateObject = async input => {
      generated += 1;
      assert.equal(input.task, "socrates_beta_project_memory_answer");
      assert.ok(input.prompt.includes("seventeen inspectors") && input.prompt.includes("fixture-only-editor-context"));
      return input.fallback();
    };
    const response = await ask(token);
    assert.equal(response.statusCode, 200);
    assert.ok(response.body.includes("seventeen inspectors"));
    assert.ok(!response.body.includes("fixture-only-editor-context"));
    console.log("PASS VS Code simultaneous code exchanges produced one grant and one denial, replay denied, answer grounded");
    const fallback = OfflineGenerationProvider.prototype.generateObject;
    let sent = 0;
    for (const change of [{ scopesJson: [] }, { expiresAt: new Date(0) }, { status: "revoked" as const }]) {
      OfflineGenerationProvider.prototype.generateObject = async input => {
        // Stand in for a provider queue, then use the real check made by the transport.
        await db.projectEditorConnector.update({ where: { id: code.id }, data: change });
        await verifyAiDispatch();
        sent += 1;
        return input.fallback();
      };
      const denied = await ask(token);
      await db.projectEditorConnector.update({ where: { id: code.id }, data: {
        scopesJson: connected.scopesJson as Prisma.InputJsonValue, expiresAt: connected.expiresAt,
        tokenHash: connected.tokenHash, status: "connected"
      } });
      assert.equal(sent, 0, "The provider received temporary editor context after grant withdrawal");
      assert.equal(denied.statusCode, 409);
      assert.doesNotMatch(denied.body, /seventeen inspectors|fixture-only-editor-context/);
    }
    OfflineGenerationProvider.prototype.generateObject = fallback;
    assert.equal(await db.socratesSession.count({ where: { projectId } }), beforeTemporary,
      "Temporary IDE questions or answers were persisted");
    console.log("PASS VS Code dispatch rejected withdrawn scopes, expiry and revocation without storing temporary questions");
    OfflineGenerationProvider.prototype.generateObject = async input => {
      await db.organizationMembership.update({ where: { organizationId_userId: where }, data: { isActive: false } });
      await verifyAiDispatch();
      sent += 1;
      return input.fallback();
    };
    try {
      const denied = await ask(token);
      assert.equal(sent, 0);
      assert.equal(denied.statusCode, 409);
    } finally {
      await db.organizationMembership.update({ where: { organizationId_userId: where }, data: { isActive: true } });
    }
    console.log("PASS editor transport required active membership after the provider queue");
    const originalAudit = AuditService.prototype.record;
    const betaWeb = () => send(base + "/socrates/beta/ask", { content: "How many inspectors does Canary release require?" });
    for (const event of ["socrates_beta_answered", "vscode_socrates_asked"]) {
      let changed = false;
      AuditService.prototype.record = async function (input) {
        await originalAudit.call(this, input);
        if (input.eventType === event) {
          await db.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
          changed = true;
        }
      };
      OfflineGenerationProvider.prototype.generateObject = async input => {
        await verifyAiDispatch();
        assert.ok(input.prompt.includes("seventeen inspectors"));
        return input.fallback();
      };
      try {
        const held = await (event === "socrates_beta_answered" ? betaWeb() : ask(token));
        assert.equal(changed, true, "Audit boundary was not reached for " + event);
        assert.equal(held.statusCode, 409, "A withdrawn source survived " + event);
        assert.doesNotMatch(held.body, /seventeen inspectors|fixture-only-editor-context/);
      } finally {
        AuditService.prototype.record = originalAudit;
        await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
      }
    }
    console.log("PASS Beta HTTP and mixed VS Code answers withheld when a source was archived during the final audit");
    const askWithSelection = (text: string) => send("/v1/editor-connectors/vscode/socrates/ask", {
      question: "Explain the selected middleware function", selectedText: text
    }, token);
    const beforeIde = await db.socratesSession.count({ where: { projectId } });
    try {
      for (const mixed of [true, false]) {
        if (!mixed) await db.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
        for (const useFallback of [true, false]) {
          let generatedTask = "";
          OfflineGenerationProvider.prototype.generateObject = async input => {
            await verifyAiDispatch();
            generatedTask = input.task ?? "";
            return useFallback ? input.fallback() : input.schema.parse({
              answer_md: "Transient explanation of the middleware routing guard.",
              confidence: "medium", limitations: ["Temporary answer marker"]
            });
          };
          const transient = await (mixed ? ask(token) : askWithSelection("fixture-only-editor-context"));
          assert.equal(transient.statusCode, 200);
          assert.equal(generatedTask, mixed ? "socrates_beta_project_memory_answer" : "socrates_beta_vscode_ide_context_answer");
          assert.doesNotMatch(transient.body, /fixture-only-editor-context|__lineage|assistantMessageId|sessionId/);
          if (!useFallback) assert.match(transient.body, /Transient explanation/);
          assert.equal(await db.socratesSession.count({ where: { projectId } }), beforeIde);
        }
      }
    } finally {
      OfflineGenerationProvider.prototype.generateObject = fallback;
      await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
    }
    assert.doesNotMatch(JSON.stringify(await db.auditEvent.findMany({ where: { projectId } })),
      /Temporary answer marker|Transient explanation|fixture-only-editor-context/);
    assert.doesNotMatch(JSON.stringify(await db.socratesMessage.findMany({ where: { session: { projectId } } })),
      /Temporary answer marker|Transient explanation|fixture-only-editor-context/);
    console.log("PASS IDE-only and mixed generated answers and fallbacks produced no history or temporary audit content");
    const expired = await createCode();
    await db.projectEditorConnector.update({ where: { id: expired.id }, data: { expiresAt: new Date(0) } });
    assert.equal((await exchange(expired.pairingCode)).statusCode, 410);
    const unused = await createCode();
    assert.equal((await send(editor + "/revoke", {})).json().data.revoked, 2);
    assert.equal((await exchange(unused.pairingCode)).statusCode, 401);
    assert.equal((await ask(token)).statusCode, 401);
    const replacement = await createCode();
    const newToken = (await exchange(replacement.pairingCode)).json().data.token as string;
    assert.ok(newToken && newToken !== token);
    assert.equal((await ask(token)).statusCode, 401);
    assert.equal((await ask(newToken)).statusCode, 200);
    console.log("PASS expired and unused codes, revoked editor token and explicit re-pairing");
    const invalid = await createCode();
    const [lost] = await block(lockCode(invalid.id), "%UPDATE%project_editor_connectors%", () =>
      [exchange(invalid.pairingCode)], tx => tx.projectEditorConnector.update({
        where: { id: invalid.id }, data: { scopesJson: [] }
      }));
    assert.equal(lost.statusCode, 401, "A code with withdrawn scopes was exchanged");
    const prior = generated;
    const [withheld] = await block(lockCode(replacement.id), "%UPDATE%project_editor_connectors%", () =>
      [ask(newToken)], tx => tx.projectEditorConnector.update({ where: { id: replacement.id }, data: { scopesJson: [] } }));
    assert.ok([401, 403].includes(withheld.statusCode));
    assert.ok(!withheld.body.includes("seventeen inspectors"));
    assert.equal(generated - prior, 0, "An editor query reached generation after its scoped grant changed");
    OfflineGenerationProvider.prototype.generateObject = originalGeneration;
    assert.equal((await send("/v1/editor-connectors/vscode/revoke", {}, newToken)).statusCode, 200);
    console.log("PASS VS Code mid-query scope withdrawal blocked delivery and kept self-revocation available");

    // Adapt only the native HTTP transport. Every request goes to Fastify and
    // the actual runtime database. No TCP listener or external request is used.
    const host = {
      credentials: () => ({ bearer: bearer(), token: engine.localToken, port: 43119 }),
      request: async (request: { operation: string }) => {
        if (request.operation === "local.bootstrap") return { ok: true, data: {
          user: { id: actor.userId, orgId: actor.orgId, workspaceRoleDefault: "manager" },
          workspaces: [{ projectId, current: true, organizationId: actor.orgId, role: "manager" }]
        } };
        const input = desktopMcpInspectionSchema.parse(request);
        return { ok: true, data: { version: 1, verified: await engine.context.services.mcpService.verifyDesktopPairings(actor, input) } };
      }
    } as unknown as HostClient;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "http://127.0.0.1:43119");
      const response = await engine.app.inject({ url: url.pathname + url.search,
        method: init?.method === "POST" ? "POST" : "GET",
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(init?.body ? { payload: Buffer.from(init.body as Uint8Array) } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
    };
    const protectedRoot = join(options.installationRoot, "agent-pairings");
    const protection = syntheticProtection();
    const settings = new ProtectedSettingsStore(protectedRoot, protection);
    const pairing = await createDesktopPairing({ projectId, packId, client: "codex" }, host, settings);
    const inspect = async (currentPack?: string, client = "codex") => {
      const store = new ProtectedSettingsStore(protectedRoot, protection);
      const result = await inspectDesktopPairings({
        projectId, actorUserId: actor.userId, ...(currentPack ? { packId: currentPack, client } : {})
      }, host, store, "/fixture/Orchestra", protectedRoot);
      return result.pairings;
    };
    assert.equal((await inspect())[0].setup, undefined);
    assert.equal((await inspect(sibling))[0].setup, undefined);
    assert.equal((await inspect(packId, "cursor"))[0].setup, undefined);
    assert.ok((await inspect(packId))[0].setup?.includes(pairing.id));
    await assert.rejects(inspectDesktopPairings({ projectId: otherProjectId, actorUserId: actor.userId },
      host, settings, "/fixture/Orchestra", protectedRoot), /Workspace changed/);
    await assert.rejects(inspectDesktopPairings({ projectId, actorUserId: otherProjectId },
      host, settings, "/fixture/Orchestra", protectedRoot), /Workspace changed/);
    console.log("PASS reopened pairings expose setup only for a verified actor, project, pack and client");
    const stored = (await settings.read()).mcp![0];
    assert.ok(stored && !JSON.stringify(pairing).includes(stored.token));
    assert.ok(!(await readFile(join(protectedRoot, "provider-settings.enc"))).includes(stored.token));
    for (const client of ["codex", "vscode"]) {
      const setup = pairingSetup(pairing.id, client, "/fixture/Orchestra", protectedRoot);
      assert.ok(setup.includes(pairing.id) && !setup.includes(stored.token) && !setup.includes(stored.tokenId));
    }
    const grant = await db.mcpToken.findUniqueOrThrow({ where: { id: stored.tokenId } });
    assert.equal(grant.status, "active");
    assert.equal(grant.lastUsedAt, null);
    assert.equal((await send("/v1/mcp/tokens")).body.includes(stored.token), false);
    assert.deepEqual(grant.allowedProjectIdsJson, [projectId]);
    assert.ok(grant.expiresAt && grant.expiresAt.getTime() <= Date.now() + 7 * 86400_000);
    const serve = () => startMcpSocket(protectedRoot, (auth, request) => engine.context.services.mcpService.handleJsonRpc(auth, request));
    socket = await serve();
    const endpoint = await mcpEndpoint(protectedRoot, "connect");
    assert.equal((await stat(endpoint.path)).mode & 0o777, 0o600);
    const rpc = (method: string, params: object = {}) => ({ jsonrpc: "2.0", method, id: 1, params });
    const tool = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
    const read = (id: string, project = projectId) => tool("orchestra.get_context_pack", { projectId: project, packId: id });
    const record = (id: string, title: string, sha: string) => tool("orchestra.record_agent_run", {
      projectId, contextPackId: id, taskTitle: title, taskType: "implementation", targetAgent: { kind: "codex" },
      commitSha: sha, filesChanged: ["src/gate.ts"], testsRun: ["fixture"], testStatus: "passed"
    });
    const socketCall = (request: object, key = stored.token) => rpcSocket(protectedRoot, key, request);
    const relay = async (request: object) => {
      const current = (await settings.read()).mcp?.find(row => row.id === pairing.id);
      assert.ok(current && pairingStatus(current) === "active");
      authorizePairedRpc(pairedRpcSchema.parse(request), current);
      return socketCall(request, current.token);
    };
    assert.ok((await relay(rpc("initialize"))).result);
    const tools = (await relay(rpc("tools/list"))).result as { tools: { name: string }[] };
    assert.deepEqual(tools.tools.map(t => t.name).sort(), ["orchestra.get_context_pack", "orchestra.record_agent_run"]);
    const packet = await relay(read(packId));
    assert.ok(packet.result && JSON.stringify(packet.result).includes("seventeen inspectors"));
    assert.ok(!JSON.stringify(packet.result).includes("__lineage"));
    await assert.rejects(relay(read(sibling)));
    await assert.rejects(relay(read(packId, otherProjectId)));
    await assert.rejects(relay(rpc("resources/list")));
    assert.ok((await socketCall(read(packId, otherProjectId))).error);
    assert.ok((await socketCall(tool("orchestra.list_projects", {}))).error);
    const other = await socketCall(read(sibling));
    assert.ok(other.error, "Native grant was not bound by the private server to the selected Preflight");
    console.log("PASS Codex and VS Code setup carries no tokens, private socket and scoped methods verified");

    // Block only the relevant receipt, so the token-use audit cannot satisfy
    // the wait observation in place of a tool or resource audit.
    const holdAudit = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT pg_advisory_xact_lock(81051609)::text`;
    const auditInsert = "%INSERT INTO%audit_events%";
    const signedIssuer = async () => {
      const session = await db.refreshToken.create({ data: {
        ...actor, tokenHash: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + 600_000)
      } });
      return { id: session.id, jwt: engine.app.jwt.sign({ ...actor, typ: "access", sessionId: session.sessionId,
        exp: Math.floor(Date.now() / 1000) + 300 }) };
    };
    const otherMember = { projectId_userId: { projectId: otherProjectId, userId: actor.userId } };
    const workspace = { organizationId_userId: where };
    const membership = await db.organizationMembership.findUniqueOrThrow({ where: workspace });
    const contents = { label: "Unbound project reader", mode: "team_internal", projectIds: [projectId, otherProjectId],
      allowedTools: ["orchestra.list_projects", "orchestra.get_live_doc", "orchestra.get_product_brain",
        "orchestra.list_agent_quality_reviews", "orchestra.get_project_review_pressure"] };
    const grantsAndReceipts = () => Promise.all([
      db.mcpToken.count({ where: { orgId: actor.orgId } }),
      db.auditEvent.count({ where: { orgId: actor.orgId, eventType: "mcp_token_created" } })
    ]);
    sql(`CREATE FUNCTION hold_mcp_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(81051609); RETURN NEW; END $$;
        CREATE TRIGGER hold_mcp_audit BEFORE INSERT ON audit_events FOR EACH ROW
        WHEN (NEW.event_type IN ('mcp_token_created', 'mcp_tool_invoked', 'mcp_resource_read'))
        EXECUTE FUNCTION hold_mcp_audit();`);
    try {
      for (const change of ["logout", "expiry", "membership", "project", "pack"] as const) {
        const issuer = await signedIssuer();
        const before = await grantsAndReceipts();
        const input = change === "pack" ? { ...contents, projectIds: [projectId], contextPackId: packId,
          allowedTools: ["orchestra.get_context_pack"] } : contents;
        const [denied] = await block(holdAudit, auditInsert, () => [send("/v1/mcp/tokens", input, issuer.jwt)], async tx => {
          if (change === "logout" || change === "expiry") {
            await tx.refreshToken.update({ where: { id: issuer.id },
              data: change === "logout" ? { revokedAt: new Date() } : { expiresAt: new Date(0) } });
          } else if (change === "membership") {
            await tx.organizationMembership.update({ where: workspace, data: { id: randomUUID() } });
          } else if (change === "project") {
            await tx.projectMember.update({ where: otherMember, data: { isActive: false } });
          } else {
            await tx.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
          }
        });
        assert.equal(denied.statusCode, change === "logout" || change === "expiry" ? 401 : 403, change);
        assert.ok(!denied.body.includes("tokenSecretShownOnce") && !/mcp_[A-Za-z0-9_-]{43}/.test(denied.body));
        assert.deepEqual(await grantsAndReceipts(), before, "MCP issuance survived " + change);
        if (change === "membership") await db.organizationMembership.update({ where: workspace, data: { id: membership.id } });
        if (change === "project") await db.projectMember.update({ where: otherMember, data: { isActive: true } });
        if (change === "pack") await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
      }
      console.log("PASS signed MCP issuance rolled back secret, grant and receipt after logout, expiry, workspace replacement, project or pack withdrawal");

      const issuer = await signedIssuer();
      const created = await send("/v1/mcp/tokens", contents, issuer.jwt);
      assert.equal(created.statusCode, 201);
      const reader = created.json().data;
      // A committed MCP credential is independent of the issuer's later logout.
      await db.refreshToken.update({ where: { id: issuer.id }, data: { revokedAt: new Date() } });
      const invoke = (request: object) => send("/v1/mcp", request, reader.token);
      const resource = (uri: string) => rpc("resources/read", { uri });
      for (const request of [tool("orchestra.list_projects", {}), resource("orchestra://projects")]) {
        const both = await invoke(request);
        assert.equal(both.statusCode, 200);
        assert.ok(both.body.includes(projectId) && both.body.includes(otherProjectId) && both.body.includes("Separate project"));
        const [visible] = await block(holdAudit, auditInsert, () => [invoke(request)],
          tx => tx.projectMember.update({ where: otherMember, data: { isActive: false } }));
        assert.equal(visible.statusCode, 200);
        assert.ok(visible.body.includes(projectId) && !visible.body.includes(otherProjectId));
        assert.ok(!/Separate project|separate-project/.test(visible.body));
        await db.projectMember.update({ where: otherMember, data: { isActive: true } });
      }
      console.log("PASS tool and resource project lists kept only the remaining grant after a blocked audit");
      // Use the actual projection's ID. A generated summary need not repeat
      // the original document's wording.
      const liveDoc = await db.artifactVersion.findFirstOrThrow({
        where: { projectId, artifactType: "live_doc", status: "accepted" }
      });
      await db.artifactVersion.create({ data: {
        projectId: otherProjectId, artifactType: "product_brain", versionNumber: 1, status: "accepted",
        payloadJson: { summary: "Independent planning note", __lineage: { v: 1, refs: [] } }
      } });
      for (const request of [tool("orchestra.get_live_doc", { projectId }), resource("orchestra://projects/" + projectId + "/live-doc")]) {
        const prior = await invoke(request);
        assert.equal(prior.statusCode, 200);
        assert.ok(prior.body.includes(liveDoc.id) && prior.body.includes("derived_artifact"), "Missing original Live Doc evidence");
        const [withheld] = await block(holdAudit, auditInsert, () => [invoke(request)],
          tx => tx.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } }));
        assert.equal(withheld.statusCode, 200);
        assert.ok(withheld.body.includes("No authorized current") && !withheld.body.includes("seventeen inspectors") && !withheld.body.includes(liveDoc.id));
        const independent = await invoke(tool("orchestra.get_product_brain", { projectId: otherProjectId }));
        assert.equal(independent.statusCode, 200);
        assert.ok(independent.body.includes("Independent planning note"));
        await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
      }
      const failures: string[] = [];
      const runtime = engine.context.prisma;
      const service = engine.context.services.mcpService;
      const holdDelivery = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT pg_advisory_xact_lock(81051611)::text`;
      const holdProjectGrant = (tx: Prisma.TransactionClient) => tx.$queryRaw`
        SELECT id FROM project_members WHERE project_id = ${projectId}::uuid AND user_id = ${actor.userId}::uuid FOR UPDATE`;
      const lateWithdrawal = async (request: object, wait: "membership" | "grant",
        withdraw: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        if (wait === "grant") return (await block(holdProjectGrant, "%WITH current_credential%", () => [invoke(request)], withdraw))[0];
        let reads = 0;
        const delayed = runtime.$extends({ query: { organizationMembership: {
          async findFirst({ args, query }) {
            const result = await query(args);
            if (++reads === 3) await holdDelivery(runtime);
            return result;
          }
        } } });
        Reflect.set(service, "prisma", delayed);
        try {
          const [result] = await block(holdDelivery, "%pg_advisory_xact_lock%", () => [invoke(request)], withdraw);
          assert.equal(reads, 3);
          return result;
        } finally {
          Reflect.set(service, "prisma", runtime);
        }
      };
      for (const kind of ["live_doc", "product_brain"] as const) {
        const { id } = await db.artifactVersion.findFirstOrThrow({ where: { projectId, artifactType: kind, status: "accepted" },
          orderBy: { versionNumber: "desc" } });
        const requests = { tool: tool("orchestra.get_" + kind, { projectId }),
          resource: resource("orchestra://projects/" + projectId + "/" + kind.replace("_", "-")) };
        for (const [channel, request] of Object.entries(requests)) {
          for (const wait of ["membership", "grant"] as const) {
            const before = await invoke(request);
            assert.ok(before.statusCode === 200 && before.body.includes(id) && before.body.includes("derived_artifact"));
            const withheld = await lateWithdrawal(request, wait,
              tx => tx.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } }));
            if (withheld.statusCode !== 409 || !withheld.body.includes("source_access_changed") ||
                withheld.body.includes(id) || withheld.body.includes("seventeen inspectors")) failures.push([kind, channel, wait].join(" "));
            const separate = await invoke(tool("orchestra.get_product_brain", { projectId: otherProjectId }));
            assert.ok(separate.statusCode === 200 && separate.body.includes("Independent planning note"));
            await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
          }
        }
      }

      const reviews: string[] = [];
      for (const contextPackId of [packId, sibling]) {
        const __lineage = await sealLineage(db, projectId, actor.userId, [{ kind: "agent_pack", id: contextPackId }]);
        const review = await db.agentQualityReview.create({ data: {
          orgId: actor.orgId, createdByUserId: actor.userId, projectId, contextPackId,
          reviewType: "context_pack_quality", overallScore: 20, scoreLabel: "needs_improvement", recommendation: "possible_drift",
          needsFollowUp: true, criticalFindingCount: 3, highSeverityFindingCount: 2, summary: "Synthetic review",
          scoresJson: {}, findingsJson: [], matchedRequirementsJson: [], missingRequirementsJson: [], hallucinatedAssumptionsJson: [],
          driftFindingsJson: [], riskFindingsJson: [], testGapsJson: [], docsGapsJson: [], openQuestionsJson: [],
          carryForwardNotesJson: [], citationsJson: [], openTargetsJson: [], limitationsJson: [], warningsJson: [],
          fallbackMetadataJson: { __lineage }
        } });
        reviews.push(review.id);
      }
      const pressure = tool("orchestra.get_project_review_pressure", { projectId });
      const counters = ["possibleDriftCount", "needsFollowUpCount", "criticalFindingCount", "highSeverityFindingCount",
        "contextPacksNeedingImprovement"];
      const assertPressure = async (expected: number) => {
        const list = await invoke(tool("orchestra.list_agent_quality_reviews", { projectId }));
        assert.equal(list.statusCode, 200);
        assert.deepEqual(list.json().result.structuredContent.data.items.map((r: { id: string }) => r.id).sort(),
          reviews.slice(0, expected).sort());
        const response = await invoke(pressure);
        assert.equal(response.statusCode, 200);
        const data = response.json().result.structuredContent.data;
        for (const name of counters) if (data[name] !== expected) failures.push(name + " expected " + expected + " got " + data[name]);
      };
      await assertPressure(2);
      const withdrawn = await lateWithdrawal(pressure, "grant", tx =>
        tx.agentContextPack.update({ where: { id: sibling }, data: { status: "archived" } }));
      if (withdrawn.statusCode !== 409 || !withdrawn.body.includes("source_access_changed") ||
          counters.some(name => withdrawn.body.includes(name))) failures.push("pressure after late pack loss");
      await assertPressure(1);
      await db.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
      await assertPressure(0);
      await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
      await db.agentContextPack.update({ where: { id: sibling }, data: { status: "active" } });
      await assertPressure(2);
      await db.agentQualityReview.deleteMany({ where: { projectId, id: { in: reviews } } });
      if (failures.length) throw new Error("MCP delivery failures: " + failures.join(", "));
      console.log("PASS unbound tool and resource withheld Live Doc and Product Brain on final membership and grant waits, independent content retained");
      console.log("PASS all five MCP pressure counters matched eligible reviews (2/1/0/2), including late pack withdrawal");
      assert.equal((await send("/v1/mcp/tokens/" + reader.tokenRecord.id + "/revoke", {})).statusCode, 200);
      console.log("PASS unbound tool and resource withheld dependent Live Doc content after a blocked audit and preserved independent content");
    } finally {
      sql("DROP TRIGGER hold_mcp_audit ON audit_events; DROP FUNCTION hold_mcp_audit();");
    }

    // Stop after the last real membership query, before its result is
    // returned to MCP. A second connection withdraws a previously valid grant.
    const fileProject = await createProject("File access sentinel");
    const fileMember = { projectId_userId: { projectId: fileProject.id, userId: actor.userId } };
    const issue = async (tools: string[], writes = false) => {
      const res = await send("/v1/mcp/tokens", { label: "Scoped file client", mode: "team_internal",
        projectIds: [fileProject.id], allowedTools: tools, allowControlledWrites: writes }, (await signedIssuer()).jwt);
      assert.equal(res.statusCode, 201);
      return res.json().data as { token: string; tokenRecord: { id: string } };
    };
    const fail: string[] = [];
    const mcp = engine.context.services.mcpService;
    const runtime = engine.context.prisma;
    for (const loss of ["membership", "token"] as const) {
      const grant = await issue(["orchestra.list_projects"]);
      const list = () => send("/v1/mcp", tool("orchestra.list_projects", {}), grant.token);
      assert.ok((await list()).body.includes(fileProject.name));
      let reads = 0;
      const delayed = runtime.$extends({ query: { organizationMembership: {
        async findFirst({ args, query }) {
          const result = await query(args);
          if (++reads === 3) await runtime.$queryRaw`SELECT pg_advisory_xact_lock(81051609)::text`;
          return result;
        }
      } } });
      Reflect.set(mcp, "prisma", delayed);
      try {
        const [response] = await block(holdAudit, "%pg_advisory_xact_lock%", () => [list()], async tx => {
          if (loss === "membership") await tx.projectMember.update({ where: fileMember, data: { isActive: false } });
          else await tx.mcpToken.update({ where: { id: grant.tokenRecord.id }, data: { status: "revoked", revokedAt: new Date() } });
        });
        assert.equal(reads, 3);
        if (![401, 403].includes(response.statusCode) || response.body.includes(fileProject.id) || response.body.includes(fileProject.name)) {
          fail.push("delivery after " + loss + " withdrawal");
        }
      } finally {
        Reflect.set(mcp, "prisma", runtime);
        if (loss === "membership") await db.projectMember.update({ where: fileMember, data: { isActive: true } });
        assert.equal((await send("/v1/mcp/tokens/" + grant.tokenRecord.id + "/revoke", {})).statusCode, 200);
      }
    }

    // Compare every agent-file table, including file status and timestamps.
    // Token usage and ordinary read audits are intentionally outside this set.
    const fileState = async () => {
      const where = { projectId: fileProject.id };
      const orderBy = { id: "asc" as const };
      return lineageDigest(await Promise.all([
        db.agentMarkdownFileSet.findMany({ where, orderBy }), db.agentMarkdownFile.findMany({ where, orderBy }),
        db.agentMarkdownFileVersion.findMany({ where, orderBy }), db.agentMarkdownSyncRun.findMany({ where, orderBy }),
        db.agentMarkdownFileQualityReport.findMany({ where, orderBy }), db.agentMarkdownFileDriftReport.findMany({ where, orderBy }),
        db.auditEvent.findMany({ where: { ...where, eventType: { in: ["agent_file_set.created", "agent_file.version_created",
          "agent_file.refreshed", "agent_file.marked_stale", "agent_file.manifest_generated"] } }, orderBy })
      ]));
    };
    const fileTools = ["orchestra.list_agent_files", "orchestra.get_agent_file", "orchestra.get_agent_file_status",
      "orchestra.get_stale_agent_files", "orchestra.get_agent_file_quality", "orchestra.get_agent_file_drift",
      "orchestra.get_agent_file_sync_status", "orchestra.get_agent_file_github_readiness"];
    const fileArgs = { projectId: fileProject.id, filePath: "AGENTS.md" };
    const reader = await issue(fileTools);
    const fileRequests = [...fileTools.map(name => tool(name, fileArgs)), ...["", "/AGENTS.md"].map(suffix =>
      rpc("resources/read", { uri: "orchestra://projects/" + fileProject.id + "/agent-files" + suffix }))];
    const checkReads = async (configured: boolean) => {
      const original = await fileState();
      for (const request of fileRequests) {
        const response = await send("/v1/mcp", request, reader.token);
        if (response.statusCode !== 200 || response.body.includes("No agent file set") === configured) {
          fail.push("incorrect file read state, configured=" + configured);
          break;
        }
      }
      if (await fileState() !== original) fail.push("persistent file changes on read, configured=" + configured);
    };
    await checkReads(false);
    const refreshTool = "orchestra.refresh_agent_files";
    const refreshFiles = (secret: string) => send("/v1/mcp", tool(refreshTool, { projectId: fileProject.id }), secret);
    const writer = await issue([refreshTool], true);
    assert.equal((await refreshFiles(writer.token)).statusCode, 403);
    const enabled = engine.context.env.FEATURE_AGENT_FILES_MCP_REFRESH_ENABLED;
    engine.context.env.FEATURE_AGENT_FILES_MCP_REFRESH_ENABLED = true;
    sql(`CREATE FUNCTION hold_refresh_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(81051609); RETURN NEW; END $$;
        CREATE TRIGGER hold_refresh_audit BEFORE INSERT ON audit_events FOR EACH ROW
        WHEN (NEW.event_type='agent_file.refreshed') EXECUTE FUNCTION hold_refresh_audit();`);
    try {
      for (const loss of ["scope", "membership"] as const) {
        const original = await fileState();
        const [response] = await block(holdAudit, auditInsert, () => [refreshFiles(writer.token)], async tx => {
          if (loss === "scope") await tx.mcpToken.update({ where: { id: writer.tokenRecord.id }, data: { allowedToolsJson: [] } });
          else await tx.projectMember.update({ where: fileMember, data: { isActive: false } });
        });
        if (![403, 409].includes(response.statusCode) || response.body.includes("contentMarkdown") || await fileState() !== original) {
          fail.push("persistent refresh after " + loss + " withdrawal");
        }
        if (loss === "scope") await db.mcpToken.update({ where: { id: writer.tokenRecord.id }, data: { allowedToolsJson: [refreshTool] } });
        else await db.projectMember.update({ where: fileMember, data: { isActive: true } });
      }
      assert.equal((await refreshFiles(writer.token)).statusCode, 200);
      assert.equal(await db.agentMarkdownFileVersion.count({ where: { projectId: fileProject.id } }), 7);
      await checkReads(true);
      // This evidence was added after the last refresh. Checking only the
      // seven persisted versions cannot authorize a newly computed preview.
      const preview = await db.artifactVersion.create({ data: {
        projectId: fileProject.id, artifactType: "product_brain", versionNumber: 1, status: "accepted",
        payloadJson: { summary: "Preview-only handoff note", __lineage: { v: 1, refs: [] } }
      } });
      const previewState = await fileState();
      const manifest = rpc("resources/read", { uri: "orchestra://projects/" + fileProject.id + "/agent-files" });
      const initial = await send("/v1/mcp", manifest, reader.token);
      assert.ok(initial.statusCode === 200 && initial.body.includes(preview.id) && !initial.body.includes("__lineage"));
      const waitForFiles = (tx: Prisma.TransactionClient) => tx.$queryRaw`
        SELECT id FROM project_members WHERE project_id = ${fileProject.id}::uuid AND user_id = ${actor.userId}::uuid FOR UPDATE`;
      for (const request of [manifest, ...["get_agent_file_status", "get_stale_agent_files", "get_agent_file_quality",
        "get_agent_file_drift", "get_agent_file_github_readiness"].map(name => tool("orchestra." + name, fileArgs))]) {
        const [withheld] = await block(waitForFiles, "%WITH current_credential%",
          () => [send("/v1/mcp", request, reader.token)],
          tx => tx.artifactVersion.update({ where: { id: preview.id }, data: { status: "superseded" } }));
        assert.ok(withheld.statusCode === 409 && withheld.body.includes("source_access_changed") && !withheld.body.includes(preview.id));
        await db.artifactVersion.update({ where: { id: preview.id }, data: { status: "accepted" } });
      }
      await db.artifactVersion.delete({ where: { id: preview.id } });
      assert.equal(await fileState(), previewState);
      console.log("PASS file manifest and five preview tools withheld a late source absent from all persisted file versions");
      // A populated set must also retain every prior version and receipt.
      for (const loss of ["feature", "revocation"] as const) {
        const original = await fileState();
        const [response] = await block(holdAudit, auditInsert, () => [refreshFiles(writer.token)], async tx => {
          if (loss === "feature") engine.context.env.FEATURE_AGENT_FILES_MCP_REFRESH_ENABLED = false;
          else await tx.mcpToken.update({ where: { id: writer.tokenRecord.id }, data: { status: "revoked", revokedAt: new Date() } });
        });
        engine.context.env.FEATURE_AGENT_FILES_MCP_REFRESH_ENABLED = true;
        assert.ok([401, 403].includes(response.statusCode));
        assert.ok(!response.body.includes("contentMarkdown"));
        assert.equal(await fileState(), original, "Existing set changed after " + loss + " withdrawal");
      }
    } finally {
      sql("DROP TRIGGER hold_refresh_audit ON audit_events; DROP FUNCTION hold_refresh_audit();");
      engine.context.env.FEATURE_AGENT_FILES_MCP_REFRESH_ENABLED = enabled;
      for (const grant of [writer, reader]) assert.equal((await send("/v1/mcp/tokens/" + grant.tokenRecord.id + "/revoke", {})).statusCode, 200);
    }
    assert.deepEqual(fail, []);
    console.log("PASS final MCP credential and delivered project grants held after delayed organization reads");
    console.log("PASS eight read-only MCP tools and two resources left six file tables unchanged with and without a set");
    console.log("PASS opted-in file refresh rolled back creation, versions, status, sync and audits on grant withdrawal, then succeeded");
    console.log("PASS populated file set and receipts remained intact on feature withdrawal and token revocation during refresh");

    const issued = await send("/v1/mcp/tokens", { label: "Release handoff", mode: "team_internal",
      projectIds: [projectId], contextPackId: packId, allowedTools: ["orchestra.get_context_pack"], allowControlledWrites: false });
    assert.equal(issued.statusCode, 201);
    const hosted = issued.json().data;
    assert.equal(hosted.tokenRecord.contextPackId, packId);
    assert.equal(hosted.tokenRecord.readOnly, true);
    // A still-active grant must not disappear from its owner's revocation
    // controls when newer, inactive records fill the history window.
    const later = new Date(Date.now() + 1000);
    await db.mcpToken.createMany({ data: Array.from({ length: 101 }, (_, index) => ({
      orgId: org.id, createdByUserId: user.id, label: "Rotated " + index,
      tokenPrefix: "synthetic", tokenHash: "rotated-" + index, mode: "team_internal" as const,
      status: "revoked" as const, revokedAt: later, createdAt: later,
      allowedProjectIdsJson: [projectId], allowedToolsJson: ["orchestra.get_context_pack"]
    })) });
    const listing = await send("/v1/mcp/tokens");
    assert.equal(listing.statusCode, 200);
    assert.ok(!listing.body.includes(hosted.token));
    const listed = listing.json().data as { id: string; status: string }[];
    assert.ok(listed.some(item => item.id === hosted.tokenRecord.id && item.status === "active"));
    assert.ok(listed.some(item => item.id === stored.tokenId && item.status === "active"));
    assert.ok(listed.filter(item => item.status === "revoked").length <= 100);
    console.log("PASS active grants stay revocable beyond 101 newer inactive grants");
    const access = await send("/v1/mcp", read(packId), hosted.token);
    assert.equal(access.statusCode, 200);
    assert.equal(access.headers["cache-control"], "no-store");
    assert.ok(access.body.includes("seventeen inspectors"));
    const denied = await send("/v1/mcp", read(sibling), hosted.token);
    assert.equal(denied.statusCode, 403);
    assert.ok(!denied.body.includes("seventeen inspectors"));
    assert.equal((await send("/v1/mcp", record(packId, "Read-only attempt", "ab12348"), hosted.token)).statusCode, 403);
    assert.equal(await db.agentRun.count({ where: { projectId, taskTitle: "Read-only attempt" } }), 0);
    assert.equal((await send("/v1/mcp/tokens/" + hosted.tokenRecord.id + "/revoke", {})).statusCode, 200);
    assert.equal((await send("/v1/mcp", read(packId), hosted.token)).statusCode, 401);
    console.log("PASS HTTP team token reads exactly one Preflight, cannot write and stops immediately on revoke");
    await socket.close();
    socket = undefined;
    await engine.close();
    engine = await createLocalEngine(options);
    socket = await serve();
    assert.ok((await relay(read(packId))).result);
    const postflight = record(packId, "Record reviewed work", "ab12345");
    const holdRun = (taskTitle: string, commitSha: string) => (tx: Prisma.TransactionClient) => {
      const key = "mcp-agent-run:" + lineageDigest({ projectId, contextPackId: packId, createdByUserId: actor.userId,
        taskTitle, provider: "codex", commitSha, prUrl: null });
      return tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
    };
    const simultaneous = await block(holdRun("Record reviewed work", "ab12345"), "%pg_advisory_xact_lock%",
      () => [relay(postflight), relay(postflight)]);
    assert.ok(simultaneous.every(row => row.result));
    assert.ok((await relay(postflight)).result);
    assert.equal(await db.agentRun.count({ where: { projectId, contextPackId: packId, taskTitle: "Record reviewed work" } }), 1);
    assert.equal(await db.decisionRecord.count({ where: { projectId } }), 0);
    console.log("PASS private socket restart and a repeated Postflight preserve a single implementation record");
    await db.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
    const withheldPack = await relay(read(packId));
    assert.ok(withheldPack.error && !JSON.stringify(withheldPack).includes("seventeen inspectors"));
    assert.ok((await relay(postflight)).error);
    assert.ok((await send(exportPath, { format: "codex_prompt" })).statusCode >= 400);
    assert.equal(await db.agentRun.count({ where: { projectId, contextPackId: packId } }), 1);
    console.log("PASS withdrawn evidence blocks old Preflight, replayed Postflight and fresh export");
    await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
    assert.ok((await relay(read(packId))).result);
    const [revokedRun] = await block(holdRun("Interrupted permission", "ab12346"), "%pg_advisory_xact_lock%",
      () => [relay(record(packId, "Interrupted permission", "ab12346"))], tx =>
        tx.mcpToken.update({ where: { id: stored.tokenId }, data: { status: "revoked", revokedAt: new Date() } }));
    assert.ok(revokedRun.error);
    assert.equal(await db.agentRun.count({ where: { projectId, taskTitle: "Interrupted permission" } }), 0);
    console.log("PASS revocation during a blocked Postflight prevents any implementation record");
    assert.equal((await inspect(packId))[0].setup, undefined);
    assert.equal((await inspect())[0].id, pairing.id);
    await revokeDesktopPairing(pairing.id, host, settings);
    assert.equal((await settings.read()).mcp?.length, 0);
    assert.ok((await socketCall(read(packId))).error);
    const next = await createDesktopPairing({ projectId, packId, client: "vscode" }, host, settings);
    const nextRecord = (await settings.read()).mcp![0];
    assert.ok(nextRecord.token !== stored.token && next.id !== pairing.id);
    assert.ok((await socketCall(read(packId))).error);
    await revokeDesktopPairing(next.id, host, settings);
    const neverUsed = await db.mcpToken.findUniqueOrThrow({ where: { id: nextRecord.tokenId } });
    assert.equal(neverUsed.status, "revoked");
    assert.equal(neverUsed.lastUsedAt, null);
    console.log("PASS used and unused pairings revoke across reconnect and stale exported setup cannot read");
    const stale = await createDesktopPairing({ projectId, packId, client: "codex" }, host, settings);
    const staleRecord = (await settings.read()).mcp![0];
    assert.equal(pairingStatus({ expiresAt: stale.expiresAt }), "pair_again");
    assert.equal(pairingStatus({ bindingVersion: 1, expiresAt: new Date(0).toISOString() }), "expired");
    assert.equal(pairingStatus(staleRecord), "active");
    assert.ok((await socketCall(read(packId), staleRecord.token)).result);
    const fresh = await send(base + "/agent-context-packs/" + packId + "/refresh", {});
    assert.equal(fresh.statusCode, 200);
    assert.ok((await socketCall(read(packId), staleRecord.token)).error);
    assert.equal((await inspect(packId))[0].setup, undefined);
    assert.ok((await socketCall(record(packId, "Stale revision", "ab12347"), staleRecord.token)).error);
    assert.equal(await db.agentRun.count({ where: { projectId, taskTitle: "Stale revision" } }), 0);
    await revokeDesktopPairing(stale.id, host, settings);
    const current = await createDesktopPairing({ projectId, packId, client: "codex" }, host, settings);
    const currentRecord = (await settings.read()).mcp![0];
    assert.ok((await socketCall(read(packId), currentRecord.token)).result);
    await db.mcpToken.update({ where: { id: currentRecord.tokenId }, data: {
      allowedToolsJson: ["orchestra.get_context_pack", "orchestra.record_agent_run"]
    } });
    assert.ok((await socketCall(read(packId), currentRecord.token)).error);
    assert.ok((await socketCall(read(sibling), currentRecord.token)).error);
    assert.equal((await inspect(packId))[0].setup, undefined);
    console.log("PASS refreshed, revoked and downgraded pairings stay revocable without exposing setup");
    await revokeDesktopPairing(current.id, host, settings);
    console.log("PASS new Preflight revisions need new pairings and legacy grants cannot silently expand");
    const unwritable = new ProtectedSettingsStore(protectedRoot, { ...protection, encryptString: () => { throw new Error("Simulated vault failure"); } });
    await assert.rejects(createDesktopPairing({ projectId, packId, client: "codex" }, host, unwritable), /vault failure/);
    assert.equal(await db.mcpToken.count({ where: { orgId: org.id, status: "active" } }), 0);
    sql(`CREATE FUNCTION fail_grant_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'synthetic grant audit failure'; END $$;
          CREATE TRIGGER fail_grant_audit BEFORE INSERT ON audit_events FOR EACH ROW
          WHEN (NEW.event_type='mcp_token_created') EXECUTE FUNCTION fail_grant_audit();`);
    try {
      const failed = await send("/v1/mcp/tokens", { label: "Interrupted issuance", mode: "team_internal",
        projectIds: [projectId], contextPackId: packId, allowedTools: ["orchestra.get_context_pack"] });
      assert.equal(failed.statusCode, 500);
      assert.equal(await db.mcpToken.count({ where: { orgId: org.id, label: "Interrupted issuance" } }), 0);
    } finally {
      sql("DROP TRIGGER fail_grant_audit ON audit_events; DROP FUNCTION fail_grant_audit();");
    }
    console.log("PASS audit failure leaves no unowned grant");
    const audit = JSON.stringify(await db.auditEvent.findMany({ where: { orgId: org.id }, select: { payloadJson: true } }));
    assert.ok(!audit.includes(token) && !audit.includes(hosted.token) && !audit.includes(stored.token) && !audit.includes(code.pairingCode));
    console.log("PASS failed vault save revokes the newly issued token, audit payloads exclude raw credentials");
    await verifyExportGuard(db, sql, engine, (await createProject("Agent Files publication")).id, actor, block);
    await verifyPackLifecycle(db, sql, engine, (await createProject("Pack lifecycle")).id, actor);
    await verifyPostflight(db, sql, engine, projectId, org.id, await createPack("Postflight late source withdrawal"));
    await verifyRevocationRecovery(db, sql, send, (await createProject("Revocation audit recovery")).id, actor, async () => {
      await socket?.close();
      socket = undefined;
      await engine.close();
      engine = await createLocalEngine(options);
    });
  } finally {
    globalThis.fetch = originalFetch;
    OfflineGenerationProvider.prototype.generateObject = originalGeneration;
    await socket?.close();
    await engine.close();
  }
}
