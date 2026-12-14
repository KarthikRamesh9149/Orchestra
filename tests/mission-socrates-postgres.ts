import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import { DesktopAiProvider } from "../src/desktop/ai-provider.js";
import { SocratesService } from "../src/modules/socrates/service.js";
import { DeepResearchService } from "../src/modules/deep-research/service.js";
import { InMemoryAiLimiter, type AiLimiter } from "../src/lib/ai-ops/index.js";
import { ProjectContextService } from "../src/modules/projects/context.service.js";
import { AuditService } from "../src/modules/audit/service.js";
import { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { bindRevision } from "../src/lib/retrieval/revision-identity.js";
import { authorizeLineage, readLineage, sealLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";

type Actor = { id: string; headers: { "x-orchestra-local-token": string; authorization: string } };
type AskResult = {
  sessionId: string;
  messageId: string;
  answer_md: string;
  citations: Array<{ refId: string; openTargetId: string | null }>;
  open_targets: Array<{ targetRef: { documentId?: string; documentVersionId?: string } }>;
  costEstimate: { modelCalls: number; evidenceItems: number };
  modelMetadata: { provider: string };
};

// Use two database sessions. The worker sees its original Serializable
// snapshot even after the other connection commits the first-call edit.
async function checkContextIndex(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>, orgId: string, actor: Actor) {
  const { id: projectId } = await db.project.create({ data: {
    orgId, name: "Context indexing", slug: "context-indexing", status: "active", createdBy: actor.id
  } });
  await db.projectMember.create({ data: { projectId, userId: actor.id, projectRole: "manager" } });
  const { prisma, env, storage, services } = engine.context;
  const jobs = new PostgresJobDispatcher(prisma);
  for (const scenario of ["delete", "replace", "intact", "archive-before", "archive-mid"] as const) {
    const entry = await db.projectContextEntry.create({ data: {
      orgId, projectId, source: "manual", title: "Onboarding checklist", type: "decision_note", bodyHash: randomUUID(),
      body: "The draft requires review by the operations lead. ".repeat(240),
      createdByUserId: actor.id, updatedByUserId: actor.id
    } });
    const where = { id: entry.id };
    let sends = 0, stale = false;
    const errors: unknown[] = [];
    const worker = new PostgresWorker(prisma, tx => ({
      [JobNames.indexProjectContextEntry]: async () => {
        const service = new ProjectContextService(tx, env, storage, services.projectService, new AuditService(tx), jobs, {
          embedText: async () => {
            const archive = async () => {
              await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
              stale = (await tx.project.findUniqueOrThrow({ where: { id: projectId } })).status === "active";
            };
            if (scenario === "archive-before") await archive();
            await verifyAiDispatch();
            sends++;
            if (sends === 1 && scenario === "archive-mid") await archive();
            if (sends === 1 && (scenario === "delete" || scenario === "replace")) {
              await db.projectContextEntry.update({ where, data: {
                updatedAt: entry.updatedAt, ...(scenario === "delete" ? { deletedAt: new Date() } : { body: "Replaced" })
              } });
              const original = await tx.projectContextEntry.findUniqueOrThrow({ where });
              stale = !original.deletedAt && original.body === entry.body;
            }
            return Array<number>(1536).fill(0.001);
          }
        });
        await service.indexContextEntry(entry.id);
      }
    }), error => errors.push(error));
    const idempotencyKey = jobKeys.indexProjectContextEntry(entry.id, entry.bodyHash);
    await jobs.enqueue(JobNames.indexProjectContextEntry, { contextId: entry.id, idempotencyKey }, idempotencyKey);
    assert.equal(await worker.runOnce(), true);
    await worker.close();
    const chunks = await db.projectContextChunk.count({ where: { contextEntryId: entry.id } });
    if (scenario === "intact") {
      assert.ok(sends > 1);
      assert.equal(chunks, sends);
      assert.equal(errors.length, 0);
      assert.ok((await services.projectContextService.getContextEvidenceForRetrieval(projectId, "operations", 4, actor.id)).length);
      await db.projectContextEntry.update({ where, data: { title: "Edited", updatedAt: entry.updatedAt } });
      assert.equal((await services.projectContextService.getContextEvidenceForRetrieval(projectId, "operations", 4, actor.id)).length, 0);
    } else {
      assert.equal(stale, true);
      assert.equal(sends, scenario === "archive-before" ? 0 : 1);
      assert.equal(chunks, 0);
      if (scenario === "archive-before" || scenario === "archive-mid") {
        await db.project.update({ where: { id: projectId }, data: { status: "active" } });
      }
      assert.equal(errors.length, 1);
      assert.equal((errors[0] as { code?: string }).code, "source_access_changed");
    }
    console.log("PASS real context worker", scenario, "fake embedding calls", sends, "published chunks", chunks);
  }
}

// Real queue transaction and a separate committed connection. Inject only
// synthetic providers and change authorization between individual boundaries.
function guardedTestProvider(withdraw: () => Promise<void>, dispatched: () => void) {
  const neverDispatch = async () => { dispatched(); throw new Error("Archived data reached provider transport"); };
  return new DesktopAiProvider({
      apiKey: "synthetic-key-no-provider", preferences: {
        generationModel:"synthetic", embeddingModel:"text-embedding-3-small", embeddingDimensions:1536,
        maxRequestsPerDay:30, maxOutputTokens:1024
      }
    }, { async checkRequestLimit(input) {
      assert.equal(input.key, "desktop:external-ai");
      await withdraw();
      return new InMemoryAiLimiter().checkRequestLimit(input);
    } }, {responses:{create:neverDispatch},embeddings:{create:neverDispatch}} as unknown as ConstructorParameters<typeof DesktopAiProvider>[2]);
}

async function checkResearchWorker(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  projectId: string, orgId: string, actor: Actor, source: { documentId: string; documentVersionId: string }) {
  const { prisma, env, services } = engine.context;
  const jobs = new PostgresJobDispatcher(prisma);
  const membership = { projectId_userId: { projectId, userId: actor.id } };
  const { projectRole, canApproveTruthChanges } = await db.projectMember.findUniqueOrThrow({ where: membership });
  const document = { id: source.documentId };
  const focus = "Review Checkpoint 2 and the Orchid rollout reviewer quorum.";
  const boundaries = ["embedding", "web", "synthesis", "publication", "intact"] as const;
  for (const boundary of [...boundaries, "adapter-synthesis", "adapter-embedding"] as const) {
    const run = await db.deepResearchRun.create({ data: {
      projectId, orgId, createdByUserId: actor.id, status: "queued", researchFocus: focus,
      outputFormat: "report", privacyMode: "internal_plus_web", webSearchRequested: true, sourcesJson: ["docs", "web"]
    } });
    const calls: string[] = [], errors: unknown[] = [];
    let stale = false, sawPassage = false;
    const worker = new PostgresWorker(prisma, tx => ({
      [JobNames.deepResearchRun]: async () => {
        const withdraw = async () => {
          await db.document.update({ where: document, data: { archivedAt: new Date() } });
          stale = (await tx.document.findUniqueOrThrow({ where: document })).archivedAt === null;
        };
        const withdrawRole = async () => {
          await db.projectMember.update({ where: membership, data: { projectRole: "client", canApproveTruthChanges: false } });
          stale = (await tx.projectMember.findUniqueOrThrow({ where: membership })).projectRole === projectRole;
        };
        if (boundary === "embedding") await withdrawRole();
        const desktop = guardedTestProvider(boundary === "adapter-synthesis" ? withdraw : withdrawRole,
          () => { calls.push("prohibited dispatch"); });
        const service = new DeepResearchService(tx, {
          ...env, DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.01
        },
          boundary === "adapter-synthesis" ? desktop : {
          generateObject: async ({ prompt, schema }) => {
            calls.push("synthesis");
            sawPassage = prompt.includes("Quartz2");
            if (boundary === "publication") await withdraw();
            return schema.parse({ executiveSummary: "The reviewer quorum is recorded [E1].",
              findings: [], marketContext: [], expansionOpportunities: [], recommendedActions: [] });
          }
        }, boundary === "adapter-embedding" ? desktop : {
          embedText: async text => {
            calls.push("embedding");
            assert.equal(text, focus);
            if (boundary === "web") await withdraw();
            return Array<number>(1536).fill(0.001);
          }
        }, {
          kind: "openai", search: async queries => {
            calls.push("web");
            assert.ok(queries.length && queries.every(q => !q.includes("Quartz2")));
            if (boundary === "synthesis") await withdraw();
            return [];
          }
        }, services.projectService, new AuditService(tx), new InMemoryAiLimiter(), jobs);
        await service.runResearchJob(projectId, run.id, actor.id);
      }
    }), error => errors.push(error));
    await jobs.enqueue(JobNames.deepResearchRun, { projectId, runId: run.id, actorUserId: actor.id },
      jobKeys.deepResearchRun(projectId, run.id));
    try {
      assert.equal(await worker.runOnce(), true);
      assert.deepEqual(errors, []);
      const saved = await db.deepResearchRun.findUniqueOrThrow({ where: { id: run.id } });
      const expected = boundary === "adapter-embedding" ? [] : boundary === "adapter-synthesis" ? ["embedding", "web"]
        : boundaries.slice(0, Math.min(3, boundaries.indexOf(boundary)));
      assert.deepEqual(calls, expected, "unexpected synthetic provider calls before " + boundary);
      assert.equal(sawPassage, calls.includes("synthesis"));
      if (boundary === "intact") {
        assert.equal(saved.status, "completed");
        assert.ok(readLineage(saved.resultsJson)?.some(pin => pin.kind === "document_version"
          && pin.id === source.documentVersionId && pin.hash));
      } else {
        assert.equal(stale, true, "the second session must commit while the worker snapshot is still stale");
        assert.equal(saved.status, "failed");
        assert.match(saved.errorMessage ?? "", /source or permission changed/i);
        assert.deepEqual(saved.resultsJson, run.resultsJson);
        assert.deepEqual(saved.statsJson, run.statsJson);
      }
      console.log("PASS real research worker", boundary, "synthetic calls", calls.join(",") || "none", saved.status);
    } finally {
      await worker.close();
      if (boundary === "embedding" || boundary === "adapter-embedding") await db.projectMember.update({ where: membership, data: { projectRole, canApproveTruthChanges } });
      else if (boundary !== "intact") await db.document.update({ where: document, data: { archivedAt: null } });
    }
  }
}

async function checkLegacyAnswer(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  orgId: string, actor: Actor, peer: Actor) {
  const { prisma, env, services } = engine.context;
  const { id: projectId } = await db.project.create({ data: {
    orgId, name: "Private suggestions", slug: "private-suggestions", status: "active", createdBy: actor.id
  } });
  const author = await db.projectMember.create({ data: { projectId, userId: actor.id, projectRole: "manager" } });
  const delegate = await db.projectMember.create({ data: {
    projectId, userId: peer.id, projectRole: "dev", canApproveTruthChanges: true,
    truthApprovalGrantedAt: new Date(), truthApprovalGrantedByUserId: actor.id
  } });
  const askTeam = async () => services.socratesService.askV1ProjectMemory({ projectId, actorUserId: actor.id,
    question: "Which team member can approve truth changes? Include the colleague's project role.",
    selectedSources: ["team"], includeHistory: false, includeArtifacts: false });
  const original = await askTeam();
  const turn = await db.socratesMessage.findUniqueOrThrow({ where: { id: original.messageId } });
  const pins = readLineage(turn.answerPayloadJson);
  assert.ok(pins?.some(ref => ref.kind === "member" && ref.id === delegate.id && ref.hash));
  assert.match(original.answer_md, /colleague is a dev and can approve truth changes/i);
  const workspace = { organizationId_userId: { organizationId: orgId, userId: peer.id } };
  const prior = await db.organizationMembership.findUniqueOrThrow({ where: workspace });
  try {
    await db.organizationMembership.update({ where: workspace, data: { workspaceRoleDefault: "client" } });
    assert.deepEqual(await authorizeLineage(prisma, projectId, actor.id, [pins]), [false]);
    const downgraded = await askTeam();
    assert.doesNotMatch(downgraded.answer_md, /colleague is a dev/i);
    const replay = await engine.app.inject({ headers: actor.headers,
      url: "/v1/projects/" + projectId + "/socrates/sessions/" + original.sessionId + "/messages" });
    assert.equal(replay.statusCode, 200);
    assert.ok(replay.json().data.some((item: { withheld?: boolean }) => item.withheld));
    assert.doesNotMatch(replay.body, /colleague is a dev/i);
  } finally {
    await db.organizationMembership.update({ where: workspace, data: { workspaceRoleDefault: prior.workspaceRoleDefault } });
  }
  assert.deepEqual(await authorizeLineage(prisma, projectId, actor.id, [pins]), [true]);
  try {
    await db.project.update({ where: { id: projectId }, data: { status: "paused" } });
    assert.deepEqual(await authorizeLineage(prisma, projectId, actor.id, [pins]), [false]);
    const paused = await askTeam();
    assert.match(paused.answer_md, /colleague is a dev/i);
    assert.doesNotMatch(paused.answer_md, /and can approve truth changes/i);
  } finally {
    await db.project.update({ where: { id: projectId }, data: { status: "active" } });
  }
  assert.deepEqual(await authorizeLineage(prisma, projectId, actor.id, [pins]), [true]);
  console.log("PASS team evidence drops stale assignments and hides earlier grants during a workspace downgrade or project pause");
  await db.projectMember.update({ where: { id: delegate.id },
    data: { canApproveTruthChanges: false, updatedAt: delegate.updatedAt } });
  assert.deepEqual(await authorizeLineage(prisma, projectId, actor.id, [pins]), [false]);
  const history = await engine.app.inject({ headers: actor.headers,
    url: "/v1/projects/" + projectId + "/socrates/sessions/" + original.sessionId + "/messages" });
  assert.equal(history.statusCode, 200);
  assert.ok(history.json().data.some((item: { withheld?: boolean }) => item.withheld));
  assert.doesNotMatch(history.body, /colleague is a dev and can approve truth changes/i);
  const current = await askTeam();
  assert.match(current.answer_md, /colleague is a dev/i);
  assert.doesNotMatch(current.answer_md, /colleague is a dev and can approve truth changes/i);
  console.log("PASS same-timestamp delegated approval withdrawal hid the old answer and refreshed team evidence");

  for (const revoke of [false, true]) {
    const session = await db.socratesSession.create({ data: { projectId, userId: actor.id, pageContext: "dashboard_general" } });
    const events: string[] = [];
    class TestAudit extends AuditService {
      override async record(input: Parameters<AuditService["record"]>[0]) {
        await super.record(input);
        if (revoke && input.eventType === "socrates_answered") {
          assert.ok(events.some(event => event.startsWith("event: delta")));
          await db.projectMember.update({ where: { id: author.id }, data: { isActive: false } });
        }
      }
    }
    const stream = new SocratesService(prisma, { ...env, ORCHESTRA_PROFILE: "full", MVP_BETA_MODE: false,
      DESKTOP_AI_PROVIDER: "openai", SOCRATES_ESCALATE_ON_LOW_CONFIDENCE: true }, {
      generateObject: async ({ schema, task, fallback }) => task === "socrates_answer" ? schema.parse({
        answer_md: "Review the draft independently.", citations: [], open_targets: [], suggested_prompts: [],
        confidence: "low", limitations: [], suggested_actions: [
          { type: "create_context_note", label: "Record reminder",
            payload: { type: "manual_note", title: "Review reminder", body: "Review the draft independently." } },
          { type: "generate_prd", label: "Prepare PRD", payload: { prompt: "Write a draft specification." } },
          { type: "generate_srs", label: "Prepare SRS", payload: { prompt: "Write a draft specification." } }
        ]
      }) : fallback()
    }, { embedText: async () => Array<number>(1536).fill(0.001) }, services.projectService, new TestAudit(prisma),
      undefined, undefined, new InMemoryAiLimiter(), services.socratesActionService);
    await stream.streamAnswer(projectId, session.id, actor.id, "What should we review for this project?",
      { raw: { writeHead: () => {}, write: (event: string) => events.push(event), end: () => {} } } as unknown as
        Parameters<SocratesService["streamAnswer"]>[4]);
    const output = events.join("");
    if (revoke) {
      assert.match(output, /event: error/);
      assert.match(output, /source_access_changed/);
      assert.doesNotMatch(output, /event: done/);
      const failed = await db.socratesMessage.findFirstOrThrow({ where: { sessionId: session.id, role: "assistant" } });
      assert.equal(failed.responseStatus, "failed");
      assert.equal(failed.content, "");
      assert.equal(failed.answerPayloadJson, null);
      console.log("PASS membership withdrawn during legacy audit blocked the terminal answer event");
      continue;
    }
    assert.match(output, /event: done/);
    assert.doesNotMatch(output, /event: error|__lineage|generate_prd|generate_srs/);
    const message = await db.socratesMessage.findFirstOrThrow({ where: { sessionId: session.id, role: "assistant" } });
    const payload = message.answerPayloadJson as Record<string, Prisma.InputJsonValue>;
    const actions = await db.socratesAction.findMany({ where: { sessionId: session.id } });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].actionType, "create_context_note");
    assert.match(JSON.stringify(payload.suggested_actions), new RegExp(actions[0].id));
    const readAction = () => services.socratesActionService.getAction(projectId, actions[0].id, actor.id);
    assert.equal((await readAction()).status, "proposed");
    await db.socratesMessage.update({ where: { id: message.id }, data: {
      answerPayloadJson: { ...payload, limitations: ["Answer changed after proposal."] }
    } });
    await assert.rejects(readAction(), { code: "socrates_action_not_found" });
    await db.socratesMessage.update({ where: { id: message.id }, data: { answerPayloadJson: payload } });
    assert.equal((await readAction()).status, "proposed");
    console.log("PASS legacy suggestion survived action metadata, rejected substantive answer edits and omitted private PRD/SRS generation");
  }
}

