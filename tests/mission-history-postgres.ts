// Invoke only via the disposable socket-only cluster in scripts/desktop/mission-decisions.ts --history.
// Keep the independent fixed-port integration guard in desktop-engine.integration.test.ts intact.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { verifySectionReviews } from "./mission-section-review-postgres.js";
import { verifyInboxWrites } from "./mission-inbox-postgres.js";
import { verifyInboxGuard } from "./mission-inbox-guard-postgres.js";
import { verifyBrainReadGuard } from "./mission-brain-guard-postgres.js";
import { verifyClientShareGuard } from "./mission-client-share-postgres.js";
import { verifyDecisionLinks } from "./mission-fde-link-postgres.js";
import { downloadDocument, downloadPreflight } from "../apps/desktop/src/document-download.js";
import type { HostClient } from "../apps/desktop/src/host-client.js";
import { join } from "node:path";
import type { Prisma, PrismaClient } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { authorizeLineage, proposalLineage, readLineage, sealLineage, type LineageRef } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { proposalReviewDigest } from "../src/modules/changes/decision-snapshot.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;
type Options = { databaseUrl: string; installationRoot: string };

// Seed a synthetic provider and completed run. Review the run through
// the signed HTTP service, then exercise the receipt boundary
// twice while both writers wait behind the same PostgreSQL proposal lock.
async function issueConcurrently(engine: Engine, owner: PrismaClient, headers: Record<string, string>,
  orgId: string, projectId: string, actor: string, proposalId: string, decisionId: string, packId: string,
  credentials: { email: string; password: string }) {
  const db = engine.context.prisma;
  const scope = { orgId, projectId };
  const githubRepositoryId = randomUUID(), sha = "a".repeat(40);
  const installation = await owner.gitHubInstallation.create({ data: { orgId, githubInstallationId: randomUUID(), status: "active" } });
  const repository = await owner.gitHubRepository.create({ data: { orgId, githubRepositoryId, installationId: installation.id,
    owner: "fixture", name: "delivery", fullName: "fixture/delivery" } });
  const binding = { ...scope, installationId: installation.id, repositoryId: repository.id };
  const linked = await owner.gitHubRepositoryProjectLink.create({ data: { ...binding, linkedByUserId: actor } });
  const evidence = await Promise.all((["github_commit", "github_check_run", "github_deployment_status"] as const).map(evidenceType =>
    owner.gitHubEngineeringEvidence.create({ data: { ...binding, repositoryLinkId: linked.id, githubRepositoryId,
      repositoryOwner: "fixture", repositoryName: "delivery", evidenceType,
      providerId: [evidenceType.slice(7), githubRepositoryId, evidenceType === "github_commit" ? sha : randomUUID()].join(":"),
      sha, status: evidenceType === "github_commit" ? "pushed" : "success", occurredAt: new Date(),
      payloadJson: evidenceType === "github_deployment_status" ? { environment: "production", state: "success" } : {}
    } })));
  const email = randomUUID() + "@example.invalid";
  const author = await owner.user.create({ data: { orgId, email, normalizedEmail: email, displayName: "Synthetic author",
    passwordHash: await hashPassword(randomUUID(), 4), globalRole: "member", workspaceRoleDefault: "dev" } });
  const pack = await sealLineage(db, projectId, actor, [{ kind: "agent_pack", id: packId }]);
  const runData = {
    ...scope, taskType: "implementation", taskTitle: "Synthetic delivery", status: "completed",
    createdByUserId: author.id, updatedByUserId: author.id, indexedForSocrates: false, contextPackId: packId,
    commitSha: sha, prUrl: "https://github.com/fixture/delivery/pull/1", testStatus: "passed", exportRefJson: { __lineage: pack },
    filesChangedJson: [], modulesTouchedJson: [], testsRunJson: [], docsUpdatedJson: [], risksFoundJson: [],
    followUpQuestionsJson: [], limitationsJson: [], warningsJson: []
  } satisfies Prisma.AgentRunUncheckedCreateInput;
  const completed = await owner.agentRun.create({ data: runData });
  const review = await engine.app.inject({ method: "POST", headers,
    url: "/v1/projects/" + projectId + "/agent-runs/" + completed.id + "/review",
    payload: { reviewResult: "accepted", reviewedDigest: lineageDigest(completed) } });
  assert.equal(review.statusCode, 200);
  const reviewed = await owner.agentRun.findUniqueOrThrow({ where: { id: completed.id } });
  const event = await owner.auditEvent.findFirstOrThrow({ where: { ...scope, entityId: reviewed.id,
    entityType: "agent_run", eventType: "agent_run_accepted", actorUserId: actor } });
  const payload = event.payloadJson as Prisma.InputJsonObject;
  assert.equal(payload.reviewedDigest, lineageDigest(completed));
  const read = () => engine.context.services.deliveryIntelligenceService.getTrace(
    projectId, "proposal:" + proposalId, { userId: actor, orgId });
  const issue = async () => {
    const response = await engine.app.inject({ method: "POST", headers,
      url: "/v1/projects/" + projectId + "/delivery/receipts/proposal:" + proposalId });
    return { status: response.statusCode, id: response.json().data?.id, hash: response.json().data?.contentHash };
  };
  const decisionLinks = "/v1/projects/" + projectId + "/fde-readiness/decision-links";
  const injectedDigest = "f".repeat(64);
  const link = async (overrides: Record<string, unknown> = {}) => {
    const response = await engine.app.inject({ method: "POST", headers, url: decisionLinks,
      payload: { decisionId, targetType: "agent_run", targetRef: reviewed.id, relationshipType: "implements_decision",
        confidence: "exact_link", evidenceIds: evidence.map(row => row.id),
        metadata: { __delivery: injectedDigest, __lineage: { v: 1, refs: [] } }, ...overrides } });
    assert.equal(response.statusCode, 201);
    assert(!response.body.includes(injectedDigest));
    return response.json().data.id as string;
  };
  for (const [test,overrides] of [
    ["rejected", { relationshipType: "rejected_alternative" }], ["context", { relationshipType: "decision_context" }],
    ["possible", { relationshipType: "possible_related" }], ["unverified", { confidence: "unverified" }],
    ["wrong-target", { targetRef: randomUUID() }], ["semantic", { confidence: "strong_semantic" }],
    ["manual", { confidence: "manual_linked" }]
  ] as const) {
    const id = await link(overrides);
    const listing = await engine.app.inject({ headers, url: decisionLinks });
    assert.equal(listing.statusCode, 200);
    assert(listing.json().data.items.some((row: { id: string }) => row.id === id));
    const observed = await read();
    const denied = !observed.receiptEligible && !observed.steps.some(row =>
      ["implementation_recorded", "tests_passed", "deployment_observed", "implementation_verified"].includes(row.key) && row.status === "complete");
    console.log(JSON.stringify({ stage: "context_only_link", test, denied }));
    assert(denied);
    assert.equal((await issue()).status, 409);
    assert.equal(await owner.decisionReceipt.count({ where: { projectId, proposalId } }), 0);
  }
  // A valid commit link cannot borrow CI or deployment rows from the
  // contextual relationships, even when all point at the same SHA.
  await link({ evidenceIds: [evidence[0].id] });
  const partial = await read();
  assert.equal(partial.steps.find(row => row.key === "implementation_recorded")?.status,"complete");
  assert.equal(partial.steps.find(row => row.key === "tests_passed")?.status,"blocked");
  assert.equal(partial.steps.find(row => row.key === "deployment_observed")?.status,"blocked");
  assert.equal((await issue()).status,409);
  // A deployment request can have a task called "success". Sign a new
  // exact link to that request so that the denial tests evidence semantics.
  const deployment = evidence[2];
  try {
    await owner.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
      data: { evidenceType: "github_deployment", providerId: "deployment:" + githubRepositoryId + ":" + randomUUID(),
        payloadJson: { action: "created", environment: "production" } } });
    await link();
    const requested = await read();
    assert.equal(requested.steps.find(row => row.key === "tests_passed")?.status, "complete");
    assert.equal(requested.steps.find(row => row.key === "deployment_observed")?.status, "blocked");
    assert.equal((await issue()).status, 409);
  } finally {
    await owner.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
      data: { evidenceType: deployment.evidenceType, providerId: deployment.providerId, updatedAt: deployment.updatedAt,
        payloadJson: deployment.payloadJson as Prisma.InputJsonObject } });
  }
  const linkId = await link();
  const trace = await read();
  console.log(JSON.stringify({ stage: "delivery_ready", eligible: trace.receiptEligible,
    incomplete: trace.steps.filter(row => row.status === "blocked").map(row => row.key) }));
  assert(trace.receiptEligible);
  // Retain a readable terminal run while withdrawing or changing its
  // approval proof. Repoint all three provider rows at the same new SHA
  // to exercise the human proof independently of commit matching.
  const changeCommit = async (value: string) => {
    await owner.agentRun.update({ where: { id: reviewed.id }, data: { commitSha: value, updatedAt: reviewed.updatedAt } });
    for (const row of evidence) await owner.gitHubEngineeringEvidence.update({ where: { id: row.id },
      data: { sha: value, updatedAt: row.updatedAt } });
  };
  for (const test of ["missing", "staleInput", "staleResult", "changedCommit", "wrongReviewer", "wrongSubject"] as const) {
    try {
      if (test === "changedCommit") await changeCommit("b".repeat(40));
      else await owner.auditEvent.update({ where: { id: event.id }, data:
        test === "missing" ? { eventType: "synthetic_unverified" } :
        test === "wrongReviewer" ? { actorUserId: author.id } :
        test === "wrongSubject" ? { entityId: randomUUID() } :
        { payloadJson: { ...payload, [test === "staleInput" ? "reviewedDigest" : "resultDigest"]: "0".repeat(64) } }
      });
      const observed = await read();
      const stage = observed.steps.find(row => row.key === "implementation_verified");
      const denied = stage?.status === "blocked" && !observed.receiptEligible && (await issue()).status === 409;
      console.log(JSON.stringify({ stage: "unverified_run", test, denied }));
      assert(denied);
      assert.equal(await owner.decisionReceipt.count({ where: { projectId, proposalId } }), 0);
    } finally {
      if (test === "changedCommit") await changeCommit(sha);
      else await owner.auditEvent.update({ where: { id: event.id }, data: { actorUserId: actor,
        entityId: reviewed.id, eventType: event.eventType, payloadJson: payload } });
    }
  }
  // A second row has the identical pack and revision, and every accepted
  // flag, but no review event. It remains an observation outside the receipt.
  const unproven = await owner.agentRun.create({ data: { ...runData, taskTitle: "Unverified prior run",
    status: "accepted", humanReviewResult: "accepted", reviewedByUserId: actor, reviewedAt: new Date(),
    updatedByUserId: actor, unverifiedClaims: false, requiresHumanReview: false } });
  const mixed = await read();
  assert(mixed.receiptEligible);
  assert(mixed.steps.find(row => row.key === "implementation_recorded")?.evidence.some(item =>
    item.id === "agent-run:" + unproven.id && item.status === "unverified_review"));
  assert(!(await authorizeLineage(db, projectId, actor, [[{ kind: "agent_run", id: unproven.id }]]))[0]);
  const verifyReplay = await verifyDecisionLinks(engine, owner, headers, credentials, {
    orgId, projectId, actor, proposalId, decisionId, linkId, target: reviewed.id, evidence
  });
  const requests: Array<ReturnType<typeof issue>> = [];
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM spec_change_proposals WHERE id = ${proposalId}::uuid FOR UPDATE`;
    requests.push(issue(), issue());
    const deadline = Date.now() + 5000;
    while (true) {
      const [row] = await owner.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting
        FROM pg_stat_activity WHERE usename='decision_runtime' AND wait_event_type='Lock'
        AND query ILIKE '%FROM spec_change_proposals%FOR UPDATE%'`;
      if (row.waiting === 2) break;
      if (Date.now() > deadline) assert.fail("Both signed receipt requests must contend on the proposal");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }, { timeout: 10000 });
  const [one, two] = await Promise.all(requests);
  const receipts = await owner.decisionReceipt.findMany({ where: { ...scope, proposalId } });
  const audits = await owner.auditEvent.count({ where: { ...scope, eventType: "decision_receipt_issued" } });
  const same = receipts.length === 1 && [one, two].every(hit => hit.id === receipts[0].id && hit.hash === receipts[0].contentHash);
  console.log(JSON.stringify({ stage: "signed_receipts", codes: [one.status, two.status], receipts: receipts.length, audits, same }));
  assert(one.status === 201 && two.status === 201 && same && audits === 1);
  await verifyReplay(receipts[0].contentHash);
  assert(!JSON.stringify(receipts[0].receiptJson).includes(unproven.id));
  assert(readLineage(receipts[0].receiptJson)?.some(pin => pin.kind === "agent_run" && pin.id === reviewed.id));
  await owner.agentRun.update({ where: { id: unproven.id }, data: { archivedAt: new Date() } });
  assert.equal((await read()).receipt?.id, receipts[0].id);
  console.log("PASS independent signed receipt excludes unverified sibling and replays after its withdrawal");
  try {
    await owner.auditEvent.update({ where: { id: event.id }, data: { eventType: "synthetic_unverified" } });
    const historical = await read();
    assert(!historical.receipt && historical.restrictedReceipt?.contentHash === receipts[0].contentHash);
    assert.equal((await issue()).status, 409);
  } finally {
    await owner.auditEvent.update({ where: { id: event.id }, data: { eventType: event.eventType } });
  }
  assert.equal((await read()).receipt?.id, receipts[0].id);
  const proof = await owner.fdeDecisionEngineeringLink.findUniqueOrThrow({ where: { id: linkId } });
  const metadata = proof.metadataJson as Prisma.InputJsonObject;
  assert(typeof metadata.__delivery === "string" && metadata.__delivery !== injectedDigest);
  assert(readLineage(metadata)?.some(pin => pin.kind === "decision_record" && pin.id === decisionId && pin.hash));
  for (const mutation of [{ confidence: "unverified" }, { relationshipType: "manual_linked" },
    { targetRef: randomUUID() }, { targetType: "manual" }, { archivedAt: new Date() },
    { metadataJson: { __lineage: metadata.__lineage } }, { metadataJson: { ...metadata, __delivery: injectedDigest } }]) {
    try {
      await owner.fdeDecisionEngineeringLink.update({ where: { id: linkId }, data: { ...mutation, updatedAt: proof.updatedAt } });
      const historical = await read();
      assert(!historical.receipt && historical.restrictedReceipt?.contentHash === receipts[0].contentHash);
      assert(!historical.receiptEligible);
      assert.equal((await issue()).status, 409);
    } finally {
      const { confidence, relationshipType, targetType, targetRef, archivedAt, updatedAt } = proof;
      await owner.fdeDecisionEngineeringLink.update({ where: { id: linkId },
        data: { confidence, relationshipType, targetType, targetRef, archivedAt, updatedAt, metadataJson: metadata } });
    }
    assert.equal((await read()).receipt?.id, receipts[0].id);
  }
  // Exercise the live provider row separately from the immutable relation.
  // Even an innocuous-looking payload change with a reused clock breaks its pin.
  for (const mutation of [{ payloadJson: { environment: "staging" } },
    { payloadJson: { environment: "production", state: "success", changed: true } },
    { evidenceStatus: "archived" as const }]) {
    try {
      await owner.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
        data: { ...mutation, updatedAt: deployment.updatedAt } });
      const restricted = await read();
      assert(!restricted.receipt && restricted.restrictedReceipt?.contentHash === receipts[0].contentHash);
      assert(!restricted.receiptEligible);
      assert.equal((await issue()).status,409);
    } finally {
      await owner.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
        data: { payloadJson: deployment.payloadJson as Prisma.InputJsonObject, evidenceStatus: "active", updatedAt: deployment.updatedAt } });
    }
    assert.equal((await read()).receipt?.id, receipts[0].id);
  }
  console.log(JSON.stringify({ stage: "delivery_link_history", deniedLinkMutations: 7, deniedProviderMutations: 3, restored: true }));
  return receipts[0];
}

