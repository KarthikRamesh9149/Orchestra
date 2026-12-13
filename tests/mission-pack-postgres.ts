import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { stableBodyHash } from "../src/lib/communications/idempotency.js";
import { MessageIngestionService } from "../src/modules/communications/message-ingestion.service.js";

// In the disposable editor suite, wait for the actual row or audit insert.
// Independent writes run on a different PostgreSQL connection. The HTTP
// requests still use the local token and a signed, revocable identity.
export async function verifyPackLifecycle(db: PrismaClient, sql: (query: string) => string,
  engine: Awaited<ReturnType<typeof createLocalEngine>>, projectId: string, actor: { userId: string; orgId: string }) {
  const session = await db.refreshToken.create({ data: { ...actor, tokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + 600_000) } });
  const jwt = engine.app.jwt.sign({ ...actor, typ: "access", sessionId: session.sessionId, exp: Math.floor(Date.now() / 1000) + 300 });
  const send = async (url: string, payload?: object, method: "GET" | "POST" | "DELETE" = payload ? "POST" : "GET", token = jwt) =>
    engine.app.inject({ method, url, payload, headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + token } });
  const email = randomUUID() + "@example.invalid";
  const peer = await db.user.create({ data: { orgId: actor.orgId, displayName: "Pack manager", email, normalizedEmail: email,
    globalRole: "member", workspaceRoleDefault: "manager" } });
  const key = { organizationId: actor.orgId, userId: peer.id };
  await db.organizationMembership.upsert({ where: { organizationId_userId: key }, update: {},
    create: { ...key, globalRole: "member", workspaceRoleDefault: "manager" } });
  const peerGrant = await db.projectMember.create({ data: { projectId, userId: peer.id, projectRole: "manager" } });
  const peerSession = await db.refreshToken.create({ data: { userId: peer.id, orgId: actor.orgId,
    tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 600_000) } });
  const peerJwt = engine.app.jwt.sign({ userId: peer.id, orgId: actor.orgId, typ: "access",
    sessionId: peerSession.sessionId, exp: Math.floor(Date.now() / 1000) + 300 });
  const base = "/v1/projects/" + projectId;
  const packs = base + "/agent-context-packs";
  const runs = base + "/agent-runs";
  const create = async (title: string, visibility = "internal", extras: object = {}) => {
    const response = await send(packs, { title, taskPrompt: "Review six approved release notes for handoff",
      taskType: "implementation", sourceMode: "task_prompt", budgetPreset: "compact", visibility,
      includeEvidenceDomains: ["project_context"], ...extras });
    assert.equal(response.statusCode, 201, title + " create failed " + response.json().error?.code);
    return response;
  };
  const note = async (title: string, importance: "high" | "normal") => db.projectContextEntry.create({ data: {
    projectId, orgId: actor.orgId, createdByUserId: actor.userId, updatedByUserId: actor.userId, type: "manual_note", importance,
    title, body: title + " evidence", bodyHash: stableBodyHash(title + " evidence")
  } });
  const safe = await Promise.all(Array.from({ length: 6 }, (_, n) => note("Release item " + n, "high")));
  const omitted = await note("Orchid PRIVATE_KEY migration", "normal");
  const failures: string[] = [];
  const check = (ok: boolean, detail: string) => { if (!ok) failures.push(detail); };
  const first = await create("Selected material");
  const selected = first.json().data;
  assert.equal(selected.sources.length, 6);
  assert.ok(selected.sources.every((s: { sourceRefId: string }) => safe.some(row => row.id === s.sourceRefId)));
  await db.projectContextEntry.update({ where: { id: omitted.id }, data: { deletedAt: new Date(), status: "deleted" } });
  const service = engine.context.services.agentContextPackService;
  const path = packs + "/" + selected.id;
  const output = await send(path + "/exports", { format: "codex_prompt" });
  const detail = await send(path);
  const native = await service.getPreflightExport(projectId, selected.id, actor.userId);
  const listed = await send(packs);
  for (const [label, text] of Object.entries({ create: first.body, detail: detail.body, list: listed.body,
    export: output.body, native: native.bodyMarkdown })) check(!text.includes("Orchid"), "omitted title in " + label);
  assert.ok(detail.statusCode === 200 && output.statusCode === 200 && detail.body.includes(safe[0].title));
  const sensitive = await note("Synthetic PRIVATE_KEY change", "normal");
  const seed = { sourceMode: "manual_context", seedReference: { type: "manual_context", id: sensitive.id } };
  for (const visibility of ["internal", "redacted"]) {
    const chosen = await create("Selected sensitive source", visibility, seed);
    const chosenPath = packs + "/" + chosen.json().data.id;
    assert.ok(chosen.json().data.sources.some((row: { sourceRefId: string }) => row.sourceRefId === sensitive.id));
    for (const response of [chosen, await send(chosenPath), await send(chosenPath + "/exports/preview", { format: "codex_prompt" })]) {
      check(!response.body.includes("PRIVATE_KEY"), "sensitive selected title " + visibility);
    }
    if (visibility === "internal") {
      const saved = await service.getPreflightExport(projectId, chosen.json().data.id, actor.userId);
      check(!saved.bodyMarkdown.includes("PRIVATE_KEY"), "sensitive selected title native");
    }
  }
  const raw = await db.projectContextEntry.findUniqueOrThrow({ where: { id: sensitive.id } });
  assert.equal(raw.title, "Synthetic PRIVATE_KEY change");
  await db.projectContextEntry.update({ where: { id: sensitive.id }, data: { deletedAt: new Date(), status: "deleted" } });
  const legacy = (await create("Unbound legacy warning")).json().data;
  const oldDiagnostic = "Excluded invalid citation for Orchid PRIVATE_KEY migration: unsafe_citation";
  await db.agentContextPack.update({ where: { id: legacy.id }, data: {
    warningsJson: [oldDiagnostic], limitationsJson: [oldDiagnostic], bodyMarkdown: legacy.bodyMarkdown + oldDiagnostic
  } });
  const legacyPath = packs + "/" + legacy.id;
  for (const request of [await send(legacyPath), await send(packs),
    await send(legacyPath + "/exports", { format: "codex_prompt" }), await send(legacyPath + "/archive", {})]) {
    check(!request.body.includes("Orchid"), "legacy warning leaked " + request.statusCode);
  }

  type Command = () => ReturnType<typeof send>;
  const race = async (lock: (tx: Prisma.TransactionClient) => Promise<unknown>, pattern: string, commands: Command[],
    change?: () => Promise<unknown>) => {
    const pending: ReturnType<Command>[] = [];
    await db.$transaction(async tx => {
      await lock(tx);
      for (const start of commands) {
        pending.push(start());
        const deadline = Date.now() + 4000;
        for (;;) {
          const [row] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename='decision_runtime' AND wait_event_type='Lock' AND query ILIKE ${pattern}`;
          if (row.n >= pending.length) break;
          assert.ok(Date.now() < deadline, "Missing pack lock wait " + pattern);
          await delay(8);
        }
      }
      await change?.();
    }, { timeout: 12_000 });
    return Promise.all(pending);
  };
  const remove = (id: string) => send(packs + "/" + id, undefined, "DELETE");
  const sourceIds = async (packId: string) => (await db.agentContextPackSource.findMany({ where: { packId },
    orderBy: { id: "asc" }, select: { id: true } })).map(row => row.id).join(",");
  for (const action of ["archive", "refresh"]) {
    const { id, title } = (await create("Delete before " + action)).json().data;
    const sources = await sourceIds(id);
    const [deleted, blocked] = await race(tx => tx.$queryRaw`SELECT id FROM agent_context_packs WHERE id = ${id}::uuid FOR UPDATE`,
      "%agent_context_packs%", [() => remove(id), () => send(packs + "/" + id + "/" + action, {}, "POST", peerJwt)]);
    const row = await db.agentContextPack.findUniqueOrThrow({ where: { id } });
    check(deleted.statusCode === 200 && [404, 409].includes(blocked.statusCode) && !blocked.body.includes(title) &&
      row.status === "deleted" && !!row.deletedAt && await sourceIds(id) === sources, "terminal delete versus " + action);
    const events = await db.auditEvent.findMany({ where: { projectId, entityId: id,
      eventType: { in: ["agent_context_pack_deleted", "agent_context_pack_refreshed", "agent_context_pack_archived"] } } });
    check(events.length === 1 && events[0].eventType === "agent_context_pack_deleted" && events[0].actorUserId === actor.userId,
      "single delete receipt versus " + action);
    check((await send(packs + "/" + id)).statusCode === 404 && !(await send(packs + "?status=deleted")).body.includes(title),
      "deleted filtering after " + action);
  }
  for (const action of ["refresh", "archive"]) {
    const { id } = (await create("Withdraw before " + action)).json().data;
    const sources = await sourceIds(id);
    const [withdrawn] = await race(tx => tx.$queryRaw`SELECT id FROM agent_context_packs WHERE id = ${id}::uuid FOR UPDATE`,
      "%agent_context_packs%", [() => send(packs + "/" + id + "/" + action, {}, "POST", peerJwt)],
      () => db.projectMember.update({ where: { id: peerGrant.id }, data: { isActive: false } }));
    const row = await db.agentContextPack.findUniqueOrThrow({ where: { id } });
    const receipts = await db.auditEvent.count({ where: { entityType: "agent_context_pack", entityId: id, actorUserId: peer.id } });
    check([403,409].includes(withdrawn.statusCode) && !withdrawn.body.includes("Withdraw before") &&
      !receipts && row.status === "active" && !row.refreshedAt && await sourceIds(id) === sources, "lost role before " + action);
    await db.projectMember.update({ where: { id: peerGrant.id }, data: { isActive: true } });
    assert.equal((await remove(id)).statusCode, 200);
  }
  const stray = (await create("Stale lifecycle marker")).json().data;
  await db.agentContextPack.update({ where: { id: stray.id }, data: { deletedAt: new Date() } });
  check((await send(packs + "/" + stray.id)).statusCode === 404 && !(await send(packs)).body.includes(stray.title),
    "legacy tombstone with active status");
  await db.agentContextPack.update({ where: { id: stray.id }, data: { status: "deleted" } });

  sql(`CREATE FUNCTION pause_export_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(81051831); RETURN NEW; END $$;
    CREATE TRIGGER pause_export_receipt BEFORE INSERT ON audit_events FOR EACH ROW
    WHEN (NEW.event_type IN ('agent_context_pack_export_generated','agent_context_pack_export_previewed'))
    EXECUTE FUNCTION pause_export_receipt();`);
  try {
    for (const suffix of ["/exports", "/exports/preview"]) {
      const { id, title } = (await create("Disappear during " + suffix)).json().data;
      const [response] = await race(tx => tx.$queryRaw`SELECT pg_advisory_xact_lock(81051831)::text`, "%INSERT INTO%audit_events%",
        [() => send(packs + "/" + id + suffix, { format: "codex_prompt" })],
        async () => { assert.equal((await remove(id)).statusCode, 200); });
      const exports = await db.auditEvent.count({ where: { projectId, entityId: id,
        eventType: { in: ["agent_context_pack_export_previewed", "agent_context_pack_export_generated"] } } });
      check([404, 409].includes(response.statusCode) && !response.body.includes(title) && !response.body.includes(safe[0].title) &&
        exports === 0, "deleted during " + suffix + " audit");
    }
  } finally {
    sql("DROP TRIGGER pause_export_receipt ON audit_events; DROP FUNCTION pause_export_receipt();");
  }
  check((await send(packs + "?status=deleted")).json().meta.totalCount === 0, "explicit tombstone total");
  const run = async (name: string, visibility = "internal") => {
    const created = await send(runs, { taskTitle: name, taskType: "implementation", status: "completed", visibility });
    assert.equal(created.statusCode, 201);
    return created.json().data.id as string;
  };
  const runId = await run("Visible run");
  const retired = await run("Retired run");
  assert.equal((await send(runs + "/" + retired + "/archive", {})).statusCode, 200);
  await run("Private run", "redacted");
  await create("Private pack", "redacted");
  const archived = (await create("Retired pack")).json().data.id;
  assert.equal((await send(packs + "/" + archived + "/archive", {})).statusCode, 200);
  const grant = await send("/v1/mcp/tokens", { label: "Read projections", mode: "team_internal", projectIds: [projectId],
    allowedTools: ["orchestra.list_context_packs", "orchestra.get_context_pack", "orchestra.list_agent_runs",
      "orchestra.get_agent_run", "orchestra.search_project_context"] });
  assert.equal(grant.statusCode, 201);
  const rpc = (method: string, params: object) => send("/v1/mcp", { jsonrpc: "2.0", id: 1, method, params }, "POST", grant.json().data.token);
  const tool = (name: string, args: object) => rpc("tools/call", { name: "orchestra." + name, arguments: { projectId, ...args } });
  for (const [resource, name, id] of [["context-packs", "list_context_packs", selected.id], ["agent-runs", "list_agent_runs", runId]]) {
    for (const size of [1, 25, 0]) {
      const response = size ? await tool(name, { pageSize: size }) :
        await rpc("resources/read", { uri: "orchestra://projects/" + projectId + "/" + resource });
      const result = response.json().result;
      const page = size ? result?.structuredContent?.data : result && JSON.parse(result.contents[0].text).data;
      check(response.statusCode === 200 && page?.meta.totalCount === 1 && page.items.length === 1 && page.items[0].id === id,
        "MCP active before pagination " + resource + " " + size);
    }
  }
  // Pause a genuine service read after materialization. Only its ordering
  // changes. The signed request, implementation and both database writes run.
  const afterRead = async (instance: object, key: string, start: Command, change: () => Promise<unknown>) => {
    const original = Reflect.get(instance, key);
    let calls = 0;
    const own = Object.hasOwn(instance, key);
    Reflect.set(instance, key, async function(this: unknown, ...args: unknown[]) {
      const row = await Reflect.apply(original, this, args);
      if (++calls === 1) await change();
      return row;
    });
    try {
      const result = await start();
      assert.ok(calls > 0, "Missing read barrier " + key);
      return result;
    } finally {
      if (own) Reflect.set(instance, key, original);
      else Reflect.deleteProperty(instance, key);
    }
  };
  // Direct inspection and export use the same terminal authority
  // guarantee as MCP, including list metadata and historical snapshots.
  const reads = engine.context.services.agentRunMemoryService;
  for (const [key, url] of [["getPack", path], ["getPreflightExport", path + "?purpose=export"], ["listPacks", packs]]) {
    const oldTitle = selected.title;
    const prior = await send(url);
    assert.equal(prior.statusCode, 200, key);
    const stale = await afterRead(service, key, () => send(url),
      async () => { assert.equal((await send(path + "/refresh", {})).statusCode, 200); });
    check(stale.statusCode === 409 && !stale.body.includes(oldTitle) && !stale.body.includes(safe[0].title),
      "direct " + key + " refreshed before handoff");
  }
  for (const [key, url] of [["getRun", runs + "/" + runId], ["listRuns", runs]]) {
    const stale = await afterRead(reads, key, () => send(url), async () => {
      const row = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
      await db.agentRun.update({ where: { id: runId }, data: { taskTitle: "Never stale", updatedAt: row.updatedAt } });
    });
    check(stale.statusCode === 409 && !stale.body.includes("Visible run"), "direct " + key + " same-time replacement");
    await db.agentRun.update({ where: { id: runId }, data: { taskTitle: "Visible run" } });
  }
  const stalePack = await afterRead(service, "getPack", () => tool("get_context_pack", { packId: selected.id }),
    async () => { assert.equal((await send(path + "/refresh", {})).statusCode, 200); });
  check(stalePack.statusCode === 409 && !stalePack.body.includes(safe[0].title), "MCP pack replaced after read");
  assert.equal((await tool("get_context_pack", { packId: selected.id })).statusCode, 200);
  const staleRun = await afterRead(engine.context.services.agentRunMemoryService, "getRun", () => tool("get_agent_run", { runId }),
    async () => { await db.agentRun.update({ where: { id: runId }, data: { taskTitle: "Corrected run" } }); });
  check(staleRun.statusCode === 409 && !staleRun.body.includes("Visible run"), "MCP run replaced after read");
  assert.ok((await tool("get_agent_run", { runId })).body.includes("Corrected run"));

  const acceptedId = await run("Larkspur review");
  const runUrl = runs + "/" + acceptedId;
  const approval = await send(runUrl + "/review", {
    reviewResult: "accepted", reviewedDigest: (await send(runUrl)).json().data.reviewDigest
  }, "POST", peerJwt);
  assert.equal(approval.statusCode, 200, "controlled two-person review");
  const reviewed = await db.agentRun.findUniqueOrThrow({ where: { id: acceptedId } });
  const verifyTool = () => tool("search_project_context", { query: "Larkspur" });
  const positive = await verifyTool();
  check(positive.statusCode === 200 && positive.body.includes("human_reviewed_implementation_evidence") &&
    !positive.body.includes("promptSent") && !positive.body.includes("fullOutput"), "proven review only in public MCP projection");
  assert.equal((await send(runUrl)).json().data.unverifiedClaims, false);
  const withheld = await afterRead(reads, "getRun", () => send(runUrl), () => db.agentRun.update({
    where: { id: acceptedId }, data: { fullOutput: "synthetic altered bytes", updatedAt: reviewed.updatedAt }
  }));
  check(withheld.statusCode === 409 && !withheld.body.includes("Larkspur"), "direct approval changed outside public projection");
  const history = (await send(runUrl)).json().data;
  const filtered = (await send(runs + "?status=accepted")).json();
  const unproven = await verifyTool();
  check(history.status === "unverified_review" && history.unverifiedClaims && history.humanReviewResult === "unreviewed" &&
    filtered.meta.totalCount === 0 && !filtered.data.length && unproven.statusCode === 200 &&
    !unproven.body.includes("Larkspur review") && !unproven.body.includes("human_reviewed_implementation_evidence"),
    "changed private bytes block acceptance, filtered totals and public MCP credit");
  await db.agentRun.update({ where: { id: acceptedId }, data: { fullOutput: reviewed.fullOutput, updatedAt: reviewed.updatedAt } });
  const lostSession = await afterRead(reads, "listRuns", () => send(runs, undefined, "GET", peerJwt),
    () => db.refreshToken.update({ where: { id: peerSession.id }, data: { revokedAt: new Date() } }));
  check([401, 403].includes(lostSession.statusCode) && !lostSession.body.includes("Larkspur"), "direct run list with late logout");

  const runtime: PrismaClient = Reflect.get(engine.context.services.mcpService, "prisma");
  const { id: connectorId } = await db.communicationConnector.create({ data: { projectId, provider: "slack",
    accountLabel: "Synthetic input", createdBy: actor.userId, status: "connected", configJson: { desktop: true, channelIds: ["C1"] } } });
  const ingest = new MessageIngestionService(runtime, { enqueue: async () => {} }, true);
  const write = (bodyText: string) => ingest.ingestNormalizedBatch({ projectId, connectorId, provider: "slack",
    threads: [{ providerThreadId: "C1:42", subject: "Fixture", participants: [] }],
    messages: [{ providerMessageId: "C1:42", senderLabel: "Public fixture", sentAt: "2026-01-01T00:00:00.000Z", bodyText, messageType: "user" }] });
  await write("Garnet earlier text");
  const search = () => tool("search_project_context", { query: "Garnet" });
  assert.ok((await search()).body.includes("Garnet earlier text"));
  const staleMessage = await afterRead(runtime.communicationMessage, "findMany", search, () => write("Garnet corrected text"));
  check(staleMessage.statusCode === 409 && !staleMessage.body.includes("Garnet earlier text"), "same ID message correction");
  const same = await db.communicationMessage.findFirstOrThrow({ where: { projectId, connectorId } });
  const staleSender = await afterRead(runtime.communicationMessage, "findMany", search, () =>
    db.communicationMessage.update({ where: { id: same.id }, data: { senderLabel: "Different speaker" } }));
  check(staleSender.statusCode === 409 && !staleSender.body.includes("Public fixture"), "same hash and date sender correction");
  const current = await search();
  assert.ok(current.body.includes("Garnet corrected text") && current.body.includes("Different speaker"));
  await db.projectContextEntry.update({ where: { id: safe[0].id }, data: { deletedAt: new Date(), status: "deleted" } });
  check((await send(path)).statusCode === 409 && !(await send(packs)).body.includes(selected.title),
    "selected source withdrawal");
  assert.deepEqual(failures, []);
  console.log("PASS explicit and inconsistent tombstones, delete versus archive and refresh, both export audit withdrawals");
  console.log("PASS omitted and historical free-text diagnostics withheld, selected source access rechecked");
  console.log("PASS signed pack export and inspection, same-time replacement, review evidence, list counts, late logout and stale public labels");
  console.log("PASS signed MCP tools and resources filter lifecycle before pagination, pin mutable packs, runs, message text and sender");
}