// An agent review backed by a run is only present in the inbox question.
// Neither turn may survive on the strength of the copied question alone.
async function checkInboxQuestion(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>, orgId: string, owner: Actor) {
  const { id: projectId } = await engine.context.services.projectService.createProject({
    name: "Inbox prompt isolation", orgId, actorUserId: owner.id
  });
  const parent = await db.agentRun.create({ data: {
    projectId, orgId, createdByUserId: owner.id, taskTitle: "Unindexed run", taskType: "review",
    filesChangedJson: [], modulesTouchedJson: [], testsRunJson: [], docsUpdatedJson: [],
    risksFoundJson: [], followUpQuestionsJson: [], limitationsJson: [], warningsJson: []
  } });
  const __lineage = await sealLineage(db, projectId, owner.id, [{ kind: "agent_run", id: parent.id }]);
  const review = await db.agentQualityReview.create({ data: {
    projectId, orgId, createdByUserId: owner.id, agentRunId: parent.id, reviewType: "agent_run_review",
    scoreLabel: "needs_improvement", overallScore: 50, recommendation: "needs_human_review",
    summary: "Cinnabar quarantine", fallbackMetadataJson: { __lineage, runBinding: lineageDigest(parent) },
    scoresJson: {}, findingsJson: [], matchedRequirementsJson: [], missingRequirementsJson: [],
    hallucinatedAssumptionsJson: [], driftFindingsJson: [], riskFindingsJson: [], testGapsJson: [], docsGapsJson: [],
    openQuestionsJson: [], carryForwardNotesJson: [], openTargetsJson: [], limitationsJson: [], warningsJson: [],
    citationsJson: [{ sourceType: "agent_run", id: parent.id, label: "Run" }]
  } });
  const base = "/v1/projects/" + projectId;
  const response = await engine.app.inject({
    url: base + "/truth-inbox/agent_drift:" + review.id + "/actions/ask_socrates",
    method: "POST", headers: owner.headers, payload: {}
  });
  assert.equal(response.statusCode, 200, "Truth Inbox prompt failed with " + response.statusCode);
  const answer = response.json().data.outcome.answer as AskResult;
  assert.equal(answer.costEstimate.modelCalls, 0);
  assert.equal(answer.costEstimate.evidenceItems, 0);
  assert.equal(answer.citations.length, 0);
  const turns = await db.socratesMessage.findMany({ where: { sessionId: answer.sessionId } });
  assert.equal(turns.length, 2);
  for (const turn of turns) {
    const refs = readLineage(turn.answerPayloadJson);
    assert.ok(refs?.some(ref => ref.kind === "agent_review" && ref.id === review.id && ref.hash));
    assert.ok(refs?.some(ref => ref.kind === "agent_run" && ref.id === parent.id && ref.hash));
  }
  const history = () => engine.app.inject({ url: base + "/socrates/sessions/" + answer.sessionId + "/messages", headers: owner.headers });
  const before = await history();
  assert.equal(before.statusCode, 200);
  assert.match(before.body, /Cinnabar quarantine/);
  await db.agentQualityReview.update({ where: { id: review.id },
    data: { summary: "A different review", updatedAt: review.updatedAt } });
  const replaced = await history();
  assert.equal(replaced.statusCode, 200);
  assert.doesNotMatch(replaced.body, /Cinnabar quarantine|A different review|__lineage/);
  assert.ok(replaced.json().data.every((turn: {withheld?: boolean}) => turn.withheld));
  await db.agentQualityReview.update({ where: { id: review.id },
    data: { summary: review.summary, updatedAt: review.updatedAt } });
  assert.match((await history()).body, /Cinnabar quarantine/);
  console.log("PASS a same-timestamp replacement of an inbox review invalidated both turns until restored");
  await db.agentRun.update({ where: { id: parent.id }, data: { archivedAt: new Date() } });
  const after = await history();
  assert.equal(after.statusCode, 200);
  assert.doesNotMatch(after.body, /Cinnabar quarantine|__lineage/);
  assert.equal(after.json().data.length, 2);
  assert.ok(after.json().data.every((turn: {withheld?: boolean}) => turn.withheld));
  console.log("PASS withdrawing the uncited Truth Inbox prompt source withheld both history turns");
}