// Model only the native path chooser and loopback transport. All three
// authorizations pass actual signed credentials through Fastify and PostgreSQL.
async function verifyNativeSaves(engine: Engine, owner: PrismaClient, root: string, bearer: string,
  projectId: string, actor: string, documentId: string, source: Buffer, pack: { id: string; bodyMarkdown: string }) {
  const folder = await mkdtemp(join(root, "native-save-"));
  const host = { credentials: () => ({ port: 43119, token: engine.localToken, bearer }) } as HostClient;
  const previous = globalThis.fetch;
  const file = join(folder, "source.txt");
  const output = join(folder, "preflight.md");
  const request = { projectId, packId: pack.id, bodySha256: createHash("sha256").update(pack.bodyMarkdown).digest("hex") };
  const base = "/v1/projects/" + projectId;
  const original = await owner.document.findUniqueOrThrow({ where: { id: documentId } });
  assert(original.currentVersionId);
  const versionId = original.currentVersionId;
  const documentRequest = { projectId, documentId, versionId };
  const originalPath = base + "/documents/" + documentId + "/file?versionId=";
  const allowed = [originalPath + versionId, base + "/agent-context-packs/" + pack.id + "?purpose=export"];
  const headers = { authorization: "Bearer " + bearer, "x-orchestra-local-token": engine.localToken };
  for (const suffix of ["", "&verify=1"]) {
    const stale = await engine.app.inject({ url: originalPath + randomUUID() + suffix, headers });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, "source_access_changed");
    assert(!stale.body.includes(versionId) && !stale.body.includes(original.title));
    for (const name of ["content-disposition", "x-orchestra-document-version", "x-orchestra-document-sha256", "x-orchestra-document-grant"]) {
      assert.equal(stale.headers[name], undefined);
    }
  }
  const verified = await engine.app.inject({ url: originalPath + versionId + "&verify=1", headers });
  assert.equal(verified.statusCode, 200);
  assert.deepEqual(verified.json().data, { versionId, checksumSha256: createHash("sha256").update(source).digest("hex") });
  assert.equal(verified.headers["x-orchestra-document-grant"], undefined);
  let beforeRequest: (() => Promise<void>) | undefined;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const route = url.pathname + url.search;
    assert.equal(url.origin, "http://127.0.0.1:43119");
    assert.ok(init?.method === "GET" && init.headers instanceof Headers && allowed.includes(route));
    await beforeRequest?.();
    const response = await engine.app.inject({ method: "GET", url: route, headers: Object.fromEntries(init.headers) });
    const headers = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    return new Response(new Uint8Array(response.rawPayload), { status: response.statusCode, headers });
  };
  try {
    await downloadDocument(documentRequest, host, async () => file);
    assert((await readFile(file)).equals(source));
    await downloadPreflight(request, host, async () => output);
    const saved = await readFile(output, "utf8");
    assert.equal(saved, "# Orchestra Agent Preflight\n\nProject ID: " + projectId + "\nContext pack ID: " +
      pack.id + "\n\n" + pack.bodyMarkdown);
    let selected = false;
    try {
      await assert.rejects(downloadDocument(documentRequest, host, async () => {
        await owner.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
        selected = true;
        return file;
      }), /unavailable/);
      assert(selected);
    } finally {
      await owner.document.update({ where: { id: documentId },
        data: { archivedAt: original.archivedAt, updatedAt: original.updatedAt } });
    }
    const grant = await owner.projectMember.findFirstOrThrow({ where: { projectId, userId: actor } });
    let withdrawn = false;
    beforeRequest = async () => {
      if (!(await readdir(folder)).some(name => name.startsWith(".orchestra-download-"))) return;
      await owner.projectMember.update({ where: { id: grant.id }, data: { isActive: false } });
      withdrawn = true;
    };
    try {
      await assert.rejects(downloadPreflight(request, host, async () => output), /unavailable/);
      assert(withdrawn);
    } finally {
      await owner.projectMember.update({ where: { id: grant.id }, data: { isActive: grant.isActive, updatedAt: grant.updatedAt } });
    }
    assert((await readFile(file)).equals(source));
    assert.equal(await readFile(output, "utf8"), saved);
    assert.deepEqual((await readdir(folder)).sort(), ["preflight.md", "source.txt"]);
    console.log("PASS signed native saves, withdrawal during selection and grant loss after staging, no partial files");
  } finally {
    globalThis.fetch = previous;
    await rm(folder, { recursive: true, force: true });
  }
}