// Read the session on first navigation, before retrieval can populate the
// assistant placeholder. Unsealed text must still be withheld.
async function checkFirstNavigation(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  projectId: string, actor: Actor) {
  const history = async (sessionId: string) => {
    const reply = await engine.app.inject({ headers: actor.headers,
      url: "/v1/projects/" + projectId + "/socrates/sessions/" + sessionId + "/messages" });
    assert.equal(reply.statusCode, 200);
    return reply.json().data as Array<{ id: string; content: string; withheld?: boolean; responseStatus: string }>;
  };
  const question = "When is the desktop pilot launch date?";
  const answer = await engine.context.services.socratesService.askV1ProjectMemory({
    projectId, actorUserId: actor.id, question, includeHistory: false, onDelta: () => {},
    onMessageCreated: async ({ sessionId, userMessageId, assistantMessageId }) => {
      const initial = await history(sessionId);
      assert.equal(initial.find(m => m.id === userMessageId)?.content, question);
      assert.ok(!initial.some(m => m.withheld), "An empty assistant placeholder triggered a false withdrawal");
      const pending = initial.find(m => m.id === assistantMessageId);
      if (pending) {
        assert.equal(pending.content, "");
        assert.equal(pending.responseStatus, "streaming");
      }
    }
  });
  assert.match(answer.answer_md, /Evidence-only fallback/);
  assert.match(answer.answer_md, /21 October 2026/);
  const unsealed = await db.socratesMessage.create({ data: {
    sessionId: answer.sessionId, role: "assistant", content: "Unverified partial", responseStatus: "streaming"
  } });
  const latest = await history(answer.sessionId);
  assert.equal(latest.find(m => m.id === answer.messageId)?.content, answer.answer_md);
  assert.equal(latest.find(m => m.id === unsealed.id)?.withheld, true);
  assert.doesNotMatch(JSON.stringify(latest), /Unverified partial/);
  console.log("PASS first navigation during retrieval kept the offline answer and still withheld unsealed partial text");
}

// Each synthetic limiter wait commits a withdrawal via the other database
// session. No timer or polling interval can move the edit outside the wait.
async function checkV1Waits(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  projectId: string, actor: Actor, source: { documentId: string; documentVersionId: string }) {
  const { prisma, env, services } = engine.context;
  const where = { id: source.documentId };
  const promptLineage = await sealLineage(db, projectId, actor.id, [{ kind: "document_version", id: source.documentVersionId }]);
  const originalProject = await db.project.findUniqueOrThrow({ where: { id: projectId }, select: { status: true } });
  const cases = ["cost-stream", "cost-object", "cost-chat", "desktop-stream", "desktop-object", "desktop-chat", "desktop-archive-object", "release-project", "release-user", "intact"] as const;
  for (const boundary of cases) {
    let dispatched = 0, withdrawn = false, budgetChecks = 0, sawPassage = false;
    const releases: string[] = [], events: string[] = [];
    const archive = async () => {
      if (boundary === "desktop-archive-object") {
        await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
      } else {
        await db.document.update({ where, data: { archivedAt: new Date() } });
      }
      withdrawn = true;
    };
    const limits = new InMemoryAiLimiter();
    const limiter: AiLimiter = {
      checkRequestLimit: input => limits.checkRequestLimit(input),
      acquireConcurrent: (key, max) => limits.acquireConcurrent(key, max),
      checkDailyCost: input => limits.checkDailyCost(input),
      async checkDailyCosts(inputs) {
        ++budgetChecks;
        if (boundary.startsWith("cost-")) await archive();
        return limits.checkDailyCosts(inputs);
      },
      async releaseConcurrent(key) {
        releases.push(key);
        if (boundary === "release-project" && key.startsWith("stream-project:") ||
            boundary === "release-user" && key.startsWith("stream-user:")) await archive();
        limits.releaseConcurrent(key);
      }
    };
    let adapterChecks = 0;
    const desktop = guardedTestProvider(async () => { ++adapterChecks; await archive(); }, () => { ++dispatched; });
    const service = new SocratesService(prisma, { ...env, DESKTOP_AI_PROVIDER: "openai" }, boundary.startsWith("desktop-") ? desktop : {
      generateObject: async ({ fallback }) => { ++dispatched; return fallback(); },
      streamText: async ({ prompt, fallback }) => {
        ++dispatched;
        sawPassage = prompt.includes("Quartz3");
        return fallback();
      }
    }, { embedText: async () => Array<number>(1536).fill(0.001) }, services.projectService,
      new AuditService(prisma), undefined, undefined, limiter);
    const input = { projectId, actorUserId: actor.id, includeHistory: false, includeArtifacts: false,
      ...(boundary.endsWith("-chat") ? { question: "How do teams measure retention?", promptLineage }
        : { question: "How many reviewers are required in Checkpoint 3 for the Orchid rollout?", selectedSources: ["documents"] }) };
    try {
      if (boundary.endsWith("-object") || boundary.endsWith("-chat")) {
        await assert.rejects(service.askV1ProjectMemory(input), { code: "source_access_changed" });
      } else {
        await service.streamV1ProjectMemory(input, {
          raw: { writeHead() {}, write: (event: string) => events.push(event), end() {} }
        } as unknown as Parameters<SocratesService["streamV1ProjectMemory"]>[1]);
        const output = events.join("");
        if (boundary === "intact") {
          assert.match(output, /event: done/);
          assert.match(output, /"citations":\[\{/);
          assert.match(output, /"open_targets":\[\{/);
          assert.doesNotMatch(output, /event: error|__lineage/);
        } else {
          assert.match(output, /source_access_changed/);
          assert.doesNotMatch(output, /event: done|"citations"|"open_targets"/);
          if (boundary.endsWith("-stream")) assert.doesNotMatch(output, /event: delta/);
        }
      }
      assert.equal(budgetChecks, 1);
      assert.equal(withdrawn, boundary !== "intact");
      assert.equal(adapterChecks, boundary.startsWith("desktop-") ? 1 : 0, "installation allowance at " + boundary);
      const allowed = boundary.startsWith("release-") || boundary === "intact";
      assert.equal(dispatched, allowed ? 1 : 0, "provider calls at " + boundary);
      assert.equal(sawPassage, allowed);
      assert.deepEqual(releases, ["stream-project:" + projectId, "stream-user:" + actor.id]);
      console.log("PASS V1", boundary, "synthetic dispatches", dispatched, "done", events.some(event => event.includes("event: done")));
    } finally {
      if (boundary === "desktop-archive-object") {
        await db.project.update({ where: { id: projectId }, data: originalProject });
      } else if (withdrawn) await db.document.update({ where, data: { archivedAt: null } });
    }
  }
}

async function checkV1ProposalRefresh(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  projectId: string, actor: Actor, versions: string[]) {
  const { prisma, env, services } = engine.context;
  const sections = await Promise.all(versions.map(documentVersionId =>
    db.documentSection.findFirstOrThrow({ where: { projectId, documentVersionId } })));
  const input = { projectId, actorUserId: actor.id, question: "What is the pending terrarium proposal?",
    maxEvidence: 1, includeHistory: false, includeArtifacts: false, selectedSources: ["live_doc"] };
  const write = (title: string, section: string, existingProposalId?: string) =>
    services.changeProposalService.createOrUpdateSystemProposal(projectId, actor.id, {
      existingProposalId, title, summary: title + " requires review", proposalType: "clarification",
      affectedDocumentSectionIds: [section], affectedBrainNodeIds: [], communicationMessageIds: [], externalEvidenceRefs: []
    });
  const proposal = await write("Terrarium original", sections[0].id);
  for (const phase of ["retrieval", "authorization"] as const) {
    const refreshed = phase === "retrieval" ? "Terrarium replacement" : "Terrarium final";
    const current = phase === "retrieval" ? "Terrarium original" : "Terrarium replacement";
    let changed = false;
    const hooked = prisma.$extends({ query: { specChangeProposal: {
      async findMany({ args, query }) {
        const rows = await query(args);
        if (!changed && (phase === "retrieval" ? !args.where?.id : !!args.where?.id)) {
          assert.ok(rows.some(row => row.id === proposal.id && row.title === current));
          changed = true;
          assert.equal((await write(refreshed, sections[phase === "retrieval" ? 1 : 0].id, proposal.id)).id, proposal.id);
        }
        return rows;
      }
    } } });
    const calls: string[] = [];
    const service = new SocratesService(hooked as unknown as PrismaClient, { ...env, DESKTOP_AI_PROVIDER: "openai" }, {
      generateObject: async ({ prompt, fallback }) => { calls.push(prompt); return fallback(); }
    }, { embedText: async () => [] }, services.projectService, new AuditService(prisma));
    if (phase === "retrieval") {
      const answer = await service.askV1ProjectMemory(input);
      assert.ok(!calls.some(prompt => prompt.includes(current)), "stale proposal reached generation");
      assert.ok(!JSON.stringify(answer).includes(current));
      const stored = await db.socratesMessage.findUniqueOrThrow({ where: { id: answer.messageId } });
      assert.ok(!readLineage(stored.answerPayloadJson)?.some(ref => ref.id === proposal.id));
    } else {
      await assert.rejects(service.askV1ProjectMemory(input), { code: "source_access_changed" });
    }
    assert.equal(changed, true);
    if (phase === "authorization") assert.equal(calls.length, 0, "stale proposal reached generation");
    const fresh = await services.socratesService.askV1ProjectMemory(input);
    assert.ok(JSON.stringify(fresh).includes(refreshed));
    const saved = await db.socratesMessage.findUniqueOrThrow({ where: { id: fresh.messageId } });
    const refs = readLineage(saved.answerPayloadJson);
    assert.ok(refs && refs.some(ref => ref.kind === "change_proposal" && ref.id === proposal.id && ref.hash));
    assert.ok(refs.some(ref => ref.id === sections[phase === "retrieval" ? 1 : 0].id));
    assert.ok(!refs.some(ref => ref.id === sections[phase === "retrieval" ? 0 : 1].id));
    console.log("PASS pending proposal refreshed after", phase, "could not transfer old wording to new parents");
  }

  // A Live Doc revision can also display the joined proposal's mutable title.
  const original = sections[0];
  const inputs = await sealLineage(db, projectId, actor.id, [{ kind: "document_passage", id: original.id }]);
  const writeRevision = {
    projectId, actorUserId: actor.id, sectionKey: "doc:" + original.id, documentSectionId: original.id,
    sourceDocumentVersionId: original.documentVersionId, eventType: "proposal_created", proposalId: proposal.id,
    nextContent: "Inspect the bromeliad planting checklist for drainage and sunlight.",
    lineageJson: { __lineage: inputs }
  } as const;
  const unsealed = await db.liveDocSectionRevision.create({ data: writeRevision });
  assert.deepEqual(await authorizeLineage(db, projectId, actor.id, [[{ kind: "revision", id: unsealed.id }]]), [false]);
  const revision = await db.liveDocSectionRevision.create({ data: bindRevision(writeRevision) });
  assert.deepEqual(await authorizeLineage(db, projectId, actor.id, [[{ kind: "revision", id: revision.id }]]), [true]);
  const query = { ...input, question: "Summarize the bromeliad planting checklist for drainage and sunlight." };
  let changed = false;
  const hooked = prisma.$extends({ query: { liveDocSectionRevision: {
    async findMany({ args, query }) {
      const rows = await query(args);
      if (!changed && !args.where?.id) {
        assert.ok(rows.some(row => row.id === revision.id));
        changed = true;
        await write("Terrarium renewed", sections[1].id, proposal.id);
      }
      return rows;
    }
  } } });
  const offline = new SocratesService(hooked as unknown as PrismaClient, env,
    { generateObject: async () => assert.fail("offline fixture dispatched a model") },
    { embedText: async () => [] }, services.projectService, new AuditService(prisma));
  const raced = await offline.askV1ProjectMemory(query);
  assert.equal(changed, true);
  assert.doesNotMatch(JSON.stringify(raced), /Terrarium final/);
  const fresh = await services.socratesService.askV1ProjectMemory(query);
  assert.match(JSON.stringify(fresh), /Terrarium renewed/);
  const saved = await db.socratesMessage.findUniqueOrThrow({ where: { id: fresh.messageId } });
  assert.ok(readLineage(saved.answerPayloadJson)?.some(ref => ref.id === revision.id));
  assert.ok(!readLineage(saved.answerPayloadJson)?.some(ref => ref.id === unsealed.id));
  console.log("PASS a refreshed proposal could not authorize a stale joined Live Doc title");
}

// Run with scripts/desktop/mission-decisions.ts --socrates in a fresh socket-only cluster.
export async function verifySocrates(db: PrismaClient, options: { databaseUrl: string; installationRoot: string }) {
  const engine = await createLocalEngine(options);
  try {
    const tenant = await db.organization.create({ data: { name: "Private memory", slug: "memory-a" } });
    const other = await db.organization.create({ data: { name: "Foreign memory", slug: "memory-b" } });
    const secret = randomUUID() + randomUUID();
    const passwordHash = await hashPassword(secret, 4);
    const login = async (name: string, orgId: string): Promise<Actor> => {
      const email = name + "@example.invalid";
      const user = await db.user.create({ data: {
        email, normalizedEmail: email, displayName: name, passwordHash, orgId, globalRole: "owner", workspaceRoleDefault: "manager"
      } });
      const membership = { organizationId: orgId, userId: user.id };
      await db.organizationMembership.upsert({ where: { organizationId_userId: membership }, update: {},
        create: { ...membership, globalRole: "owner", workspaceRoleDefault: "manager" } });
      const { accessToken } = await engine.context.services.authService.login({ email, password: secret, sessionMode: "bearer" });
      return { id: user.id, headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + accessToken } };
    };
    const owner = await login("author", tenant.id);
    const colleague = await login("colleague", tenant.id);
    const outsider = await login("outsider", other.id);
    await checkContextIndex(db, engine, tenant.id, owner);
    await checkInboxQuestion(db, engine, tenant.id, owner);
    await checkLegacyAnswer(db, engine, tenant.id, owner, colleague);
    const { id: projectId } = await engine.context.services.projectService.createProject({
      name: "Memory qualification", orgId: tenant.id, actorUserId: owner.id
    });
    await db.projectMember.create({ data: { projectId, userId: colleague.id, projectRole: "manager" } });
    const base = `/v1/projects/${projectId}`;
    const request = (actor: Actor, resource: string, payload?: Record<string, unknown>) => engine.app.inject({
      url: base + "/socrates/" + resource, headers: actor.headers, method: payload ? "POST" : "GET", payload
    });
    const drain = async () => {
      for (let n = 0; n < 120; n++) if (!await engine.worker.runOnce()) return;
      assert.fail("Source worker did not finish");
    };
    const upload = async (title: string, pastedText: string) => {
      const response = await engine.app.inject({ method: "POST", headers: owner.headers,
        url: base + "/documents/upload", payload: { kind: "reference", visibility: "internal", title, pastedText } });
      assert.equal(response.statusCode, 200);
      return response.json().data as { documentId: string; documentVersionId: string };
    };
    const documents: Array<{ documentId: string; documentVersionId: string }> = [];
    for (let i = 1; i <= 8; i++) {
      documents.push(await upload("Checkpoint " + i, `# Field notes ${i}\n\nThe Orchid rollout requires ${i + 2} reviewers at checkpoint Quartz${i}. The regional supervisor records the reviewer quorum.`));
    }
    const parent = await upload("Garden index", "# Appendix\n\nGreenhouse humidity readings were collected on the cedar deck.");
    await drain();
    const versions = await db.documentVersion.findMany({ where: { projectId }, select: { status: true } });
    assert.equal(versions.length, 9);
    await checkResearchWorker(db, engine, projectId, tenant.id, owner, documents[1]);
    assert.ok(versions.every(row => ["partial", "ready"].includes(row.status)));
    // A derived document with an uncited parent. Its link is persisted by the
    // fixture using the actual server-side sealing function, never request data.
    const ancestry = await sealLineage(db, projectId, owner.id, [{ kind: "document_version", id: parent.documentVersionId }]);
    await db.documentVersion.update({ where: { id: documents[0].documentVersionId }, data: { lineageJson: { __lineage: ancestry } } });
    const ask = async (question: string) => {
      const answer = await request(owner, "v1/ask", { question, selectedSources: ["documents"], maxEvidence: 10,
        includeArtifacts: false, includeHistory: false });
      assert.equal(answer.statusCode, 200, "Offline answer request failed with " + answer.statusCode);
      assert.ok(!answer.body.includes("__lineage"));
      const result = answer.json().data as AskResult;
      assert.equal(result.modelMetadata.provider, "deterministic");
      assert.equal(result.costEstimate.modelCalls, 0);
      assert.ok(result.citations.length > 0 && result.open_targets.length > 0);
      return result;
    };
    const question = "How many reviewers are required for the Orchid rollout at each checkpoint?";
    const answer = await ask(question);
    const stored = await db.socratesMessage.findUniqueOrThrow({ where: { id: answer.messageId },
      include: { citations: true, openTargets: true } });
    const pins = readLineage(stored.answerPayloadJson);
    assert.ok(pins?.length);
    const pinnedDocs = new Set(pins.filter(pin => pin.kind === "document_version").map(pin => pin.id));
    const targetIds = new Set(answer.open_targets.map(target => target.targetRef.documentVersionId));
    console.log("Offline retrieval", { retrieved: answer.costEstimate.evidenceItems, citations: answer.citations.length,
      targets: answer.open_targets.length, versions: pinnedDocs.size, persistedCitations: stored.citations.length });
    assert.equal(stored.responseStatus, "completed");
    assert.ok(answer.answer_md.includes("Quartz"));
    assert.ok(pinnedDocs.has(parent.documentVersionId));
    assert.ok(!targetIds.has(parent.documentVersionId));
    const cited = documents.find(doc => targetIds.has(doc.documentVersionId));
    assert.ok(cited);
    const unshown = documents.find(doc => pinnedDocs.has(doc.documentVersionId) && !targetIds.has(doc.documentVersionId));
    const messages = `sessions/${answer.sessionId}/messages`;
    const stream = `${messages}/${answer.messageId}/stream`;
    const actionPath = `sessions/${answer.sessionId}/actions`;
    const actionPayload = {
      actionType: "create_context_note", label: "Capture approval context", proposedByMessageId: answer.messageId,
      payload: { type: "manual_note", title: "Quartz private note", body: "The private quorum checklist comes from the reviewed evidence." }
    };
    const independent = await request(owner, actionPath, {
      actionType: "create_context_note", label: "Independent note",
      payload: { type: "manual_note", title: "Manual note", body: "An independently supplied reminder." }
    });
    assert.equal(independent.statusCode, 200);
    const manualId = independent.json().data.id;
    const created = await request(owner, actionPath, actionPayload);
    assert.equal(created.statusCode, 200, "Creating a message-derived action failed with " + created.statusCode);
    const actionId = created.json().data.id;
    assert.ok(actionId);
    const action = "actions/" + actionId;
    assert.ok(!created.body.includes("__lineage"));
    const storedAction = await db.socratesAction.findUniqueOrThrow({ where: { id: actionId } });
    const actionPins = readLineage(storedAction.payloadJson);
    assert.ok(actionPins && actionPins.some(pin => pin.kind === "socrates_message" && pin.id === answer.messageId));
    assert.ok(actionPins.some(pin => pin.id === parent.documentVersionId));
    const history = await request(owner, messages);
    const sessions = await request(owner, "sessions");
    const replay = await request(owner, stream);
    assert.equal(history.statusCode, 200);
    assert.ok(history.body.includes("Quartz") && !history.body.includes("__lineage"));
    assert.equal(sessions.statusCode, 200);
    assert.ok(sessions.body.includes(answer.sessionId));
    assert.equal(replay.statusCode, 200);
    assert.match(replay.body, /event: delta/);
    assert.match(replay.body, /event: done/);
    assert.ok(replay.body.includes("Quartz") && !replay.body.includes("__lineage"));
    assert.ok((await request(owner, "actions")).body.includes(actionId));
    assert.ok((await request(owner, action)).body.includes(actionId));
    const firstPage = "actions?sessionId=" + answer.sessionId + "&pageSize=1";
    const before = (await request(owner, firstPage)).json();
    assert.equal(before.data[0].id, actionId);
    assert.equal(before.meta.totalCount, 2);
    assert.equal(before.meta.totalPages, 2);
    console.log("PASS offline V1 answer, history, session list, stream and proposed action used signed requests");
    assert.ok(unshown, "The uncited ranked evidence case needs more retrieved inputs than visible targets");
    const unshownChunks = await db.documentChunk.findMany({ where: { documentVersionId: unshown.documentVersionId } });
    assert.ok(unshownChunks.some(chunk => pins.some(pin => pin.kind === "document_chunk" && pin.id === chunk.id)));
    assert.ok(!stored.citations.some(citation => unshownChunks.some(chunk => chunk.id === citation.refId)));
    assert.equal((await request(owner, messages + "/" + answer.messageId + "/feedback", {
      reason: "incorrect", correctionText: "Private feedback contains the Quartz checklist."
    })).statusCode, 200);

    const noteCount = () => db.projectContextEntry.count({ where: { projectId, title: actionPayload.payload.title } });
    const unchanged = async () => {
      assert.deepEqual(await db.socratesAction.findUniqueOrThrow({ where: { id: actionId } }), storedAction);
      assert.equal(await noteCount(), 0);
    };
    for (const [actor, name] of [[colleague, "second manager"], [outsider, "foreign tenant"]] as const) {
      const forbidden = actor === outsider;
      for (const resource of ["sessions", "actions"]) {
        const response = await request(actor, resource);
        assert.equal(response.statusCode, forbidden ? 403 : 200);
        if (!forbidden) assert.equal(response.json().data.length, 0);
        assert.ok(!response.body.includes(answer.sessionId) && !response.body.includes(actionId));
      }
      for (const [url, data] of [
        [messages, undefined], [stream, undefined], [action, undefined], [action + "/apply", {}], [actionPath, actionPayload]
      ] as const) {
        const response = await request(actor, url, data);
        assert.ok([403, 404].includes(response.statusCode), `Unauthorized ${name} got ${response.statusCode}`);
        assert.ok(!response.body.includes("Quartz") && !response.body.includes("__lineage"));
      }
      await unchanged();
      console.log("PASS", name, "could not list, open, replay or mutate the private conversation");
    }

    const greeting = await request(owner, "v1/ask", { question: "Hello" });
    assert.equal(greeting.statusCode, 200);
    const clean = greeting.json().data as AskResult;
    assert.equal(clean.costEstimate.modelCalls, 0);
    // Also exercise pre-lineage records and an interrupted partial stream in
    // a conversation with an independently supported, still-visible answer.
    const legacy = await db.socratesMessage.create({ data: {
      sessionId: clean.sessionId, role: "assistant", responseStatus: "completed",
      content: "Unstamped private material", answerPayloadJson: { answer_md: "Unstamped private material" }
    } });
    const partial = await db.socratesMessage.create({ data: {
      sessionId: clean.sessionId, role: "assistant", responseStatus: "streaming", content: "Quartz partial answer",
      answerPayloadJson: { __lineage: { v: 1, refs: pins } }
    } });
    const otherMessages = "sessions/" + clean.sessionId + "/messages";
    const legacyReplay = await request(owner, otherMessages + "/" + legacy.id + "/stream");
    assert.match(legacyReplay.body, /source_access_changed/);
    assert.doesNotMatch(legacyReplay.body, /event: (delta|done)|Unstamped/);
    const archive = (documentId: string, archivedAt: Date | null) => db.document.update({
      where: { id: documentId }, data: { archivedAt }
    });
    // Queue an actual authenticated application behind an exclusive row
    // lock. Revoke a parent after all route-level preflight has completed.
    let pendingApply: ReturnType<typeof request> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM socrates_actions WHERE id = ${actionId}::uuid FOR UPDATE`;
      pendingApply = request(owner, action + "/apply", {});
      const until = Date.now() + 3_000;
      for (;;) {
        const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename='decision_runtime'
            AND wait_event_type='Lock' AND query ILIKE '%socrates_actions%') AS blocked`;
        if (row.blocked) break;
        assert.ok(Date.now() < until, "Action never reached its claim");
        await delay(10);
      }
      await archive(parent.documentId, new Date());
    }, { timeout: 10_000 });
    assert.equal((await pendingApply!).statusCode, 404);
    await unchanged();
    await archive(parent.documentId, null);
    console.log("PASS an action blocked behind a row lock lost access before the claim completed");

    const preview = sessions.json().data.find((row: { id: string }) => row.id === answer.sessionId).preview;
    assert.ok(preview && preview !== question);
    const checkHidden = async () => {
      const current = await request(owner, messages);
      assert.equal(current.statusCode, 200);
      const user = current.json().data.find((row: { role: string }) => row.role === "user");
      const hidden = current.json().data.find((row: { id: string }) => row.id === answer.messageId);
      assert.equal(user.content, question);
      assert.equal(hidden.withheld, true);
      assert.equal(hidden.answerPayloadJson, null);
      for (const field of ["citations", "feedback", "openTargets"]) assert.deepEqual(hidden[field], []);
      assert.ok(!current.body.includes("Quartz") && !current.body.includes("__lineage"));
      const summary = await request(owner, "sessions");
      assert.equal(summary.statusCode, 200);
      const own = summary.json().data.find((row: { id: string }) => row.id === answer.sessionId);
      assert.equal(own.preview, question);
      assert.notEqual(own.preview, preview);
      const unrelated = await request(owner, otherMessages);
      assert.equal(unrelated.statusCode, 200);
      assert.equal(unrelated.json().data.find((row: { id: string }) => row.id === clean.messageId).content, clean.answer_md);
      assert.doesNotMatch(unrelated.body, /Quartz|Unstamped/);
      const partialReplay = await request(owner, otherMessages + "/" + partial.id + "/stream");
      assert.match(partialReplay.body, /source_access_changed/);
      assert.doesNotMatch(partialReplay.body, /event: (delta|done)|Quartz/);
      for (const offset of [0, 11, answer.answer_md.length]) {
        const withheld = await request(owner, stream + "?offset=" + offset);
        assert.equal(withheld.statusCode, 200);
        assert.match(withheld.body, /event: error/);
        assert.match(withheld.body, /source_access_changed/);
        assert.doesNotMatch(withheld.body, /event: (delta|done)|Quartz|__lineage/);
      }
      const actions = await request(owner, firstPage);
      assert.equal(actions.statusCode, 200);
      assert.equal(actions.json().meta.totalCount, 1, "A hidden action was still counted as visible");
      assert.equal(actions.json().meta.totalPages, 1);
      assert.deepEqual(actions.json().data.map((row: { id: string }) => row.id), [manualId]);
      const nextPage = (await request(owner, firstPage + "&page=2")).json();
      assert.deepEqual(nextPage.data, []);
      assert.equal(nextPage.meta.totalCount, 1);
      const appliedOnly = (await request(owner, firstPage + "&status=applied")).json();
      assert.equal(appliedOnly.meta.totalCount, 0);
      assert.deepEqual(appliedOnly.data, []);
      assert.ok(!actions.body.includes("Quartz"));
      assert.equal((await request(owner, action)).statusCode, 404);
      assert.equal((await request(owner, action + "/apply", {})).statusCode, 404);
      assert.equal((await request(owner, action + "/reject", {})).statusCode, 404);
    };
    for (const [doc, description] of [
      [unshown, "uncited prompt document"], [parent, "uncited transitive parent"], [cited, "cited document"]
    ] as const) {
      await archive(doc.documentId, new Date());
      await checkHidden();
      await unchanged();
      await archive(doc.documentId, null);
      assert.ok((await request(owner, messages)).body.includes("Quartz"));
      assert.equal((await request(owner, action)).statusCode, 200);
      assert.match((await request(owner, stream)).body, /event: done/);
      console.log("PASS withdrawing one", description, "immediately hid mixed history, previews, stream data and actions");
    }
    console.log("PASS pagination counted only accessible actions and filled the first page from a later row");
    console.log("PASS unstamped history and a revoked partial stream withheld content while a valid answer stayed visible");
    const applied = await request(owner, action + "/apply", {});
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.json().data.status, "applied");
    assert.equal((await request(owner, action + "/apply", {})).statusCode, 200);
    assert.equal(await noteCount(), 1);
    const note = await db.projectContextEntry.findFirstOrThrow({ where: { projectId, title: actionPayload.payload.title } });
    assert.ok(readLineage(note.lineageJson)?.some(row => row.id === parent.documentVersionId));
    const context = (actor: Actor) => engine.app.inject({
      method: "GET", url: base + "/context/" + note.id, headers: actor.headers
    });
    const privateNote = await context(owner);
    assert.equal(privateNote.statusCode, 200);
    assert.ok(privateNote.body.includes("Quartz") && !privateNote.body.includes("__lineage"));
    const peerNote = await context(colleague);
    assert.ok([403, 404, 409].includes(peerNote.statusCode) && !peerNote.body.includes("Quartz"));
    await archive(parent.documentId, new Date());
    await checkHidden();
    const withheldNote = await context(owner);
    assert.ok([403, 404, 409].includes(withheldNote.statusCode) && !withheldNote.body.includes("Quartz"));
    assert.equal(await noteCount(), 1);
    console.log("PASS a valid action applied exactly once and its derived note retained private, revocable ancestry");

    // More inaccessible rows than the service's database page size. All share
    // a timestamp to exercise the deterministic secondary sort and cursor.
    const sameTime = new Date();
    await db.socratesAction.createMany({ data: Array.from({ length: 129 }, (_, i) => ({
      projectId, orgId: tenant.id, sessionId: answer.sessionId, proposedByMessageId: answer.messageId,
      createdByUserId: owner.id, createdAt: sameTime, actionType: storedAction.actionType, label: "Hidden batch " + i,
      payloadJson: storedAction.payloadJson as Prisma.InputJsonValue
    })) });
    const batch = await request(owner, firstPage);
    assert.equal(batch.statusCode, 200);
    assert.deepEqual(batch.json().data.map((row: { id: string }) => row.id), [manualId]);
    assert.equal(batch.json().meta.totalCount, 1);
    assert.equal(batch.json().meta.totalPages, 1);
    assert.ok(!batch.body.includes("Hidden batch"));
    console.log("PASS a full hidden database batch did not displace an older visible action");

    // A new question after withdrawal must never receive the stale input from
    // the prior answer, even if its primary document remains active.
    const refreshed = await request(owner, "v1/ask", { question, selectedSources: ["documents"], maxEvidence: 10,
      includeArtifacts: false, includeHistory: false });
    if (refreshed.statusCode === 200) {
      const next = refreshed.json().data as AskResult;
      const nextRow = await db.socratesMessage.findUniqueOrThrow({ where: { id: next.messageId } });
      const authorized = readLineage(nextRow.answerPayloadJson);
      assert.ok(authorized && !authorized.some(pin =>
        pin.id === parent.documentVersionId || pin.id === documents[0].documentVersionId));
      assert.ok(!refreshed.body.includes("Quartz1"));
      assert.equal(next.costEstimate.modelCalls, 0);
      console.log("PASS fresh retrieval excluded the withdrawn parent and the still-present derived file");
    } else {
      assert.equal(refreshed.statusCode, 409);
      assert.equal(refreshed.json().error?.code, "source_access_changed");
      assert.ok(!refreshed.body.includes("Quartz"));
      console.log("PASS fresh retrieval failed closed when a cached dependency was withdrawn");
    }

    const { brainService, projectContextService, documentGenerationService, deepResearchService } = engine.context.services;
    const responsibility = await db.projectResponsibility.create({ data: {
      projectId, orgId: tenant.id, createdByUserId: owner.id, updatedByUserId: owner.id,
      title: "Run the handover", area: "frontend", source: "manual"
    } });
    // The offline provider must be reached, then decline generation, rather
    // than failing eligibility for a new responsibility with null JSON.
    await assert.rejects(documentGenerationService.generateDocument(projectId, owner.id, {
      kind: "prd", template: "basic_mvp", prompt: "Describe the handover process",
      contextIds: ["responsibility:" + responsibility.id], includeCodingHints: true, tone: "plain", rebuildBrain: false
    }), { code: "ai_not_configured" });
    console.log("PASS real manual responsibility authorized through the offline provider boundary");

    // Inject two completed, synthetic research results without contacting
    // any provider. Exercise the actual save, lexical worker, rebuild and
    // authorization paths, including the legacy circular ancestry case.
    const previous = await brainService.generateSourcePackage(projectId, owner.id);
    const actor = { userId: owner.id, orgId: tenant.id };
    const save = async (marker: string, kind: string, id: string) => {
      const __lineage = await sealLineage(db, projectId, owner.id, [{ kind: "project", id: projectId }, { kind, id }]);
      const stats = { totalSources: 1, slackMessages: 0, commits: 0, docs: 1, webSources: 0, duration: "1 s" };
      const run = await db.deepResearchRun.create({ data: {
        projectId, orgId: tenant.id, createdByUserId: owner.id, sourcesJson: ["docs","calendar"],
        researchFocus: marker, outputFormat: "report", status: "completed", progressPercent: 100, statsJson: stats,
        resultsJson: { __lineage, executiveSummary: "Research finding " + marker, stats, sources: [
          { kind: "internal", label: marker, provider: "Orchestra", ref: "E1", href: null }
        ] }
      } });
      const saved = await deepResearchService.addToMemory(projectId, run.id, actor);
      const duplicate = await deepResearchService.addToMemory(projectId, run.id, actor);
      assert.equal(saved.memoryEntryId, duplicate.memoryEntryId);
      return { runId: run.id, entry: saved.memoryEntryId };
    };
    const fresh = await save("Field reference", "document_version", documents[1].documentVersionId);
    const dependent = await save("Former package reference", "artifact", previous.id);
    await drain();
    for (const contextEntryId of [fresh.entry, dependent.entry]) {
      const chunks = await db.projectContextChunk.findMany({ where: { contextEntryId } });
      assert.ok(chunks.length > 0);
      assert.ok(chunks.every(chunk => (chunk.metadataJson as { semanticIndexed?: boolean }).semanticIndexed === false));
      const [{ count }] = await db.$queryRaw<Array<{count: number}>>`SELECT count(embedding)::int AS count
        FROM project_context_chunks WHERE context_entry_id = ${contextEntryId}::uuid`;
      assert.equal(count, 0);
    }
    console.log("PASS idempotent synthetic research saves indexed lexically and stored no synthetic vectors");
    const current = await brainService.generateSourcePackage(projectId);
    const pinsNow = readLineage(current.payloadJson);
    assert.notEqual(current.id, previous.id);
    assert.ok(pinsNow && pinsNow.some(ref => ref.kind === "project_context" && ref.id === fresh.entry));
    assert.ok(!pinsNow.some(ref => ref.id === previous.id || ref.id === dependent.entry));
    const brief = await brainService.generateClarifiedBrief(projectId);
    const accessible = async (kind: string, id: string) => (await authorizeLineage(db, projectId, colleague.id, [[{ kind, id }]]))[0];
    assert.ok(await accessible("artifact", brief.id));
    assert.ok(await accessible("project_context", fresh.entry));
    assert.equal(await accessible("project_context", dependent.entry), false);
    assert.equal((await deepResearchService.getRun(projectId, fresh.runId, actor)).status, "completed");
    await assert.rejects(deepResearchService.getRun(projectId, dependent.runId, actor), { code: "source_access_changed" });
    console.log("PASS rebuilding avoided circular ancestry and retained independent research and the new brief");
    await archive(documents[1].documentId, new Date());
    for (const [kind, id] of [["artifact", brief.id], ["artifact", current.id],
        ["project_context", fresh.entry], ["research", fresh.runId]]) assert.equal(await accessible(kind, id), false);
    await assert.rejects(projectContextService.indexContextEntry(fresh.entry), { code: "source_access_changed" });
    await assert.rejects(deepResearchService.exportReport(projectId, fresh.runId, actor, "pdf"), { code: "source_access_changed" });
    await assert.rejects(deepResearchService.exportReport(projectId, fresh.runId, actor, "markdown"), { code: "source_access_changed" });
    console.log("PASS source withdrawal blocked the report, both export formats, indexed memory, rebuild inputs and derived brief");

    // Keep the prompt small and unrelated to the actual passage. An edit to
    // the generated question must not strip its origin even on the chat path
    // that skips retrieval. Verify the same rule for suggested follow-ups.
    const origin = documents[4];
    const passage = await db.documentSection.findFirstOrThrow({ where: {
      projectId, documentVersionId: origin.documentVersionId, normalizedText: { contains: "Quartz5" }
    } });
    const handoff = { kind: "document", documentId: origin.documentId, versionId: origin.documentVersionId,
      title: "Checkpoint 5", parseRevision: passage.parseRevision, quote: "Quartz5", anchorId: passage.anchorId };
    const proposed = (questionSource: object, sessionId?: string) =>
      request(owner, "v1/ask", { question: "Hello", questionSource, sessionId });
    const beforeHandoff = await db.socratesMessage.count();
    for (const mismatch of [{ title: "Retired" }, { quote: "Quartz6" }, { anchorId: "unknown" },
        { documentId: documents[5].documentId }, { parseRevision: passage.parseRevision + 1 }]) {
      assert.equal((await proposed({ ...handoff, ...mismatch })).statusCode, 409);
    }
    assert.equal((await proposed({ ...handoff, anchorId: undefined })).statusCode, 400);
    assert.equal(await db.socratesMessage.count(), beforeHandoff);
    const handed = await proposed(handoff);
    assert.equal(handed.statusCode, 200);
    const received = handed.json().data as AskResult;
    const suggestion = { kind: "suggestion", messageId: received.messageId };
    assert.equal((await request(colleague, "v1/ask", { question: "Hello", questionSource: suggestion })).statusCode, 409);
    assert.equal((await proposed(suggestion, received.sessionId)).statusCode, 200);
    const historyPath = "sessions/" + received.sessionId + "/messages";
    const turns = await db.socratesMessage.findMany({ where: { sessionId: received.sessionId } });
    assert.equal(turns.length, 4);
    for (const turn of turns) assert.ok(readLineage(turn.answerPayloadJson)?.some(
      pin => pin.kind === "document_passage" && pin.id === passage.id && pin.hash));
    assert.ok((await request(owner, historyPath)).json().data.every((row: { withheld?: boolean }) => !row.withheld));
    await db.documentSection.update({ where: { id: passage.id }, data: { normalizedText: "Replacement" } });
    assert.ok((await request(owner, historyPath)).json().data.every((row: { withheld?: boolean }) => row.withheld));
    await db.documentSection.update({ where: { id: passage.id }, data: { normalizedText: passage.normalizedText } });
    await archive(origin.documentId, new Date());
    const denied = await request(owner, historyPath);
    assert.equal(denied.statusCode, 200);
    assert.equal(denied.json().data.length, 4);
    assert.ok(denied.json().data.every((row: { withheld?: boolean }) => row.withheld));
    assert.doesNotMatch(denied.body, /Quartz5|Hello|__lineage/);
    assert.equal((await proposed(handoff)).statusCode, 409);
    assert.equal((await proposed(suggestion)).statusCode, 409);
    for (const path of ["messages/stream/v1", historyPath + "/stream/v1"]) {
      const stream = await request(owner, path, { question: "Hello", questionSource: handoff });
      assert.match(stream.body, /source_access_changed/);
      assert.match(stream.body, /"status":409/);
      assert.doesNotMatch(stream.body, /event: (message_created|delta|done)|Quartz5/);
    }
    assert.equal(await db.socratesMessage.count(), beforeHandoff + 4);
    assert.equal((await request(owner, "v1/ask", { question: "Hello" })).statusCode, 200);
    console.log("PASS quoted and edited prompts, follow-ups and both streams checked the current passage. Independent typing remained available");

    {
      // Simulate a transcript predating sealed answers. Only the owner's typed
      // question may seed a new chat. Nothing reauthorizes the earlier answer.
      const original = await request(owner, "v1/ask", { question: "Hello" });
      const previous = original.json().data as AskResult;
      const typed = await db.socratesMessage.findFirstOrThrow({ where: { sessionId: previous.sessionId, role: "user" } });
      assert.equal(typed.answerPayloadJson, null);
      await db.socratesMessage.update({ where: { id: previous.messageId }, data: {
        content: "unverified migration text", answerPayloadJson: { answer_md: "unverified migration text" }
      } });
      const previousPath = "sessions/" + previous.sessionId + "/messages";
      const hidden = await request(owner, previousPath);
      assert.equal(hidden.json().data.find((row: { id: string }) => row.id === previous.messageId).withheld, true);
      assert.doesNotMatch(hidden.body, /unverified migration text/);
      const prior = { kind: "prior_question", messageId: typed.id, sessionId: previous.sessionId,
        questionDigest: createHash("sha256").update(typed.content.trim()).digest("hex") };
      const before = await db.socratesMessage.count();
      assert.equal((await proposed({ ...prior, questionDigest: undefined })).statusCode, 400);
      await db.socratesMessage.update({ where: { id: typed.id }, data: { content: "Replaced before submit" } });
      assert.equal((await proposed(prior)).statusCode, 409);
      assert.equal(await db.socratesMessage.count(), before);
      await db.socratesMessage.update({ where: { id: typed.id }, data: { content: typed.content } });
      console.log("PASS stale and missing prior-question digests did not create a new chat");
      const retried = await proposed(prior);
      assert.equal(retried.statusCode, 200, "A fresh chat may refer to the owner's visible typed question");
      const freshChat = retried.json().data as AskResult;
      assert.notEqual(freshChat.sessionId, previous.sessionId);
      const reopened = await db.socratesMessage.findMany({ where: { sessionId: freshChat.sessionId } });
      assert.equal(reopened.length, 2);
      for (const row of reopened) {
        const origins = readLineage(row.answerPayloadJson);
        assert.ok(origins?.some(pin => pin.kind === "socrates_message" && pin.id === typed.id && pin.hash));
        assert.ok(!origins?.some(pin => pin.id === previous.messageId));
      }
      assert.doesNotMatch((await request(owner, previousPath)).body, /unverified migration text/);
      const countAfterReview = await db.socratesMessage.count();
      assert.equal((await request(colleague, "v1/ask", { question: "Hello", questionSource: prior })).statusCode, 409);
      for (const invalid of [
        { ...prior, messageId: previous.messageId },
        { ...prior, sessionId: freshChat.sessionId },
        { ...prior, sessionId: received.sessionId, messageId: turns.find(row => row.role === "user")!.id }
      ]) assert.equal((await proposed(invalid)).statusCode, 409);
      assert.equal(await db.socratesMessage.count(), countAfterReview);
      await db.socratesMessage.update({ where: { id: typed.id }, data: { content: "Changed question" } });
      const revisited = await request(owner, "sessions/" + freshChat.sessionId + "/messages");
      assert.equal(revisited.statusCode, 200);
      assert.equal(revisited.json().data.length, 2);
      assert.ok(revisited.json().data.every((row: { withheld?: boolean }) => row.withheld));
      console.log("PASS independent prior questions start a separate chat, retain the exact parent and leave legacy answers withheld");
    }

    await upload("Desktop-Pilot-Requirements", "# Desktop pilot\n\nThe pilot launch date is 21 October 2026.");
    await drain();
    await checkFirstNavigation(db, engine, projectId, owner);
    await checkV1Waits(db, engine, projectId, owner, documents[2]);
    await checkV1ProposalRefresh(db, engine, projectId, owner, [documents[2].documentVersionId, documents[3].documentVersionId]);

    const anchor = Date.now(), day = 86_400_000;
    const event = (title: string, offset: number) => ({ projectId, orgId:tenant.id, title, createdBy:owner.id,
      startsAt:new Date(anchor + offset * day), eventType:"review" as const, source:"manual" as const });
    const earlierEvent = await db.projectEvent.create({data:event("Pinegrove readiness", -180)});
    const upcoming = await db.projectEvent.create({data:event("Rivermist checkpoint", 2)});
    await db.projectEvent.createMany({data:Array.from({length:80}, (_, i) =>
      event("Unrelated team meeting",i < 40 ? -(i+1) : i * 10))});
    for (const [question, expected] of [
      ["When was the Pinegrove readiness review?",earlierEvent],
      ["When is the next Rivermist checkpoint?",upcoming]
    ] as const) {
      const result = await request(owner, "v1/ask", {question, selectedSources:["timeline"], includeHistory:false, maxEvidence:1});
      assert.equal(result.statusCode,200);
      assert.equal(result.json().data.citations[0]?.refId,expected.id,"The named event should precede unrelated dates");
    }
    console.log("PASS signed timeline search recovered named past and next events among 80 nearer and farther records");
  } finally {
    await engine.close();
  }
}