async function drain(engine: Engine) {
  for (let n = 0; n < 30; n++) if (!await engine.worker.runOnce()) return;
  throw new Error("Fixture work did not drain");
}

async function outcome(fn: () => Promise<boolean>): Promise<string> {
  try {
    return await fn() ? "ok" : "incorrect_result";
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (typeof code !== "string" || !/^[a-z_]{1,80}$/.test(code)) throw error;
    return code;
  }
}

// Test both the exact stored pin and the same reference with no digest.
// Never print IDs, content, credentials or full errors.
async function inspectPins(db: PrismaClient, projectId: string, actor: string, pins: LineageRef[]) {
  const grants = await authorizeLineage(db, projectId, actor, [
    ...pins.map(pin => [pin]), ...pins.map(({ kind, id }) => [{ kind, id }])
  ]);
  const denied: Record<string, number> = {};
  const deniedWithoutHash: Record<string, number> = {};
  for (const [index, { kind }] of pins.entries()) {
    if (!grants[index]) denied[kind] = (denied[kind] ?? 0) + 1;
    if (!grants[pins.length + index]) deniedWithoutHash[kind] = (deniedWithoutHash[kind] ?? 0) + 1;
  }
  return { pins: pins.length, denied, deniedWithoutHash };
}

async function exercise(owner: PrismaClient, options: Options, sql: (input: string) => string) {
  const url = new URL(options.databaseUrl);
  const root = url.searchParams.get("host");
  assert(url.protocol === "postgresql:" && url.hostname === "localhost" && !url.port &&
    url.username === "decision_runtime" && url.pathname === "/postgres" && url.searchParams.getAll("host").length === 1);
  assert(root && /^\/(?:private\/)?tmp\/orch-dec-[a-zA-Z0-9]+$/.test(root));
  assert.equal(options.installationRoot, join(root, "app"));
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(sql("SHOW server_version_num").trim(), "170012");
  assert.equal(sql("SELECT current_user").trim(), "builder");
  assert.equal(sql("SELECT count(*) FROM desktop_jobs").trim(), "0");
  const [admin] = await owner.$queryRaw<{ role: string; socket: boolean; directory: string }[]>
    `SELECT current_user AS role, inet_server_addr() IS NULL AS socket, current_setting('data_directory') AS directory`;
  assert.deepEqual(admin, { role: "builder", socket: true, directory: join(root, "pg") });
  let engine = await createLocalEngine(options);
  try {
    const [role] = await engine.context.prisma.$queryRaw<{ role: string; socket: boolean }[]>
      `SELECT current_user AS role, inet_server_addr() IS NULL AS socket`;
    assert.deepEqual(role, { role: "decision_runtime", socket: true });
    const prefix = "desktop-engine-" + randomUUID();
    const org = await owner.organization.create({ data: { name: prefix, slug: prefix } });
    const password = randomUUID() + randomUUID();
    const email = prefix + "@example.invalid";
    const user = await owner.user.create({ data: { orgId: org.id, email, normalizedEmail: email,
      passwordHash: await hashPassword(password, 4), displayName: "Synthetic local owner",
      globalRole: "owner", workspaceRoleDefault: "manager" } });
    const { services } = engine.context;
    const project = await services.projectService.createProject({
      orgId: org.id, actorUserId: user.id, name: "Local source evidence"
    });
    const projectId = project.id, actor = user.id;
    const source = Buffer.from("# Offline acceptance\n\nThe launch approval workflow requires exactly three reviewers. The retention period is ninety days.");
    const login = await services.authService.login({ email, password, sessionMode: "bearer" });
    const headers = { "x-orchestra-local-token": engine.localToken, authorization: `Bearer ${login.accessToken}` };
    await verifyInboxWrites(engine, owner, org.id, actor, headers, { email, password });
    await verifyInboxGuard(engine, owner, org.id, actor, headers, { email, password });
    const response = await engine.app.inject({ method: "POST", url: `/v1/projects/${projectId}/documents/upload`,
      headers, payload: { title: "Offline acceptance", kind: "prd", visibility: "internal", pastedText: source.toString() } });
    assert.equal(response.statusCode, 200);
    const uploaded = response.json().data as { documentVersionId: string; documentId: string };
    await drain(engine);
    const version = await owner.documentVersion.findUniqueOrThrow({ where: { id: uploaded.documentVersionId } });
    assert.equal(version.status, "partial");
    assert((await engine.context.storage.getObject(version.fileKey)).equals(source));
    const fileUrl = `/v1/projects/${projectId}/documents/${uploaded.documentId}/file`;
    assert.equal((await engine.app.inject({ url: fileUrl, headers: { "x-orchestra-local-token": engine.localToken } })).statusCode, 401);
    assert((await engine.app.inject({ url: fileUrl, headers })).rawPayload.equals(source));
    const search = async () => JSON.stringify(await engine.context.services.documentService.searchDocument(
      projectId, uploaded.documentId, actor, { q: "three reviewers" })).includes("three reviewers");
    assert(await search());
    const answer = await services.socratesService.askV1ProjectMemory({ projectId, actorUserId: actor,
      question: "In Offline acceptance, how many reviewers are required for launch approval?", selectedSources: ["documents"] });
    assert(JSON.stringify(answer).includes("three reviewers") && answer.citations.length > 0);
    assert(answer.modelMetadata.provider !== "openai" && answer.costEstimate.modelCalls === 0);
    const section = await owner.documentSection.findFirstOrThrow({ where: { documentVersionId: version.id } });
    const currentGraph = () => owner.artifactVersion.findFirstOrThrow({
      where: { projectId, artifactType: "brain_graph", status: "accepted" }, orderBy: { versionNumber: "desc" }
    });
    const initial = await currentGraph();
    const node = await owner.brainNode.findFirstOrThrow({ where: { artifactVersionId: initial.id } });
    const proposal = await services.changeProposalService.create(projectId, actor, {
      title: "Clarify launch approval", summary: "Require three reviewers", proposalType: "decision_change",
      newUnderstanding: { text: "Launch approval requires exactly three reviewers." },
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id], communicationMessageIds: [],
      externalEvidenceRefs: ["synthetic-source:" + version.id]
    });
    await assert.rejects(services.changeProposalService.accept(projectId, proposal.id, randomUUID()));
    const readProposal = () => owner.specChangeProposal.findUniqueOrThrow({
      where: { id: proposal.id }, include: { links: true, decisionRecord: true }
    });
    const assignedDraft = await readProposal();
    const assignmentView = await engine.app.inject({ method: "GET", headers,
      url: "/v1/projects/" + projectId + "/truth-inbox/proposal%3A" + proposal.id });
    assert.equal(assignmentView.statusCode, 200);
    const { stateDigest } = assignmentView.json().data;
    assert.equal(typeof stateDigest, "string");
    const assigned = await engine.app.inject({ method: "POST", headers,
      url: "/v1/projects/" + projectId + "/truth-inbox/proposal%3A" + proposal.id + "/actions/assign_owner",
      payload: { assignedUserId: actor, reviewedDigest: proposalReviewDigest(assignedDraft), stateDigest } });
    assert.equal(assigned.statusCode, 200);
    const deliveryOwner = async () => (await services.deliveryIntelligenceService.getTrace(
      projectId, "proposal:" + proposal.id, { userId: actor, orgId: org.id }
    )).steps.find(step => step.key === "owner_assigned");
    assert.equal((await deliveryOwner())?.status, "complete");
    try {
      await owner.specChangeProposal.update({ where: { id: assignedDraft.id },
        data: { title: "Changed assignment subject", updatedAt: assignedDraft.updatedAt } });
      const stale = await deliveryOwner();
      assert(stale?.status === "pending" && stale.owner === null && stale.evidence.length === 0);
    } finally {
      await owner.specChangeProposal.update({ where: { id: assignedDraft.id },
        data: { title: assignedDraft.title, updatedAt: assignedDraft.updatedAt } });
    }
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await services.changeProposalService.accept(projectId, proposal.id, actor)).status, "accepted");
    await drain(engine);
    assert.equal(await owner.liveDocSectionRevision.count({ where: { proposalId: proposal.id } }), 1);
    const approved = await readProposal();
    assert(approved.acceptedBrainVersionId);
    await verifyBrainReadGuard(engine, owner, projectId, actor, { email, password }, approved.id);
    await verifyClientShareGuard(engine, owner, projectId, actor, { email, password });
    const migrated = await owner.truthInboxItemState.findUniqueOrThrow({ where: {
      projectId_sourceType_sourceId: { projectId, sourceType: "proposal", sourceId: proposal.id }
    } });
    assert.equal(migrated.sourceFingerprint, proposalReviewDigest(approved));
    assert.equal(migrated.assignedUserId, actor);
    assert.equal((await deliveryOwner())?.status, "complete");
    console.log("PASS signed Delivery owner, same-clock replacement denial and exact approval migration");
    const deliveryBrain = async () => (await engine.context.services.deliveryIntelligenceService.getTrace(
      projectId, "proposal:" + approved.id, { userId: actor, orgId: org.id }
    )).steps.find(step => step.key === "product_brain_updated");
    const genuineBrain = await deliveryBrain();
    assert.equal(genuineBrain?.status, "complete");
    const unrelated = await currentGraph();
    assert((await authorizeLineage(engine.context.prisma, projectId, actor, [[{ kind: "artifact", id: unrelated.id }]]))[0]);
    let unrelatedBrainBlocked = false;
    try {
      await owner.specChangeProposal.update({ where: { id: approved.id },
        data: { acceptedBrainVersionId: unrelated.id, updatedAt: approved.updatedAt } });
      const step = await deliveryBrain();
      unrelatedBrainBlocked = step?.status === "blocked" && !step.evidence.length;
    } finally {
      await owner.specChangeProposal.update({ where: { id: approved.id },
        data: { acceptedBrainVersionId: approved.acceptedBrainVersionId, updatedAt: approved.updatedAt } });
    }
    assert.equal((await deliveryBrain())?.status, "complete");
    console.log(JSON.stringify({ stage: "delivery_brain", unrelatedBrainBlocked }));
    const history = () => engine.context.services.liveDocService.getSectionHistory(projectId, "doc:" + section.id, actor);
    const historyStatus = async () => {
      let withheld = false;
      const status = await outcome(async () => {
        const result = await history();
        const record = result.revisions.find(r => r.proposal?.proposalId === proposal.id);
        if (!record) {
          withheld = true;
          // A filtered approval also loses its overlay. The original source
          // contains the same number of reviewers but has different wording.
          return result.section.currentContent === section.normalizedText;
        }
        return record.eventType === "proposal_accepted" && record.nextContent === result.section.currentContent &&
          result.section.currentContent.includes("three reviewers");
      });
      return withheld && status === "ok" ? "withheld" : status;
    };
    assert.equal(await historyStatus(), "ok");
    const pack = await services.agentContextPackService.createPack(projectId, actor, {
      taskPrompt: "Review launch approval requirements", taskType: "implementation", sourceMode: "task_prompt",
      budgetPreset: "detailed", visibility: "internal"
    });
    assert(pack.sources.some(s => s.sourceRefType === "document_section" && s.sourceRefId === section.id));
    assert(pack.sources.some(s => s.sourceRefType === "change_proposal" && s.evidenceStatus === "accepted_change"));
    assert(approved.decisionRecordId);
    await verifyNativeSaves(engine, owner, options.installationRoot, login.accessToken, projectId, actor,
      uploaded.documentId, source, pack);
    const receipt = await issueConcurrently(engine, owner, headers, org.id, projectId, actor, approved.id, approved.decisionRecordId,
      pack.id, { email, password });
    const readTrace = () => engine.context.services.deliveryIntelligenceService.getTrace(
      projectId, "proposal:" + approved.id, { userId: actor, orgId: org.id });
    assert.equal((await readTrace()).receipt?.content.acceptedWording, "Launch approval requires exactly three reviewers.");
    const originalPack = await owner.agentContextPack.findUniqueOrThrow({ where: { id: pack.id } });
    const packPins = readLineage(originalPack.sectionsJson);
    const proposalPins = proposalLineage(projectId, approved);
    assert(packPins?.length && proposalPins?.length);
    const allPins = [...proposalPins, ...packPins];
    const pinnedIds = new Set(allPins.filter(p => p.kind === "artifact").map(p => p.id));
    assert(pinnedIds.has(initial.id));
    const graphPin = proposalPins.find(pin => pin.kind === "artifact" && pin.id === initial.id);
    assert(graphPin?.hash && graphPin.hash === lineageDigest(initial.payloadJson));
    const token = await services.mcpService.createToken({ userId: actor, orgId: org.id }, {
      mode: "team_internal", label: "Disposable history verification", projectIds: [projectId],
      allowedTools: ["orchestra.get_context_pack", "orchestra.search_project_context"], allowControlledWrites: false
    });
    const tool = async (name: string, args: Record<string, string>) => {
      const response = await engine.context.services.mcpService.handleJsonRpc("Bearer " + token.token, {
        id: 1, method: "tools/call", params: { name, arguments: { projectId, ...args } }
      });
      const result = response?.result as { structuredContent?: { data?: {
        id?: string; results?: { contextPackEvidence?: { packId: string }[] }
      } } } | undefined;
      assert(result?.structuredContent?.data);
      return result.structuredContent.data;
    };
    const exportPack = () => engine.context.services.agentContextPackService.generateExport(projectId, pack.id, actor, {
      format: "markdown", budgetPreset: "normal", redactionMode: "internal",
      includeCitations: true, includeOpenTargets: true, includeLimitations: true
    });
    const listed = async () => {
      const result = await engine.context.services.agentContextPackService.listPacks(projectId, actor, { page: 1, pageSize: 10 });
      return result.items.some(row => row.id === pack.id);
    };
    const read = async () => {
      const { agentContextPackService: packs, changeProposalService: changes } = engine.context.services;
      return {
        proposal: await outcome(async () => (await changes.get(projectId, proposal.id, actor)).status === "accepted"),
        pack: await outcome(async () => (await packs.getPack(projectId, pack.id, actor)).id === pack.id),
        history: await historyStatus()
      };
    };
    const observe = async (stage: string) => {
      const db = engine.context.prisma;
      const now = await currentGraph();
      const current = await authorizeLineage(db, projectId, actor, [[{ kind: "artifact", id: now.id }]]);
      const artifacts = await owner.artifactVersion.findMany({
        where: { projectId, id: { in: [...pinnedIds] } }, orderBy: [{ artifactType: "asc" }, { versionNumber: "asc" }]
      });
      const rows = [];
      for (const row of artifacts) {
        const parents = readLineage(row.payloadJson);
        const [permitted] = await authorizeLineage(db, projectId, actor, [[{ kind: "artifact", id: row.id }]]);
        rows.push({
          kind: row.artifactType, status: row.status, published: !!row.acceptedAt, permitted,
          matchesPin: allPins.filter(p => p.kind === "artifact" && p.id === row.id).every(p => p.hash === lineageDigest(row.payloadJson)),
          deniedParents: parents ? (await inspectPins(db, projectId, actor, parents)).denied : null
        });
      }
      const result = await read();
      const packs = engine.context.services.agentContextPackService;
      const graphChanged = now.id !== initial.id;
      // Mixed batches must not let a valid historical approval confer
      // authority on the same superseded artifact as a current source.
      const group = proposalLineage(projectId, await readProposal());
      const bare = [{ kind: "artifact", id: initial.id }];
      const direct = await authorizeLineage(db, projectId, actor, [group, bare, [graphPin]]);
      const reversed = await authorizeLineage(db, projectId, actor, [[graphPin], bare, group]);
      assert.deepEqual(direct, reversed.reverse());
      const detail = await outcome(async () => {
        const view = await packs.getPack(projectId, pack.id, actor, "inspect");
        const stale = "requiresRefresh" in view && view.requiresRefresh === true;
        const notice = view.bodyMarkdown.startsWith("Historical snapshot.");
        return view.id === pack.id && stale === graphChanged && notice === graphChanged &&
          view.bodyMarkdown.endsWith(originalPack.bodyMarkdown);
      });
      const currentMode = await outcome(async () => (await packs.getPack(projectId, pack.id, actor, "current")).id === pack.id);
      const review = await outcome(async () => (await packs.getReviewablePack(projectId, pack.id, actor)).id === pack.id);
      const mcpDetail = await outcome(async () => (await tool("orchestra.get_context_pack", { packId: pack.id })).id === pack.id);
      const evidence = (await tool("orchestra.search_project_context", { query: "launch approval" })).results?.contextPackEvidence;
      assert(Array.isArray(evidence));
      const operational = { direct, detail, listed: await listed(), currentMode, review, mcpDetail,
        inMcpSearch: evidence.some(s => s.packId === pack.id) };
      console.log(JSON.stringify({ stage, operational }));
      const proposalReport = await inspectPins(db, projectId, actor, proposalPins);
      const packReport = await inspectPins(db, projectId, actor, packPins);
      console.log(JSON.stringify({ stage, graphChanged: now.id !== initial.id, currentGraph: current[0],
        reads: result, proposal: proposalReport, pack: packReport, artifacts: rows }));
      return { result, graph: now.id, current: current[0], proposalReport, packReport, operational };
    };
    const before = await observe("accepted");
    const pending = await services.changeProposalService.create(projectId, actor, {
      title: "Pending alternative", summary: "Pending review", proposalType: "clarification",
      newUnderstanding: { text: "An unapproved alternative." },
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id], communicationMessageIds: [],
      externalEvidenceRefs: ["synthetic-source:" + version.id]
    });
    assert(pending.status !== "accepted");
    const second = await services.changeProposalService.create(projectId, actor, {
      title: "Approval B", summary: "A second approval does not replace the launch text.", proposalType: "clarification",
      newUnderstanding: { summary: "Keep the original requirement." },
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id], communicationMessageIds: [],
      externalEvidenceRefs: ["synthetic-source:" + version.id]
    });
    await services.changeProposalService.accept(projectId, second.id, actor);
    await drain(engine);
    const currentProduct = () => owner.artifactVersion.findFirstOrThrow({
      where: { projectId, artifactType: "product_brain", status: "accepted" }, orderBy: { versionNumber: "desc" }
    });
    const combined = await currentProduct();
    const original = await owner.artifactVersion.findUniqueOrThrow({ where: { id: approved.acceptedBrainVersionId } });
    assert.equal(original.status, "superseded");
    assert.notEqual(combined.id, original.id);
    const projected = await deliveryBrain();
    console.log(JSON.stringify({ stage: "delivery_carried_forward", status: projected?.status }));
    assert.equal(projected?.status, "complete");
    assert.equal((await readTrace()).receipt?.contentHash, receipt.contentHash);
    assert.equal(projected?.evidence[0]?.id, "brain:" + combined.id);
    const priorPin = { kind: "artifact", id: original.id, hash: lineageDigest(original.payloadJson) };
    assert.deepEqual(await authorizeLineage(engine.context.prisma, projectId, actor, [[priorPin]]), [false]);
    await assert.rejects(sealLineage(engine.context.prisma, projectId, actor, [priorPin]), { code: "source_access_changed" });
    for (const version of [original, combined]) {
      const saved = version.payloadJson as Prisma.InputJsonObject;
      const altered = structuredClone(saved) as { recentAcceptedChanges: Array<{ proposalId: string; summary: string }> };
      assert(altered.recentAcceptedChanges.some(row => row.proposalId === second.id) === (version === combined));
      altered.recentAcceptedChanges.find(row => row.proposalId === approved.id)!.summary = "Incorrect wording";
      try {
        await owner.artifactVersion.update({ where: { id: version.id }, data: { payloadJson: altered } });
        assert.equal((await deliveryBrain())?.status, "blocked");
        assert.equal((await readTrace()).restrictedReceipt?.contentHash, receipt.contentHash);
      } finally {
        await owner.artifactVersion.update({ where: { id: version.id }, data: { payloadJson: saved } });
      }
    }
    assert.equal((await deliveryBrain())?.status, "complete");
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText("Historical quota is 900 units.");
    pdf.addPage();
    pdf.addPage().drawText("Firwood quota is 135 units.");
    const pageDoc = await services.documentService.uploadFile({ projectId, actorUserId: actor, kind: "reference",
      title: "Firwood standards", visibility: "internal", fileName: "firwood.pdf",
      contentType: "application/pdf", buffer: Buffer.from(await pdf.save()) });
    await drain(engine);
    const pageAnswer = await services.socratesService.askV1ProjectMemory({
      projectId, actorUserId: actor, question: "What is the Firwood quota?", selectedSources: ["documents"]
    });
    const quote = pageAnswer.citations.find(c => c.excerpt?.includes("135 units"));
    assert(quote?.openTargetId);
    const target = pageAnswer.open_targets.find(t => t.id === quote.openTargetId)?.targetRef;
    assert(target && "documentId" in target && "documentVersionId" in target && "pageNumber" in target);
    assert(target.documentId === pageDoc.documentId && target.documentVersionId === pageDoc.documentVersionId && target.pageNumber === 3);
    const after = await observe("unrelated_pdf");
    const packPath = "/v1/projects/" + projectId + "/agent-context-packs/" + pack.id;
    const inspection = await engine.app.inject({ url: packPath, headers });
    assert.equal(inspection.statusCode, 200);
    assert.equal(inspection.json().data.requiresRefresh, true);
    const historicalSave = await engine.app.inject({ url: packPath + "?purpose=export", headers });
    assert.equal(historicalSave.statusCode, 409);
    assert(!historicalSave.body.includes("bodyMarkdown"));
    console.log("PASS an inspectable historical pack was denied at the signed export route");
    const roundTrip = await sealLineage(engine.context.prisma, projectId, actor, [{ kind: "change_proposal", id: proposal.id }]);
    const roundTripReads = await authorizeLineage(engine.context.prisma, projectId, actor, [
      roundTrip.refs, [...roundTrip.refs, graphPin], [graphPin]
    ]);
    const latestBrain = await services.brainService.getCurrentBrain(projectId, actor);
    console.log(JSON.stringify({ stage: "reseal", roundTripReads, brain: !!latestBrain.currentBrain }));
    const nextPack = await services.agentContextPackService.createPack(projectId, actor, {
      taskPrompt: "Review launch approval requirements", taskType: "implementation", sourceMode: "task_prompt",
      budgetPreset: "detailed", visibility: "internal"
    });
    assert(nextPack.sources.some(s => s.sourceRefType === "change_proposal" && s.evidenceStatus === "accepted_change"));
    const refreshed = () => engine.context.services.agentContextPackService.getPack(projectId, nextPack.id, actor, "current");
    console.log(JSON.stringify({ stage: "fresh_pack", result: await outcome(async () => (await refreshed()).id === nextPack.id) }));
    assert.deepEqual(roundTripReads, [true, false, false]);
    assert(latestBrain.currentBrain);
    await assert.rejects(sealLineage(engine.context.prisma, projectId, actor, proposalPins), { code: "source_access_changed" });
    const currentLiveDoc = await owner.artifactVersion.findFirstOrThrow({
      where: { projectId, status: "accepted", artifactType: "live_doc" }, orderBy: { versionNumber: "desc" }
    });
    assert(!pinnedIds.has(currentLiveDoc.id));
    assert.deepEqual(await authorizeLineage(engine.context.prisma, projectId, actor, [
      [{ kind: "artifact", id: currentLiveDoc.id }]
    ]), [true]);
    assert.equal(await owner.desktopJob.count({ where: { status: "failed" } }), 0);
    assert.equal((await refreshed()).id, nextPack.id);
    await engine.close();
    engine = await createLocalEngine(options);
    assert((await engine.context.storage.getObject(version.fileKey)).equals(source) && await search());
    const reopened = await observe("restarted");
    assert.equal((await deliveryBrain())?.evidence[0]?.id, "brain:" + (await currentProduct()).id);
    assert.equal((await readProposal()).acceptedBrainVersionId, original.id);
    assert.equal((await readTrace()).receipt?.contentHash, receipt.contentHash);
    assert.deepEqual(await owner.decisionReceipt.findUniqueOrThrow({ where: { id: receipt.id } }), receipt);
    assert.equal((await refreshed()).id, nextPack.id);
    assert((await owner.socratesMessage.findUniqueOrThrow({ where: { id: answer.messageId } })).content.includes("three reviewers"));
    const freshLogin = await engine.context.services.authService.login({ email, password, sessionMode: "bearer" });
    assert((await engine.app.inject({ url: fileUrl, headers: { "x-orchestra-local-token": engine.localToken,
      authorization: `Bearer ${freshLogin.accessToken}` } })).rawPayload.equals(source));
    const stale = "agent_context_source_refresh_required";
    const staleExport = await outcome(async () => !!await exportPack());
    const changes = engine.context.services.changeProposalService;
    const pendingRead = await outcome(async () => (await changes.get(projectId, pending.id, actor)).id === pending.id);
    const pendingAcceptance = await outcome(async () => (await changes.accept(projectId, pending.id, actor)).status === "accepted");
    const untouched = await owner.specChangeProposal.findUniqueOrThrow({ where: { id: pending.id } });
    console.log(JSON.stringify({ stage: "stale_use", staleExport, pendingRead, pendingAcceptance, status: untouched.status }));
    assert.equal(untouched.status, pending.status);
    assert(!untouched.acceptedAt && !untouched.acceptedBy);
    const originalPayload = initial.payloadJson as Prisma.InputJsonObject;
    await owner.artifactVersion.update({ where: { id: initial.id }, data: {
      payloadJson: { ...originalPayload, changedForRegression: true }
    } });
    try {
      const result = await read();
      const visible = await listed();
      console.log(JSON.stringify({ stage: "same_id_changed_payload", reads: result, listed: visible }));
      assert.equal(result.proposal, "source_access_changed");
      assert.equal(result.pack, stale);
      assert.equal(result.history, "withheld");
      assert.equal(await outcome(async () => (await refreshed()).id === nextPack.id), stale);
      assert.deepEqual(await authorizeLineage(engine.context.prisma, projectId, actor, [roundTrip.refs]), [false]);
      assert(!visible);
    } finally {
      await owner.artifactVersion.update({ where: { id: initial.id }, data: { payloadJson: originalPayload } });
    }
    const restored = await read();
    console.log(JSON.stringify({ stage: "original_payload_restored", reads: restored }));
    const memberKey = { projectId_userId: { projectId, userId: actor } };
    await owner.projectMember.update({ where: memberKey, data: { isActive: false } });
    try {
      const result = await read();
      const exported = await outcome(async () => !!await exportPack());
      console.log(JSON.stringify({ stage: "member_removed", reads: result, exported }));
      assert.equal(result.proposal, "project_access_denied");
      assert.equal(result.pack, "project_access_denied");
      assert.equal(exported, "project_access_denied");
      assert.equal(result.history, "project_access_denied");
    } finally {
      await owner.projectMember.update({ where: memberKey, data: { isActive: true } });
    }
    await owner.document.update({ where: { id: uploaded.documentId }, data: { archivedAt: new Date() } });
    try {
      const result = await read();
      const exported = await outcome(async () => !!await exportPack());
      console.log(JSON.stringify({ stage: "source_archived", reads: result, exported }));
      assert.notEqual((await deliveryBrain())?.status, "complete");
      assert.equal((await readTrace()).restrictedReceipt?.contentHash, receipt.contentHash);
      assert.equal(result.proposal, "source_access_changed");
      assert.equal(result.history, "live_doc_section_not_found");
      assert.equal(result.pack, "agent_context_source_refresh_required");
      assert.equal(exported, "agent_context_source_refresh_required");
    } finally {
      await owner.document.update({ where: { id: uploaded.documentId }, data: { archivedAt: null } });
    }
    // Check all positive cases last so a regression cannot hide either negative control.
    assert.notEqual(after.graph, before.graph);
    assert.equal(after.graph, reopened.graph);
    assert((await readProposal()).acceptedBrainVersionId === approved.acceptedBrainVersionId);
    assert(lineageDigest((await readProposal()).lineageJson) === lineageDigest(approved.lineageJson));
    const stored = await owner.agentContextPack.findUniqueOrThrow({ where: { id: pack.id } });
    assert(lineageDigest(stored.sectionsJson) === lineageDigest(originalPack.sectionsJson));
    const expected = { proposal: "ok", pack: "ok", history: "ok" };
    assert.deepEqual(restored, expected);
    assert.equal(staleExport, stale);
    assert.equal(pendingRead, "source_access_changed");
    assert.equal(pendingAcceptance, "source_access_changed");
    for (const snapshot of [before, after, reopened]) {
      const live = snapshot === before;
      assert(snapshot.current);
      assert.deepEqual(snapshot.result, expected);
      const access = live ? "ok" : stale;
      assert.deepEqual(snapshot.operational, { direct: [true, live, live], detail: "ok", listed: true,
        currentMode: access, review: access, mcpDetail: access, inMcpSearch: live });
      for (const report of [snapshot.proposalReport, snapshot.packReport]) {
        if (live) assert.deepEqual(report.denied, {});
        else assert(report.denied.artifact > 0 && report.deniedWithoutHash.artifact > 0);
      }
    }
    console.log("Accepted history and stored pack survived unrelated publication and restart. Revocation controls passed.");
    // Test against the reopened runtime after all assertions about the original graph.
    const latestNode = await owner.brainNode.findFirstOrThrow({ where: { artifactVersionId: (await currentGraph()).id } });
    const input = {
      title: "New approval checkpoint", summary: "Proposal description, not replacement wording",
      proposalType: "clarification" as const, affectedDocumentSectionIds: [section.id],
      affectedBrainNodeIds: [latestNode.id], communicationMessageIds: [], externalEvidenceRefs: ["synthetic-history"]
    };
    const observations: Record<string, boolean> = {};
    const proposalCount = () => owner.specChangeProposal.count({ where: { projectId } });
    const originalCount = await proposalCount();
    sql(`CREATE FUNCTION fail_manual_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$;
        CREATE TRIGGER fail_manual_audit BEFORE INSERT ON audit_events FOR EACH ROW
        WHEN (NEW.event_type='change_proposal_created') EXECUTE FUNCTION fail_manual_audit();`);
    try {
      await assert.rejects(changes.create(projectId, actor, input));
      observations.auditRollback = await proposalCount() === originalCount;
    } finally {
      sql("DROP TRIGGER fail_manual_audit ON audit_events; DROP FUNCTION fail_manual_audit();");
    }
    const beforeDemotion = await proposalCount();
    const calls: Promise<string>[] = [];
    // Both the former FK insert and the manager fence wait on this project row.
    try {
      await owner.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;
        calls.push(outcome(async () => !!(await changes.create(projectId, actor, input)).id));
        const deadline = Date.now() + 3000;
        while (true) {
          const [row] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS(
            SELECT 1 FROM pg_stat_activity WHERE usename='decision_runtime' AND wait_event_type='Lock'
              AND (query ILIKE '%INSERT INTO%spec_change_proposals%' OR query ILIKE '%projects%FOR UPDATE%')
          ) AS blocked`;
          if (row.blocked) break;
          if (Date.now() > deadline) assert.fail("Expected a manual review to wait for the project lock");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await tx.projectMember.update({ where: memberKey, data: { projectRole: "dev" } });
      }, { timeout: 10000 });
      observations.demotionDenied = await calls[0] === "manager_access_required" && await proposalCount() === beforeDemotion;
    } finally {
      await owner.projectMember.update({ where: memberKey, data: { projectRole: "manager" } });
    }

    const firstEdit = await owner.liveDocSectionRevision.findFirstOrThrow({ where: { proposalId: approved.id } });
    assert.match((firstEdit.lineageJson as { __revision: string }).__revision, /^v3:[a-f0-9]{64}$/);
    const ref = { kind: "revision", id: firstEdit.id };
    const sealed = await sealLineage(engine.context.prisma, projectId, actor, [ref]);
    for (const field of ["nextContent", "previousContent", "actorUserId", "changeSummary"] as const) {
      try {
        await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id },
          data: { [field]: field === "actorUserId" ? null : "Synthetic unreviewed mutation" } });
        const grants = await authorizeLineage(engine.context.prisma, projectId, actor, [sealed.refs, [ref]]);
        observations[field] = grants.every(granted => !granted) && (await historyStatus()) === "withheld";
      } finally {
        await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: { [field]: firstEdit[field] } });
      }
    }
    assert.equal(await historyStatus(), "ok");
    try {
      const stripped = { __lineage: { v: 1, refs: readLineage(firstEdit.lineageJson)! } };
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: {
        previousContent: "Synthetic false history", changeSummary: "Synthetic false attribution", lineageJson: stripped
      } });
      const grants = await authorizeLineage(engine.context.prisma, projectId, actor, [sealed.refs, [ref]]);
      observations.strippedReceipt = grants.every(granted => !granted) && (await historyStatus()) === "withheld";
      await assert.rejects(sealLineage(engine.context.prisma, projectId, actor, [ref]), { code: "source_access_changed" });
    } finally {
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: {
        previousContent: firstEdit.previousContent, changeSummary: firstEdit.changeSummary,
        lineageJson: firstEdit.lineageJson as Prisma.InputJsonObject
      } });
    }
    assert.equal(await historyStatus(), "ok");
    const createAccepted = async (newUnderstanding: Record<string, unknown>) => {
      const proposal = await changes.create(projectId, actor, { ...input, newUnderstanding });
      await changes.accept(projectId, proposal.id, actor);
      return owner.liveDocSectionRevision.findFirst({ where: { proposalId: proposal.id } });
    };
    const description = await createAccepted({ summary: "Review is complete" });
    observations.noSummaryOverlay = !description && (await history()).section.currentContent === firstEdit.nextContent;
    const reviewMarkers = await engine.context.services.liveDocService.listChangeMarkers(projectId, actor);
    observations.summaryMarker = reviewMarkers.some(r => r.markerType === "proposal_marker" &&
      r.title === input.title && r.status === "accepted" && r.acceptedBy?.userId === actor && r.acceptedAt);
    const next = "Launch approval requires four reviewers.";
    const followUp = await createAccepted({ text: next });
    observations.exactPrior = !!followUp && followUp.previousContent === firstEdit.nextContent &&
      followUp.nextContent === next && (await history()).section.currentContent === next;
    observations.priorBound = !!readLineage(followUp?.lineageJson)?.some(p => p.kind === "revision" && p.id === ref.id && p.hash);
    // Two reviews of different proposals can otherwise use the same stale
    // base. Wait until both transactions reach the actual section boundary.
    const replacements = ["Five reviewers are required.", "Six reviewers are required."];
    const editors = await Promise.all(replacements.map(text => changes.create(projectId, actor,
      { ...input, newUnderstanding: { text } })));
    const approvals: Promise<string>[] = [];
    await owner.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM document_sections WHERE id = ${section.id}::uuid FOR NO KEY UPDATE`;
      approvals.push(...editors.map(p => outcome(async () => (await changes.accept(projectId, p.id, actor)).status === "accepted")));
      const deadline = Date.now() + 3000;
      while (true) {
        const [row] = await owner.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting
          FROM pg_stat_activity WHERE usename='decision_runtime' AND wait_event_type='Lock'
          AND query ILIKE '%FROM document_sections%FOR NO KEY UPDATE%'`;
        if (row.waiting === 2) break;
        if (Date.now() > deadline) assert.fail("Both approvals must contend on the reviewed section");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }, { timeout: 10000 });
    const results = await Promise.all(approvals);
    assert.deepEqual([...results].sort(), ["ok", "proposal_section_changed"]);
    const winner = results.indexOf("ok"), loser = 1 - winner;
    assert.equal(await owner.liveDocSectionRevision.count({ where: { proposalId: editors[loser].id } }), 0);
    assert.equal((await history()).section.currentContent, replacements[winner]);
    const renewed = await changes.create(projectId, actor, {
      ...input, oldUnderstanding: { content: replacements[winner] }, newUnderstanding: { text: replacements[loser] }
    });
    await changes.accept(projectId, renewed.id, actor, renewed.reviewDigest);
    const transitions = await owner.liveDocSectionRevision.findMany({
      where: { proposalId: { in: [...editors.map(p => p.id), renewed.id] } }, orderBy: { createdAt: "asc" }
    });
    assert.deepEqual(transitions.map(row => row.proposalId), [editors[winner].id, renewed.id]);
    observations.orderedWriters = transitions.length === 2 && transitions[0].previousContent === next &&
      transitions[1].previousContent === transitions[0].nextContent &&
      transitions[0].createdAt < transitions[1].createdAt &&
      (await history()).section.currentContent === transitions[1].nextContent;
    const finalRef = { kind: "revision", id: transitions[1].id };
    try {
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: { nextContent: "Stale dependency" } });
      observations.ancestorChanged = !(await authorizeLineage(engine.context.prisma, projectId, actor, [[finalRef]]))[0];
    } finally {
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: { nextContent: firstEdit.nextContent } });
    }
    // A stale approval must not become the effective replacement merely
    // because its sort timestamp was moved beyond both newer approvals.
    try {
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id },
        data: { createdAt: new Date(transitions[1].createdAt.getTime() + 60_000) } });
      const altered = await history();
      observations.timestampReorder = altered.section.currentContent === section.normalizedText &&
        !altered.revisions.some(row => row.revisionId === firstEdit.id);
    } finally {
      await owner.liveDocSectionRevision.update({ where: { id: firstEdit.id }, data: { createdAt: firstEdit.createdAt } });
    }
    observations.restoredChain = (await authorizeLineage(engine.context.prisma, projectId, actor, [[finalRef]]))[0] &&
      (await history()).section.currentContent === transitions[1].nextContent;
    // A damaged current approval is not a supersession. Never jump back
    // to the preceding approval and silently use it as the base of a write.
    observations.unrelatedBrainBlocked = unrelatedBrainBlocked;
    const latest = await owner.specChangeProposal.findUniqueOrThrow({ where: { id: transitions[1].proposalId! } });
    const restore = () => owner.specChangeProposal.update({ where: { id: latest.id }, data: {
      status: latest.status, acceptedAt: latest.acceptedAt, acceptedBy: latest.acceptedBy, updatedAt: latest.updatedAt
    } });
    try {
      await owner.specChangeProposal.update({ where: { id: latest.id }, data: { status: "superseded" } });
      observations.intentionalSupersession = (await history()).section.currentContent === transitions[0].nextContent;
    } finally {
      await restore();
    }
    const finalText = "Require seven reviewers. " + "The documented exception remains binding. ".repeat(9) + "Except for retained data.";
    const finalProposal = await changes.create(projectId, actor, {
      ...input, proposalType: "decision_change", newUnderstanding: { text: finalText }
    });
    for (const field of ["acceptedBy", "acceptedAt", "contradictoryStatus", "detached"] as const) {
      try {
        if (field === "detached") {
          await owner.liveDocSectionRevision.update({ where: { id: transitions[1].id }, data: { proposalId: null } });
        } else {
          await owner.specChangeProposal.update({ where: { id: latest.id }, data: {
            ...(field === "contradictoryStatus" ? { status: "rejected" as const } : { [field]: null }),
            updatedAt: latest.updatedAt
          } });
        }
        const noFallback = (await history()).section.currentContent === section.normalizedText;
        const result = await outcome(async () => (await changes.accept(projectId, finalProposal.id, actor)).status === "accepted");
        const pending = await owner.specChangeProposal.findUniqueOrThrow({ where: { id: finalProposal.id } });
        const writes = await owner.liveDocSectionRevision.count({ where: { proposalId: finalProposal.id } });
        console.log(JSON.stringify({ stage: "damaged_latest", field, noFallback, result, status: pending.status, writes }));
        observations[field] = noFallback && result === "source_access_changed" && pending.status === "needs_review" &&
          !pending.acceptedBy && !pending.acceptedAt && !writes;
        assert(observations[field]);
      } finally {
        if (field === "detached") {
          await owner.liveDocSectionRevision.update({ where: { id: transitions[1].id }, data: { proposalId: latest.id } });
        } else await restore();
      }
    }
    await changes.accept(projectId, finalProposal.id, actor);
    const edit = await owner.liveDocSectionRevision.findFirstOrThrow({ where: { proposalId: finalProposal.id } });
    const promoted = await owner.specChangeProposal.findUniqueOrThrow({
      where: { id: finalProposal.id }, include: { decisionRecord: true }
    });
    observations.fullManualDecision = promoted.decisionRecord?.statement === finalText;
    const manualTrace = await engine.context.services.deliveryIntelligenceService.getTrace(
      projectId, "proposal:" + finalProposal.id, { userId: actor, orgId: org.id });
    const appliedEdit = manualTrace.steps.find(step => step.key === "live_doc_updated");
    observations.preciseRevision = appliedEdit?.status === "complete" && appliedEdit.evidence.length === 1 &&
      appliedEdit.evidence[0].openTarget?.targetRef.revisionId === edit.id;
    observations.recoveredLatest = edit.previousContent === transitions[1].nextContent &&
      !!readLineage(edit.lineageJson)?.some(pin => pin.kind === "revision" && pin.id === transitions[1].id && pin.hash) &&
      (await history()).section.currentContent === finalText;
    const statement = "Require five reviewers.";
    const statementOnly = await changes.create(projectId, actor, {
      ...input, proposalType: "decision_change", newUnderstanding: { statement }
    });
    await changes.accept(projectId, statementOnly.id, actor);
    const storedStatement = await owner.specChangeProposal.findUniqueOrThrow({
      where: { id: statementOnly.id }, include: { decisionRecord: true }
    });
    observations.statementOnly = storedStatement.decisionRecord?.statement === statement &&
      !await owner.liveDocSectionRevision.count({ where: { proposalId: statementOnly.id } }) &&
      (await history()).section.currentContent === finalText;
    const disputed = await changes.create(projectId, actor, {
      ...input, proposalType: "decision_change", newUnderstanding: { statement, text: "Require eight reviewers." }
    });
    const rejection = await outcome(async () => (await changes.accept(projectId, disputed.id, actor)).status === "accepted");
    const undecided = await owner.specChangeProposal.findUniqueOrThrow({ where: { id: disputed.id } });
    observations.disputedWording = rejection === "proposal_wording_ambiguous" && undecided.status === "needs_review" &&
      !undecided.decisionRecordId && !undecided.acceptedAt && !undecided.acceptedBy &&
      !await owner.liveDocSectionRevision.count({ where: { proposalId: disputed.id } }) &&
      (await history()).section.currentContent === finalText;
    console.log(JSON.stringify({ stage: "manual_approvals", observations }));
    assert(Object.values(observations).every(Boolean));

    await verifySectionReviews(engine, owner, {
      id: actor, headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + freshLogin.accessToken }
    }, {
      orgId: org.id, projectId, nodeId: latestNode.id, originalVersionId: pageDoc.documentVersionId,
      independent: { documentSectionId: section.id, content: finalText, revisionId: edit.id }
    });
  } finally {
    await engine.close();
  }
}

export async function verifyHistory(owner: PrismaClient, options: Options, sql: (input: string) => string) {
  try {
    await exercise(owner, options, sql);
  } catch (error) {
    const failure = error as { stack?: string; code?: string };
    const line = failure.stack?.match(/mission-(?:section-review|history)-postgres\.ts:\d+/)?.[0] ?? "unknown";
    const code = failure.code && /^[a-zA-Z0-9_]{1,80}$/.test(failure.code) ? failure.code : "unexpected";
    throw new Error(`Synthetic history regression at ${line} (${code})`);
  }
}
