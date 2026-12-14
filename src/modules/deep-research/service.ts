import { normalizeDocumentTitle as normalizeResearchTitle, coversRequestedTitles, parseDocumentRequest, requestedTitleMatches } from "../../lib/retrieval/named-documents.js";
import { withAiDispatch } from "../../lib/ai/dispatch.js";
import { authorizeDocumentEvidence, canReadCommunicationChunk, canReadCommunicationMessage,
  readableCommunicationSelect, readableCommunicationSql, readableCommunicationWhere } from "../../lib/retrieval/source-access.js";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, type DeepResearchRun, type PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import type { EmbeddingProvider, GenerationProvider } from "../../lib/ai/provider.js";
import { hasConfiguredGeneration } from "../../lib/ai/configuration.js";
import { aiCostForReservation, estimateAiCost, getModelForTask, pricingFromEnv, type AiLimiter } from "../../lib/ai-ops/index.js";
import { classifyIntent } from "../../lib/retrieval/intent.js";
import { buildRetrievalPlan, domainsFromPlan } from "../../lib/retrieval/planner.js";
import { hybridRetrieveDetailed } from "../../lib/retrieval/hybrid.js";
import { assertResearchDelivery, isWorkerFacade, researchWriter, updateResearchLease,
  withCommittedWorkerRead } from "../../lib/jobs/committed-read.js";
import { sealLineage, unavailableEvidence, withoutLineage, type Lineage } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { assertResearchAccess, assertResearchReader, researchInputs } from "./authority.js";
import { evidencePrefix } from "../../lib/retrieval/evidence-window.js";
import { estimateTokens, type EvidenceCard } from "../../lib/retrieval/evidence-pack.js";
import { buildRecallPreservingWebsearchQuery, lexicalScore } from "../../lib/retrieval/lexical.js";
import type { RetrievalIntent } from "../../lib/retrieval/types.js";
import type { SearchProvider, SearchResult } from "../../lib/search/index.js";
import { JobNames } from "../../lib/jobs/types.js";
import type { JobDispatcher } from "../../lib/jobs/types.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import { enqueueJobInBackground } from "../../lib/jobs/background-dispatch.js";
import { getMvpEnabledCommunicationProviders, isMvpEqualProjectAccessEnabled } from "../../lib/mvp/policy.js";
import { pinTeamAccess } from "../projects/membership-authority.js";
import type { AuditService } from "../audit/service.js";
import type { ProjectService } from "../projects/service.js";
import { buildDeepResearchEvidencePack } from "./evidence.js";
import { presentResearchReport } from "./report-copy.js";
import { renderReportMarkdown, renderReportPdf } from "./report-render.js";
import { numberedRefs, researchAssertions, type ResearchSource } from "./assertions.js";
import { DEEP_RESEARCH_SYSTEM_PROMPT, buildDeepResearchUserPrompt, buildWebQueries, isAcceptedDecision, researchPromptExcerpt } from "./prompts.js";
import {
  deepResearchLlmSchema,
  deepResearchStructuredSchema,
  deepResearchResultsSchema,
  type DeepResearchSource,
  type DeepResearchResults,
  type DeepResearchStats,
  type StartDeepResearchInput
} from "./schemas.js";

type Actor = { userId: string; orgId: string };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const RESEARCH_LEASE_MS = 120_000;
const RESEARCH_HEARTBEAT_MS = 20_000;
const RESEARCH_OUTPUT_LIMIT = 4_000;

function identifyActions(actions: DeepResearchResults["recommendedActions"]) {
  const occurrences = new Map<string, number>();
  return actions.map(action => {
    const identity = JSON.stringify([action.action, action.priority, action.source]);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    return { ...action, id: createHash("sha256").update(JSON.stringify([identity, occurrence])).digest("hex") };
  });
}

export class DeepResearchService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: AppEnv,
    private readonly generationProvider: GenerationProvider,
    private readonly embeddingProvider: EmbeddingProvider,
    private readonly searchProvider: SearchProvider,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly aiLimiter: AiLimiter,
    private readonly jobs: JobDispatcher
  ) {}

  private assertEnabled() {
    if (!this.env.BETA_DEEP_RESEARCH_ENABLED) {
      throw new AppError(403, "Deep Research is disabled", "feature_disabled");
    }
  }

  private researchModel(intent?: RetrievalIntent) {
    return getModelForTask("socrates_answer", { intent, hardQuery: true, artifactGeneration: true }, this.env);
  }

  private hasResearchPricing(webOnly: boolean, focus?: string) {
    if (this.env.RUNTIME_PROFILE === "desktop-local" || !this.env.OPENAI_API_KEY) return true;
    // Probe only the selected rates. The actual request is priced and reserved
    // later, once all prompt lengths are known.
    const model = this.researchModel(focus ? classifyIntent(focus) : undefined);
    return estimateAiCost({
      pricing: pricingFromEnv(this.env), modelTier: model.tier,
      inputTokens: 1, outputTokens: 1, embeddingTokens: webOnly ? 0 : 1
    }).totalCostUsd !== null;
  }

  private webPolicy() {
    if (!this.env.DEEP_RESEARCH_WEB_SEARCH_ENABLED) return { available: false, reason: "disabled" } as const;
    if (this.searchProvider.kind !== "openai") return { available: false, reason: "provider_unavailable" } as const;
    const rate = this.env.DEEP_RESEARCH_WEB_QUERY_RESERVE_USD;
    // The focus changes the public query text, never the number of planned searches.
    const count = buildWebQueries("", this.env.DEEP_RESEARCH_MAX_WEB_QUERIES).length;
    const cap = this.env.DEEP_RESEARCH_MAX_COST_USD;
    if (rate == null || !Number.isFinite(rate) || rate <= 0 || !count || !Number.isFinite(cap) || count * rate > cap) {
      return { available: false, reason: "pricing_unconfigured" } as const;
    }
    return { available: true, reason: null, rate } as const;
  }

  private validateResearchPlan(sources: string[], privacyMode: string, requested: boolean, focus: string, admission = false) {
    const selected = sources.includes("web");
    if (selected !== requested || (selected && privacyMode !== "internal_plus_web")) {
      throw new AppError(400, "Public web search requires explicit consent and the web source.", "deep_research_web_consent_required");
    }
    const webOnly = selected && sources.every(source => source === "web");
    const note = admission ? " No research slot was used." : "";
    if (!this.hasResearchPricing(webOnly, focus)) {
      throw new AppError(503, "AI pricing is incomplete for the selected research sources." + note, "ai_pricing_unconfigured");
    }
    if (!selected) return { webOnly, webRate: 0 };
    const policy = this.webPolicy();
    if (policy.available) return { webOnly, webRate: policy.rate };
    if (policy.reason === "pricing_unconfigured") {
      throw new AppError(409, "Set a web query budget that covers the planned searches within the daily limit, or choose internal sources." + note,
        "deep_research_web_cost_unconfigured");
    }
    throw new AppError(409, "Public web search is unavailable here. Choose internal sources." + note, "deep_research_web_unavailable");
  }

  async getUsage(projectId: string, actor: Actor) {
    this.assertEnabled();
    await this.projectService.ensureProjectAccess(projectId, actor.userId);
    const usage = await this.computeUsage(projectId);
    await assertResearchReader(this.prisma, projectId, actor.userId, actor.orgId);
    return usage;
  }

  private async computeUsage(projectId: string) {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const used = await this.prisma.deepResearchRun.count({
      where: {
        projectId,
        NOT: { status: "failed", startedAt: null },
        createdAt: { gte: monthStart, lt: nextMonth }
      }
    });
    const policy = this.webPolicy();
    const available = policy.available && this.hasResearchPricing(true);
    return {
      used,
      webSearch: { available, reason: available ? null : policy.reason ?? "pricing_unconfigured" },
      limit: this.env.DEEP_RESEARCH_MONTHLY_LIMIT,
      resetLabel: `${MONTHS[nextMonth.getUTCMonth()]} ${nextMonth.getUTCDate()}`
    };
  }

  async startRun(projectId: string, actor: Actor, input: StartDeepResearchInput) {
    this.assertEnabled();
    await this.projectService.ensureProjectAccess(projectId, actor.userId);

    const { webOnly } = this.validateResearchPlan(input.sources, input.privacyMode, input.webSearchEnabled, input.researchFocus, true);
    if (this.env.RUNTIME_PROFILE === 'desktop-local' && !hasConfiguredGeneration(this.env)) throw new AppError(409, 'Configure desktop AI before starting research. No run was created or charged. Offline document reading and search remain available.', 'ai_not_configured');
    if (!webOnly && this.env.RUNTIME_PROFILE === "desktop-local" && this.embeddingProvider.unavailable) {
      throw new AppError(409, "Deep Research needs an active embedding index. Check AI and indexing in Settings, then try again. No research slot was used.", "research_embeddings_required");
    }

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const resetLabel = `${MONTHS[nextMonth.getUTCMonth()]} ${nextMonth.getUTCDate()}`;
    const run = await this.prisma.$transaction(async (tx) => {
      // Serialize quota allocation per project/month so concurrent requests cannot
      // both observe the same remaining slot.
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`deep-research:${projectId}:${monthStart.toISOString()}`}, 0))`);
      await assertResearchReader(tx, projectId, actor.userId, actor.orgId);
      const used = await tx.deepResearchRun.count({
        where: { projectId, NOT: { status: "failed", startedAt: null }, createdAt: { gte: monthStart, lt: nextMonth } }
      });
      if (used >= this.env.DEEP_RESEARCH_MONTHLY_LIMIT) {
        throw new AppError(429, "Monthly Deep Research limit reached", "deep_research_limit_reached", { resetLabel });
      }
      const created = await tx.deepResearchRun.create({
        data: {
          orgId: actor.orgId,
          projectId,
          createdByUserId: actor.userId,
          researchFocus: input.researchFocus,
          sourcesJson: input.sources as Prisma.InputJsonValue,
          outputFormat: input.outputFormat,
          privacyMode: input.privacyMode,
          webSearchRequested: input.webSearchEnabled,
          status: "queued",
          progressPercent: 0,
          progressStage: "queued"
        }
      });
      await this.audit("deep_research.run_started", projectId, actor.orgId, actor.userId, { runId: created.id }, tx);
      // Both the insert and its receipt can block. Revocation during either
      // wait must roll back the slot, receipt and run before any dispatch.
      await pinTeamAccess(tx, projectId, actor.userId, "internal", actor.orgId);
      return created;
    }, { isolationLevel: "ReadCommitted" });

    enqueueJobInBackground(
      this.prisma,
      this.jobs,
      JobNames.deepResearchRun,
      { projectId, runId: run.id, actorUserId: actor.userId },
      jobKeys.deepResearchRun(projectId, run.id),
      () => this.prisma.deepResearchRun.updateMany({
        where: { id: run.id, projectId, status: "queued" },
        data: { status: "failed", progressStage: "failed", errorMessage: "Research could not be queued. Start research again; this attempt does not use your quota.", completedAt: new Date() }
      })
    );

    return this.toDto(run);
  }

  async getRun(projectId: string, runId: string, actor: Actor) {
    this.assertEnabled();
    await this.projectService.ensureProjectAccess(projectId, actor.userId);
    let run = await this.loadRun(projectId, runId, actor);
    if (run.status === "running" && run.leaseExpiresAt && run.leaseExpiresAt.getTime() <= Date.now()) {
      await this.failExpiredRun(projectId, runId);
      run = await this.loadRun(projectId, runId, actor);
    }
    // Also covers an API crash between committing the run and dispatching it.
    // CAS cannot clobber a worker that already claimed the run.
    if (run.status === "queued" && Date.now() - run.createdAt.getTime() > 5 * 60_000) {
      await this.prisma.deepResearchRun.updateMany({ where: { id: runId, projectId, status: "queued" }, data: {
        status: "failed", progressStage: "failed", completedAt: new Date(), errorMessage: "Research did not start within five minutes. Start research again; this attempt does not use your quota."
      } });
      run = await this.loadRun(projectId, runId, actor);
    }
    return this.presentRun(run, actor);
  }

  async cancelRun(projectId: string, runId: string, actor: Actor) {
    this.assertEnabled();
    await this.projectService.ensureProjectAccess(projectId, actor.userId);
    const run = await this.prisma.$transaction(async tx => {
      const target = { id: runId, projectId, orgId: actor.orgId, createdByUserId: actor.userId };
      const stopped = await tx.deepResearchRun.updateMany({
        where: { ...target, status: { in: ["queued", "running"] } },
        data: { status: "failed", progressStage: "cancelled", completedAt: new Date(),
          leaseOwnerToken: null, leaseExpiresAt: null,
          errorMessage: "Research cancelled. Requests already sent to a provider may still finish and incur charges." }
      });
      // A terminal winner is authoritative. Even for completed reports the
      // stop command never grants another project member the creator's rights.
      const current = await tx.deepResearchRun.findUnique({ where: target });
      if (!current) throw new AppError(404, "Deep Research run not found", "deep_research_not_found");
      if (stopped.count === 1) {
        await this.audit("deep_research.run_cancelled", projectId, actor.orgId, actor.userId, { runId }, tx);
        if (this.env.QUEUE_MODE === "postgres") {
          // Do not wait on a running delivery. It holds its queue lock while
          // awaiting the provider and will observe the cancelled domain row.
          await tx.$executeRaw`WITH pending AS (
            SELECT id FROM desktop_jobs WHERE name = 'deep_research_run' AND status = 'queued'
              AND idempotency_key = ${jobKeys.deepResearchRun(projectId, runId)}
              AND payload->>'projectId' = ${projectId} AND payload->>'runId' = ${runId}
              AND payload->>'actorUserId' = ${actor.userId} FOR UPDATE SKIP LOCKED
          ) UPDATE desktop_jobs SET status = 'cancelled', fence = fence + 1, updated_at = clock_timestamp()
            FROM pending WHERE desktop_jobs.id = pending.id`;
        }
      }
      await pinTeamAccess(tx, projectId, actor.userId, "internal", actor.orgId);
      return current;
    }, { isolationLevel: "ReadCommitted" });
    return this.presentRun(run, actor);
  }

  private async presentRun(run: DeepResearchRun, actor: Actor) {
    const { projectId, id: runId } = run;
    if (run.status === "completed") await assertResearchAccess(this.prisma, run, actor.userId);
    else await assertResearchReader(this.prisma, projectId, actor.userId, actor.orgId);
    const dto = this.toDto(run);
    if (!dto.results) return dto;
    if (!dto.results.recommendedActions.length) return { ...dto, results: presentResearchReport(dto.results) };
    const done = await this.prisma.deepResearchActionCompletion.findMany({
      where: { runId, userId: actor.userId }, select: { actionId: true }
    });
    await assertResearchAccess(this.prisma, run, actor.userId);
    const completed = new Set(done.map(item => item.actionId));
    return { ...dto, results: presentResearchReport({ ...dto.results,
      recommendedActions: identifyActions(dto.results.recommendedActions).map(action => ({ ...action, completed: completed.has(action.id) })) }) };
  }

  private async readCompletedRun(projectId: string, runId: string, actor: Actor) {
    this.assertEnabled();
    await this.projectService.ensureProjectAccess(projectId, actor.userId);
    const run = await this.loadRun(projectId, runId, actor);
    if (run.status !== "completed" || !run.resultsJson) throw new AppError(409, "Deep Research run is not complete", "deep_research_not_complete");
    const refs = await assertResearchAccess(this.prisma, run, actor.userId);
    return { run, refs, results: deepResearchResultsSchema.parse(withoutLineage(run.resultsJson)) };
  }

  async setActionCompletion(projectId: string, runId: string, actor: Actor, actionId: string, completed: boolean) {
    const { results, run } = await this.readCompletedRun(projectId, runId, actor);
    if (!identifyActions(results.recommendedActions).some(action => action.id === actionId)) {
      throw new AppError(404, "Recommendation is not part of this report", "deep_research_action_not_found");
    }
    const key = { runId, userId: actor.userId, actionId };
    await this.prisma.$transaction(async tx => {
      if (completed) await tx.deepResearchActionCompletion.upsert({
        where: { runId_userId_actionId: key }, create: key, update: {}
      });
      else await tx.deepResearchActionCompletion.deleteMany({ where: key });
      await assertResearchAccess(tx, run, actor.userId, "internal");
    }, { isolationLevel: "ReadCommitted" });
    return { actionId, completed };
  }

  async getSourcePreview(projectId: string, runId: string, actor: Actor, sourceRef: string) {
    const { results, refs, run } = await this.readCompletedRun(projectId, runId, actor);
    const cited = results.sources.find(source => source.ref === sourceRef || source.refs?.includes(sourceRef));
    const target = cited?.target;
    if (target) {
      const kind = target.kind === "brain_version" ? "artifact" : target.kind === "github_record" ? "github_evidence" : target.kind;
      if (!refs.some(ref => ref.kind === kind && ref.id === target.id)) throw unavailableEvidence();
    }
    let text: string | null | undefined, detail: string | undefined;
    if (target?.kind === "message") {
      const message = await this.prisma.communicationMessage.findFirst({
        where: { ...readableCommunicationWhere(projectId), id: target.id },
        select: { ...readableCommunicationSelect, bodyText: true, senderLabel: true, sentAt: true }
      });
      if (!message || !canReadCommunicationMessage(message)) throw unavailableEvidence();
      text = message.bodyText;
      detail = `${message.senderLabel} · ${message.sentAt.toISOString()}`;
    } else if (target?.kind === "brain_node") {
      const node = await this.prisma.brainNode.findFirst({ where: { id: target.id, projectId }, select: { title: true, summary: true } });
      text = node?.summary;
      detail = node?.title;
    } else if (target?.kind === "brain_version") {
      const version = await this.prisma.artifactVersion.findFirst({
        where: { id: target.id, projectId, artifactType: "product_brain" },
        select: { versionNumber: true }
      });
      if (version) { text = cited?.excerpt; detail = `Product Brain version ${version.versionNumber}`; }
    } else if (target?.kind === "decision_record") {
      const decision = await this.prisma.decisionRecord.findFirst({
        where: { id: target.id, projectId, status: "accepted", acceptedBy: { not: null }, acceptedAt: { not: null } },
        select: { statement: true, acceptedAt: true }
      });
      text = decision?.statement;
      if (decision?.acceptedAt) detail = `Recorded acceptance · ${decision.acceptedAt.toISOString()}`;
    } else if (target?.kind === "github_record") {
      const evidence = await this.prisma.gitHubEngineeringEvidence.findFirst({
        where: { id: target.id, projectId, orgId: actor.orgId, evidenceStatus: "active",
          repositoryLink: { status: "active", archivedAt: null },
          repository: { status: "active", archivedAt: null }, installation: { status: "active", archivedAt: null } },
        select: { title: true, summary: true, sha: true }
      });
      text = evidence?.summary || evidence?.title;
      detail = evidence?.sha ?? undefined;
    }
    if (!cited || !text) throw new AppError(404, "The cited source is no longer available in this workspace.", "deep_research_source_unavailable");
    await assertResearchAccess(this.prisma, run, actor.userId);
    return { title: cited.label, detail: detail ?? null, text: text.slice(0, 6000) };
  }

  async runResearchJob(projectId: string, runId: string, actorUserId: string | null) {
    const writer = researchWriter(this.prisma);
    const deliveryLease = await assertResearchDelivery(this.prisma, projectId, runId);
    let run = await writer.deepResearchRun.findUnique({ where: { id: runId } });
    if (!run || run.projectId !== projectId) return;
    if (run.status === "running") {
      await this.failExpiredRun(projectId, runId);
      run = await writer.deepResearchRun.findUnique({ where: { id: runId } });
      if (!run || run.projectId !== projectId) return;
      // A duplicate/retry is not successful work while another owner is active.
      // Legacy unleased runs also require explicit reconciliation, not an age reset.
      if (run.status === "running") throw new Error("Deep Research is still running under another active owner");
    }
    if (run.status !== "queued") return;
    if (actorUserId && actorUserId !== run.createdByUserId) throw unavailableEvidence();
    const creator = run.createdByUserId;
    const identity = { id: runId, projectId, orgId: run.orgId, createdByUserId: creator };
    // Worker configuration can differ from admission or change across a restart.
    // Reject before claiming the run so an unstarted failure releases its slot.
    const sources = Array.isArray(run.sourcesJson) ? run.sourcesJson.filter((source): source is string => typeof source === "string") : [];
    let plan: { webRate: number; webOnly: boolean };
    try {
      plan = this.validateResearchPlan(sources, run.privacyMode, run.webSearchRequested, run.researchFocus);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      await writer.deepResearchRun.updateMany({
        where: { ...identity, status: "queued" },
        data: { status: "failed", progressStage: "failed", completedAt: new Date(),
          errorMessage: error.message, ...(error.code === "ai_pricing_unconfigured" ? {} : { statsJson: { webSearchStatus: "failed" } }) }
      });
      return;
    }
    const { webRate, webOnly } = plan;
    const wantWeb = webRate > 0;
    const webConsent = wantWeb ? {
      webSearchRequested: true, privacyMode: "internal_plus_web",
      researchFocus: run.researchFocus, sourcesJson: { equals: sources }
    } : {};
    if (!webOnly && this.env.RUNTIME_PROFILE === "desktop-local" && this.embeddingProvider.unavailable) {
      await writer.deepResearchRun.updateMany({
        where: { ...identity, status: "queued", startedAt: null },
        data: { status: "failed", progressStage: "failed", completedAt: new Date(),
          errorMessage: "Deep Research needs an active embedding index. Check AI and indexing in Settings, then try again. No research slot was used." }
      });
      return;
    }

    const ownerToken = deliveryLease ?? randomUUID();
    const claimed = await updateResearchLease(this.prisma, projectId, runId, tx => tx.deepResearchRun.updateMany({
      where: { ...identity, status: "queued" },
      data: { status: "running", startedAt: run.startedAt ?? new Date(), progressPercent: 10, progressStage: "retrieving_evidence",
        leaseOwnerToken: ownerToken, leaseExpiresAt: new Date(Date.now() + RESEARCH_LEASE_MS) }
    }));
    if (claimed.count !== 1) {
      const current = await writer.deepResearchRun.findUnique({ where: { id: runId } });
      if (current?.status === "running") throw new Error("Deep Research is already running under another active owner");
      return;
    }
    const startedAtMs = (run.startedAt ?? new Date()).getTime();
    let leaseLost = false;
    const assertOwner = async () => {
      await assertResearchDelivery(this.prisma, projectId, runId);
      const owner = await writer.deepResearchRun.findFirst({
        where: { ...identity, ...webConsent, ...this.ownedRun(runId, ownerToken) }, select: { leaseExpiresAt: true }
      });
      if (leaseLost || !owner?.leaseExpiresAt || owner.leaseExpiresAt.getTime() <= Date.now()) throw unavailableEvidence();
    };
    const reserve = async (addCostUsd: number) => {
      await assertOwner();
      const decision = await this.aiLimiter.checkDailyCost({
        key: `deep_research:project:${projectId}`, maxDailyCostUsd: this.env.DEEP_RESEARCH_MAX_COST_USD, addCostUsd
      });
      if (decision?.allowed !== true) {
        throw new AppError(429, "Deep Research cost budget exceeded", "deep_research_cost_exceeded");
      }
    };
    let estimatedCostUsd = 0;
    let knownCost = true;
    const reserveEstimate = async (estimate: ReturnType<typeof estimateAiCost>) => {
      await reserve(aiCostForReservation(estimate, this.env));
      if (estimate.totalCostUsd === null) knownCost = false;
      else estimatedCostUsd += estimate.totalCostUsd;
    };
    const renew = (change: { progressPercent?: number; progressStage?: string }) =>
      updateResearchLease(this.prisma, projectId, runId, async tx => {
        if (!await this.lockOwnedRun(tx, projectId, runId, ownerToken)) return { count: 0 };
        return tx.deepResearchRun.updateMany({
          where: { ...identity, ...this.ownedRun(runId, ownerToken) },
          data: { ...change, leaseExpiresAt: new Date(Date.now() + RESEARCH_LEASE_MS) }
        });
      });
    let heartbeatPending: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (heartbeatPending || leaseLost) return;
      heartbeatPending = renew({}).then(({ count }) => { if (count !== 1) leaseLost = true; })
        .catch(() => { leaseLost = true; })
        .finally(() => { heartbeatPending = null; });
    }, RESEARCH_HEARTBEAT_MS);
    heartbeat.unref();
    const progress = async (percent: number, stage: string) => {
      if (leaseLost) throw new Error("Deep Research worker ownership was lost; start research again");
      const written = await renew({ progressPercent: percent, progressStage: stage });
      if (written.count !== 1) throw unavailableEvidence();
    };
    const stopHeartbeat = async () => {
      clearInterval(heartbeat);
      if (heartbeatPending) await heartbeatPending;
    };
    let publishing = false;

    try {
      const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId } });
      if (project.orgId !== run.orgId || !creator) throw unavailableEvidence();
      const scope = await sealLineage(this.prisma, projectId, creator, [{ kind: "project", id: projectId }]);
      const focus = run.researchFocus;

      // 1-3. internal evidence retrieval (reuse Socrates pipeline)
      const intent = classifyIntent(focus);
      const retrievalPlan = buildRetrievalPlan({
        intent,
        pageContext: "dashboard_general",
        selectedRefType: null,
        selectedRefId: null,
        viewerState: null,
        isClientContext: false,
        retrievalTopK: this.env.SOCRATES_RETRIEVAL_TOP_K,
        rerankTopK: this.env.SOCRATES_RERANK_TOP_K
      });
      const domains = domainsFromPlan(retrievalPlan);
      // The desktop worker reuses its original Serializable snapshot for nested
      // transactions. A separate committed read must authorize each disclosure.
      const recheck = async (pinned: Lineage) => {
        await withCommittedWorkerRead(this.prisma, fresh => sealLineage(fresh, projectId, creator, pinned.refs));
        // Check the run after slow source resolution, including every adapter
        // retry. A stop does not recall requests the provider already received.
        await assertOwner();
      };
      const model = this.researchModel(intent);
      const pricing = pricingFromEnv(this.env);
      // Web-only research neither sends an embedding request nor reads internal excerpts.
      // A reservation remains consumed if a later stage fails. Each request
      // rechecks authority *after* waiting on the project-wide limiter.
      let queryEmbedding: number[] = [];
      if (!webOnly) {
        await reserveEstimate(estimateAiCost({ pricing, modelTier: model.tier, inputTokens: 0, outputTokens: 0,
          embeddingTokens: estimateTokens(focus) }));
        await recheck(scope);
        queryEmbedding = await withAiDispatch(() => recheck(scope), () => this.embeddingProvider.embedText(focus));
      }
      // Read the selected excerpts and their transitive revisions from one
      // snapshot. No provider request runs in this read transaction.
      const selectedSources = new Set(sources);
      const { cards, lineage } = webOnly ? { cards: [], lineage: scope } : await this.prisma.$transaction(async tx => {
        const db = tx as PrismaClient;
        const retrieval = await hybridRetrieveDetailed(db, this.embeddingProvider, project.orgId, {
          projectId,
          actorUserId: creator,
          pageContext: "dashboard_general",
          query: focus,
          queryEmbedding,
          intent,
          domains,
          topK: this.env.SOCRATES_RETRIEVAL_TOP_K,
          minScore: this.env.RETRIEVAL_MIN_SCORE,
          isClientContext: false,
          acceptedTruthBoost: this.env.RETRIEVAL_ACCEPTED_TRUTH_BOOST,
          docWeight: this.env.RETRIEVAL_DOC_WEIGHT,
          commWeight: this.env.RETRIEVAL_COMM_WEIGHT,
          plan: retrievalPlan
        });
        assertDeepResearchRetrievalAvailable(retrieval);
        const pack = buildDeepResearchEvidencePack({
          candidates: retrieval.candidates,
          userQuery: focus,
          recentHistory: [],
          intent: intent as RetrievalIntent,
          isClientContext: false,
          budget: {
            maxContextTokens: this.env.SOCRATES_MAX_CONTEXT_TOKENS,
            maxHistoryTurns: 0,
            rerankTopK: this.env.SOCRATES_RERANK_TOP_K,
            maxEvidenceItems: this.env.SOCRATES_MAX_EVIDENCE_ITEMS,
            maxEvidenceExcerptChars: this.env.SOCRATES_MAX_EVIDENCE_EXCERPT_CHARS,
            maxSameSourceItems: this.env.SOCRATES_MAX_SAME_SOURCE_ITEMS,
            maxOutputTokens: this.env.SOCRATES_MAX_OUTPUT_TOKENS
          }
        });
        const requestedDocuments = new Set<string>();
        const explicitSourceCards = await collectExplicitDeepResearchSourceCards(
          db, this.env, projectId, focus, selectedSources, requestedDocuments
        );
        const originalBaseCards = await filterDeepResearchOriginalDocumentCards(
          db, projectId, filterCardsBySources(pack.evidenceCards, selectedSources)
        );
        const cards = mergeDeepResearchCards(
          originalBaseCards,
          explicitSourceCards,
          Math.max(this.env.SOCRATES_MAX_EVIDENCE_ITEMS, Math.min(16, selectedSources.size * 3)),
          focus, requestedDocuments
        );
        assertDeepResearchDocumentEvidence(cards, selectedSources, requestedDocuments);
        const lineage = await sealLineage(tx, projectId, creator, [...scope.refs, ...researchInputs(cards, retrieval.candidates)]);
        return { cards, lineage };
      }, { isolationLevel: "RepeatableRead", timeout: 30_000 });
      await progress(40, "evidence_ready");

      // 5. optional public web search (focus-derived queries only)
      let webResults: SearchResult[] = [];
      if (wantWeb) {
        await progress(50, "searching_public_web");
        const queries = buildWebQueries(focus, this.env.DEEP_RESEARCH_MAX_WEB_QUERIES);
        const authorizeSearch = async () => {
          await recheck(lineage);
          if (this.validateResearchPlan(sources, run.privacyMode, run.webSearchRequested, focus).webRate !== webRate) {
            throw new AppError(409, "Web search pricing changed. Start research again.", "deep_research_web_cost_unconfigured");
          }
        };
        // Hold the full budget even on failure. A successful search may fill
        // the result limit early, so only count attempts for the run estimate.
        const planned = queries.length;
        await reserve(planned * webRate);
        await authorizeSearch();
        let attempts = 0;
        const onAttempt = () => {
          if (attempts >= planned) throw new Error("Web query exceeds its reservation");
          attempts++;
        };
        try {
          webResults = await this.searchProvider.search(queries, this.env.DEEP_RESEARCH_MAX_WEB_QUERIES * 3, authorizeSearch, onAttempt);
          if (!attempts) knownCost = false;
          else estimatedCostUsd += attempts * webRate;
        } catch (error) {
          if (error instanceof AppError && error.code === "source_access_changed") throw error;
          throw new AppError(503, "Public web search failed. Retry or choose internal sources.", "deep_research_web_failed");
        }
      }
      await progress(65, "preparing_synthesis");

      let llm: ReturnType<typeof deepResearchLlmSchema.parse>;
      if (webOnly && !webResults.length) {
        // There is nothing to synthesize. The grounding step supplies the empty report.
        llm = { executiveSummary: "", findings: [], marketContext: [], expansionOpportunities: [], recommendedActions: [] };
      } else {
        // 6. cost estimate + guard
        const prompt = buildDeepResearchUserPrompt({
          researchFocus: focus,
          outputFormat: run.outputFormat as StartDeepResearchInput["outputFormat"],
          sources: sources as StartDeepResearchInput["sources"],
          evidenceCards: cards,
          webResults
        });
        const inputTokens = estimateTokens(DEEP_RESEARCH_SYSTEM_PROMPT) + estimateTokens(prompt) +
          estimateTokens("\n\nReturn the result as valid JSON.");
        const cost = estimateAiCost({ pricing, modelTier: model.tier, inputTokens, outputTokens: RESEARCH_OUTPUT_LIMIT });
        await reserveEstimate(cost);

        // 7. synthesis
        await progress(75, "synthesizing_report");
        await recheck(lineage);
        llm = await withAiDispatch(() => recheck(lineage), () =>
          this.generationProvider.generateObject({
            systemPrompt: DEEP_RESEARCH_SYSTEM_PROMPT,
            prompt,
            schema: this.env.RUNTIME_PROFILE === 'desktop-local' ? deepResearchStructuredSchema : deepResearchLlmSchema,
            model: model.model,
            maxOutputTokens: RESEARCH_OUTPUT_LIMIT,
            timeoutMs: 60_000,
            task: "socrates_answer",
            fallback: () => { throw new AppError(503, "Research synthesis was unavailable or returned an invalid report. Start research again; this is not evidence that your sources contain no answers.", "deep_research_synthesis_unavailable"); }
          }));
      }

      const stats = computeStats(cards, webResults, startedAtMs);
      const sourceItems = buildDeepResearchSources(cards, webResults);
      const grounded = groundDeepResearchOutput(llm, cards, webResults);
      const results: DeepResearchResults = deepResearchResultsSchema.parse({
        ...grounded,
        marketContext: wantWeb ? grounded.marketContext : [],
        stats,
        sources: sourceItems
      });

      // Never wait on our own heartbeat while holding the terminal row lock.
      await stopHeartbeat();
      await writer.$transaction(async tx => {
        const expiresAt = await this.lockOwnedRun(tx, projectId, runId, ownerToken);
        if (!expiresAt) {
          await this.failExpiredRun(projectId, runId, tx, ownerToken);
          return;
        }
        await assertResearchDelivery(this.prisma, projectId, runId);
        await sealLineage(tx, projectId, creator, lineage.refs);
        if (leaseLost) throw unavailableEvidence();
        const completed = await tx.deepResearchRun.updateMany({
          where: { ...this.ownedRun(runId, ownerToken), ...webConsent, projectId, orgId: project.orgId, createdByUserId: creator },
          data: {
            status: "completed",
            progressPercent: 100,
            progressStage: "completed",
            resultsJson: { ...results, __lineage: lineage } as Prisma.InputJsonValue,
            statsJson: { ...stats, ...(wantWeb ? { webSearchStatus: webResults.length ? "used" : "no_results" } : {}) },
            webSearchUsed: webResults.length > 0,
            estimatedCostUsd: knownCost ? estimatedCostUsd : null,
            completedAt: new Date(),
            leaseOwnerToken: null,
            leaseExpiresAt: null
          }
        });
        if (completed.count !== 1) return;
        publishing = true;
        await this.audit("deep_research.run_completed", projectId, project.orgId, actorUserId, {
          runId, findings: results.findings.length, webSearchUsed: webResults.length > 0
        }, tx);
        await sealLineage(tx, projectId, creator, lineage.refs);
        if (expiresAt.getTime() <= Date.now()) throw unavailableEvidence();
      }, { isolationLevel: "ReadCommitted" });
    } catch (error) {
      await stopHeartbeat();
      // On desktop the enclosing delivery owns rollback. Never swallow an
      // error after staging a result or it could be acknowledged as complete.
      if (publishing && isWorkerFacade(this.prisma)) throw error;
      const webFailed = error instanceof AppError && ["deep_research_web_failed", "deep_research_web_unavailable",
        "deep_research_web_cost_unconfigured", "deep_research_web_consent_required"].includes(error.code);
      const message = error instanceof AppError && error.code === "deep_research_named_coverage_incomplete"
        ? incompleteNamedCoverage
        : error instanceof AppError && error.code === "source_access_changed"
        ? "A source or permission changed during research. Refresh and start research again."
        : error instanceof AppError && (error.code === "deep_research_cost_exceeded" || webFailed)
          ? error.message : "Research could not finish. Check your sources and provider settings, then try again.";
      await writer.$transaction(async tx => {
        if (!await this.lockOwnedRun(tx, projectId, runId, ownerToken)) {
          await this.failExpiredRun(projectId, runId, tx, ownerToken);
          return;
        }
        const failed = await tx.deepResearchRun.updateMany({
          where: { ...identity, ...this.ownedRun(runId, ownerToken) },
          data: { status: "failed", progressPercent: 100, progressStage: "failed", errorMessage: message, completedAt: new Date(),
            ...(webFailed ? { statsJson: { webSearchStatus: "failed" } } : {}),
            leaseOwnerToken: null, leaseExpiresAt: null }
        });
        if (failed.count === 1) await this.audit("deep_research.run_failed", projectId, identity.orgId, actorUserId,
          { runId, error: message }, tx);
      }, { isolationLevel: "ReadCommitted" });
      // swallow: failure is terminal for this run (avoids re-running expensive LLM on retry)
    } finally {
      await stopHeartbeat();
    }
  }

  async addToMemory(projectId: string, runId: string, actor: Actor) {
    this.assertEnabled();
    await this.projectService.ensureProjectMemberCanManageTeamContext(projectId, actor.userId);
    const { run, results } = await this.readCompletedRun(projectId, runId, actor);
    const markdown = renderReportMarkdown(run.researchFocus, results);
    const title = `Deep Research — ${run.researchFocus}`.slice(0, 200);
    const bodyHash = createHash("sha256").update(markdown).digest("hex");

    const entry = await this.prisma.$transaction(async tx => {
      const __lineage = await sealLineage(tx, projectId, actor.userId, [
        { kind: "research", id: runId, hash: lineageDigest(run.resultsJson) }
      ]);
      const saved = await tx.projectContextEntry.upsert({
        where: { deepResearchRunId: runId },
        update: {},
        create: {
          orgId: run.orgId,
          projectId,
          deepResearchRunId: runId,
          lineageJson: { __lineage },
          type: "manual_note",
          title,
          body: markdown,
          participantsJson: [] as Prisma.InputJsonValue,
          tagsJson: ["deep-research"] as Prisma.InputJsonValue,
          importance: "normal",
          source: "generated",
          status: "active",
          bodyHash,
          createdByUserId: actor.userId,
          updatedByUserId: actor.userId
        }
      });
      if (saved.projectId !== projectId || saved.orgId !== actor.orgId || saved.status !== "active" ||
          saved.deepResearchRunId !== runId || saved.deletedAt) throw unavailableEvidence();
      await this.audit("deep_research.added_to_memory", projectId, run.orgId, actor.userId, {
        runId, contextEntryId: saved.id
      }, tx);
      await sealLineage(tx, projectId, actor.userId, [{ kind: "project_context", id: saved.id, hash: saved.bodyHash }]);
      await assertResearchAccess(tx, run, actor.userId, isMvpEqualProjectAccessEnabled(this.env) ? "internal" : "manager");
      return saved;
    }, { isolationLevel: "ReadCommitted" });

    await this.jobs.enqueue(
      JobNames.indexProjectContextEntry,
      { contextId: entry.id },
      jobKeys.indexProjectContextEntry(entry.id, entry.bodyHash)
    );

    return {
      success: true,
      memoryEntryId: entry.id,
      createdAt: entry.createdAt.toISOString(),
      destination: {
        type: "project_context",
        route: `/memory/context/${entry.id}`,
        apiPath: `/v1/projects/${projectId}/context/${entry.id}`
      }
    };
  }

  async exportReport(projectId: string, runId: string, actor: Actor, format: "pdf" | "markdown") {
    const { run, results } = await this.readCompletedRun(projectId, runId, actor);
    const safeName = run.researchFocus.replace(/[^a-z0-9]+/gi, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "report";
    if (format === "markdown") {
      return {
        format: "markdown" as const,
        filename: `deep-research-${safeName}.md`,
        contentType: "text/markdown; charset=utf-8",
        body: renderReportMarkdown(run.researchFocus, results)
      };
    }
    const pdf = await renderReportPdf(run.researchFocus, results);
    await assertResearchAccess(this.prisma, run, actor.userId);
    return {
      format: "pdf" as const,
      filename: `deep-research-${safeName}.pdf`,
      contentType: "application/pdf",
      body: pdf
    };
  }

  private async loadRun(projectId: string, runId: string, actor: Actor) {
    const run = await this.prisma.deepResearchRun.findUnique({ where: { id: runId } });
    if (!run || run.projectId !== projectId || run.orgId !== actor.orgId ||
        (run.status !== "completed" && run.createdByUserId !== actor.userId)) {
      throw new AppError(404, "Deep Research run not found", "deep_research_not_found");
    }
    return run;
  }

  private toDto(run: {
    id: string;
    projectId: string;
    status: string;
    researchFocus: string;
    resultsJson: unknown;
    errorMessage: string | null;
    sourcesJson: unknown;
    outputFormat: string;
    privacyMode: string;
    webSearchRequested: boolean;
    webSearchUsed: boolean;
    statsJson: Prisma.JsonValue;
    progressPercent: number;
    progressStage: string;
    createdAt: Date;
    completedAt: Date | null;
  }) {
    // Older runs could silently skip the search. Never infer a zero-result search from a legacy flag.
    const stats = run.statsJson;
    const outcome = stats && typeof stats === "object" && !Array.isArray(stats) ? stats.webSearchStatus : null;
    const webSearchStatus = !run.webSearchRequested ? "not_requested"
      : run.status === "failed" && outcome === "failed" ? "failed"
      : run.status === "completed" && outcome === (run.webSearchUsed ? "used" : "no_results") ? outcome : null;
    return {
      id: run.id,
      projectId: run.projectId,
      status: run.status,
      researchFocus: run.researchFocus,
      sources: Array.isArray(run.sourcesJson) ? run.sourcesJson : [],
      outputFormat: run.outputFormat,
      privacyMode: run.privacyMode,
      webSearchRequested: run.webSearchRequested,
      webSearchUsed: run.webSearchUsed,
      webSearchStatus,
      progress: { percent: run.progressPercent, stage: run.progressStage },
      results: run.status === "completed" && run.resultsJson ? deepResearchResultsSchema.parse(withoutLineage(run.resultsJson)) : null,
      error: run.errorMessage ?? null,
      createdAt: run.createdAt.toISOString(),
      completedAt: run.completedAt ? run.completedAt.toISOString() : null
    };
  }

  private ownedRun(runId: string, ownerToken: string) {
    return { id: runId, status: "running" as const, leaseOwnerToken: ownerToken, leaseExpiresAt: { gt: new Date() } };
  }

  private async failExpiredRun(projectId: string, runId: string,
    tx: Prisma.TransactionClient = researchWriter(this.prisma), leaseOwnerToken?: string) {
    return tx.deepResearchRun.updateMany({
      where: { id: runId, projectId, status: "running", leaseOwnerToken, leaseExpiresAt: { lte: new Date() } },
      data: { status: "failed", progressStage: "failed", completedAt: new Date(), leaseOwnerToken: null, leaseExpiresAt: null,
        errorMessage: "Research was interrupted because its worker stopped renewing ownership. Start research again." }
    });
  }

  private async lockOwnedRun(tx: Pick<Prisma.TransactionClient, "$queryRaw">, projectId: string, runId: string, ownerToken: string) {
    const [owner] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT lease_expires_at AS "expiresAt" FROM deep_research_runs
      WHERE id=${runId}::uuid AND project_id=${projectId}::uuid AND status='running'
        AND lease_owner_token=${ownerToken}::uuid AND lease_expires_at > clock_timestamp() FOR NO KEY UPDATE`;
    // The row may have been unchanged but locked until after its deadline.
    return owner?.expiresAt && owner.expiresAt.getTime() > Date.now() ? owner.expiresAt : null;
  }

  private async audit(
    eventType: string,
    projectId: string,
    orgId: string,
    actorUserId: string | null,
    payload: Record<string, unknown>,
    tx?: Prisma.TransactionClient
  ) {
    const event = {
      orgId,
      projectId,
      actorUserId: actorUserId ?? null,
      eventType,
      entityType: "deep_research_run",
      payload
    };
    if (tx) await this.auditService.recordWithClient(tx, event);
    else await this.auditService.record(event);
  }
}

export async function collectExplicitDeepResearchSourceCards(
  prisma: PrismaClient,
  env: AppEnv,
  projectId: string,
  focus: string,
  selected: Set<string>,
  requestedDocuments = new Set<string>()
): Promise<EvidenceCard[]> {
  const tasks: Array<Promise<EvidenceCard[]>> = [];
  if (selected.has("docs") && typeof prisma.document?.findMany === "function" && typeof prisma.documentChunk?.findMany === "function") {
    tasks.push(collectNamedDocumentCards(prisma, projectId, focus, requestedDocuments));
    tasks.push(collectTopicalDocumentCards(prisma, projectId, focus));
  }

  if (selected.has("slack")) {
    tasks.push(collectCommunicationCards(prisma, env, projectId, focus));
  }
  if (selected.has("github")) {
    tasks.push(collectGitHubCards(prisma, projectId, focus));
  }
  if (selected.has("decisions")) {
    tasks.push(collectDecisionCards(prisma, projectId, focus));
  }

  return (await Promise.all(tasks)).flat();
}

async function collectDecisionCards(prisma: PrismaClient, projectId: string, focus: string): Promise<EvidenceCard[]> {
  // Only recorded human acceptance is authority. Do not infer acceptance
  // from Product Brain summaries, proposal wording or imported documents.
  const rows = await prisma.decisionRecord.findMany({
    where: { projectId, status: "accepted", acceptedBy: { not: null }, acceptedAt: { not: null } },
    select: { id: true, title: true, statement: true },
    orderBy: [{ acceptedAt: "desc" }, { id: "asc" }], take: 60
  });
  return rankExplicitRows(rows, focus, (row) => `${row.title} ${row.statement}`)
    .filter(({ score }) => score > 0).slice(0, 4).map(({ row }) => ({
      evidenceId: `research-decision:${row.id}`,
      sourceType: "decision_record",
      title: row.title,
      excerpt: cleanExcerpt(row.statement, 4000),
      whySelected: "Selected recorded decision",
      confidence: 1,
      sourcePrecedence: "accepted_decisions",
      citationRef: { type: "decision_record", id: row.id, label: row.title },
      openTarget: { targetType: "decision_record", targetRef: { decisionRecordId: row.id } },
      trace: { decisionRecordId: row.id }
    }));
}

const RESEARCH_DOCUMENT_SCAFFOLD = new Set([
  "assess", "assessment", "audit", "evaluate", "review", "research", "describe", "explain", "provide",
  "still", "needed", "needs", "need", "before", "after", "should", "could", "would", "must",
  "all", "any", "these", "those", "this", "that", "are", "was", "were", "have", "has", "had",
  "product", "requirement", "requirements", "decision", "decisions", "launch", "readiness", "ready",
  "status", "detail", "details", "information", "fact", "facts"
]);

export async function filterDeepResearchOriginalDocumentCards(prisma: PrismaClient, projectId: string, cards: EvidenceCard[]): Promise<EvidenceCard[]> {
  const isDocument = (card: EvidenceCard) => providerLabel(card.sourceType) === "Documents";
  const documentCards = cards.filter(isDocument);
  if (!documentCards.length) return cards;
  const versionIds = [...new Set(documentCards.map(card => card.openTarget?.targetRef.documentVersionId)
    .filter((id): id is string => typeof id === "string" && id.length > 0))];
  // Validate provenance independently from lexical matches: a valid semantic
  // match must not be lost merely because a synonym differs from source text.
  const versions = versionIds.length ? await prisma.documentVersion.findMany({
    where: { projectId, id: { in: versionIds }, status: { in: ["ready", "partial"] },
      OR: [{ sourceLabel: null }, { sourceLabel: { not: "generated_by_socrates" } }],
      document: { projectId, archivedAt: null } },
    select: { id: true, documentId: true, sourceLabel: true, document: { select: { currentVersionId: true } } }
  }) : [];
  const permitted = await authorizeDocumentEvidence(prisma, projectId, versions.filter(version =>
    version.id === version.document.currentVersionId && version.sourceLabel !== "generated_by_socrates")
    .map(documentVersion => ({ documentVersionId: documentVersion.id, documentVersion })));
  const originalVersions = new Map(permitted.map(({ documentVersion }) => [documentVersion.id, documentVersion.documentId]));
  return cards.filter(card => !isDocument(card) || originalVersions.get(String(card.openTarget?.targetRef.documentVersionId)) === sourceDocumentId(card));
}

async function collectTopicalDocumentCards(prisma: PrismaClient, projectId: string, focus: string): Promise<EvidenceCard[]> {
  if (typeof prisma.$queryRaw !== "function") return [];
  const terms = buildRecallPreservingWebsearchQuery(focus, 64).split(" OR ")
    .filter(term => term && !RESEARCH_DOCUMENT_SCAFFOLD.has(term));
  if (!terms.length) return [];
  const searchQuery = terms.join(" OR ");
  // Search source bytes across the current corpus. Long natural questions need
  // not repeat a complete title or match the hybrid vector-score threshold.
  // Derived summaries, research notes and Brain nodes are not document rows.
  const minimumMatches = Math.min(2, terms.length);
  const matches = await prisma.$queryRaw<Array<{ id: string; matchedTerms: number }>>(Prisma.sql`
    SELECT dc.id, relevance.matched_terms AS "matchedTerms"
    FROM document_chunks dc
    JOIN document_versions dv ON dv.id = dc.document_version_id
    JOIN documents d ON d.id = dv.document_id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS matched_terms
      FROM unnest(ARRAY[${Prisma.join(terms)}]::text[]) AS query_term(term)
      WHERE to_tsvector('english', dc.content) @@ plainto_tsquery('english', query_term.term)
    ) relevance
    WHERE dc.project_id = ${projectId}::uuid
      AND d.project_id = ${projectId}::uuid
      AND d.archived_at IS NULL
      AND d.current_version_id = dv.id
      AND dv.status IN ('ready', 'partial')
      AND (dv.source_label IS NULL OR dv.source_label <> 'generated_by_socrates')
      AND dc.parse_revision = dv.parse_revision
      AND to_tsvector('english', dc.lexical_content) @@ websearch_to_tsquery('english', ${searchQuery})
      AND relevance.matched_terms >= ${minimumMatches}
    ORDER BY relevance.matched_terms DESC,
      ts_rank_cd(to_tsvector('english', dc.content), websearch_to_tsquery('english', ${searchQuery})) DESC,
      dc.chunk_index ASC, dc.id ASC
    LIMIT 64
  `);
  if (!matches.length) return [];
  const rows = await prisma.documentChunk.findMany({
    where: { projectId, id: { in: matches.map(row => row.id) },
      documentVersion: { status: { in: ["ready", "partial"] }, document: { projectId, archivedAt: null },
        OR: [{ sourceLabel: null }, { sourceLabel: { not: "generated_by_socrates" } }] } },
    include: { section: true, documentVersion: { include: { document: true } } }
  });
  const queryRanks = new Map(matches.map((row, index) => [row.id, index]));
  const matchedTerms = new Map(matches.map(row => [row.id, Number(row.matchedTerms)]));
  const permitted = await authorizeDocumentEvidence(prisma, projectId, rows);
  const ranked = permitted.filter(row => row.parseRevision === row.documentVersion.parseRevision
      && row.documentVersion.sourceLabel !== "generated_by_socrates"
      && row.documentVersion.document.currentVersionId === row.documentVersionId)
    .map(row => ({ row, matched: matchedTerms.get(row.id) ?? 0 }))
    // A project name in a title or common question boilerplate is not enough.
    // Count terms with the same English stemming as SQL, not JS substrings.
    .filter(({ matched }) => Number.isSafeInteger(matched) && matched >= minimumMatches && matched <= terms.length)
    .sort((a, b) => b.matched - a.matched || (queryRanks.get(a.row.id) ?? 0) - (queryRanks.get(b.row.id) ?? 0));
  const groups = new Map<string, typeof ranked>();
  for (const item of ranked) {
    const id = item.row.documentVersion.document.id;
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }
  const diverse = [...groups.values()].flatMap((group, groupIndex) => group.map((item, index) => ({ item, index, groupIndex })))
    .sort((a, b) => a.index - b.index || a.groupIndex - b.groupIndex).slice(0, 16);
  return diverse.map(({ item: { row, matched } }) => ({
      evidenceId: `document:${row.id}`, sourceType: "document_chunk", title: row.documentVersion.document.title,
      excerpt: cleanExcerpt(row.content, 4000), whySelected: "Topical current uploaded-document source text; not an accepted product decision",
      confidence: 0.5 + Math.min(0.5, matched / terms.length) * 0.5,
      sourcePrecedence: "source_evidence", trace: { documentChunkId: row.id },
      citationRef: { type: "document_chunk", id: row.id, label: row.documentVersion.document.title },
      openTarget: { targetType: row.section ? "document_section" : "document", targetRef: {
        documentId: row.documentVersion.document.id, documentVersionId: row.documentVersionId,
        ...(row.section ? { anchorId: row.section.anchorId } : {})
      } }
    }));
}

function researchTitleMatcher(focus: string) {
  const { requested, remainder } = parseDocumentRequest(focus);
  const query = ` ${normalizeResearchTitle(remainder)} `;
  const quoted = new Set(Array.from(remainder.matchAll(/["“]([^"”]+)["”]/gu), match => normalizeResearchTitle(match[1]!)));
  return (title: string) => {
    const name = normalizeResearchTitle(title);
    return !!name && (requested.some(value => requestedTitleMatches(value, title)) || quoted.has(name) || (name.includes(" ") && query.includes(` ${name} `)));
  };
}

async function collectNamedDocumentCards(
  prisma: PrismaClient, projectId: string, focus: string, requestedDocuments: Set<string>
): Promise<EvidenceCard[]> {
  const documents = await prisma.document.findMany({
    where: { projectId, archivedAt: null, currentVersionId: { not: null } },
    select: { id: true, title: true, currentVersionId: true },
    orderBy: { id: "asc" }
  });
  const matches = researchTitleMatcher(focus);
  // Keep the request separate from candidate cards. A filtered, unavailable
  // or over-budget document must never disappear from the coverage check.
  const named = documents.filter(document => matches(document.title));
  if (!coversRequestedTitles(parseDocumentRequest(focus).requested, named)) {
    throw new AppError(409, incompleteNamedCoverage, "deep_research_named_coverage_incomplete");
  }
  for (const document of named) requestedDocuments.add(document.id);
  if (!named.length) return [];
  // Independently bound each named document so one long document cannot fill
  // every retrieval slot before a second named source is even considered.
  const queryWithoutTitles = named.reduce((query, document) => query.replace(normalizeResearchTitle(document.title), " "), normalizeResearchTitle(focus));
  const groups = await Promise.all(named.slice(0, 8).map(async document => {
    const rows = await prisma.documentChunk.findMany({
      where: { projectId, documentVersionId: { in: [document.currentVersionId!] },
        documentVersion: { status: { in: ["ready", "partial"] },
          OR: [{ sourceLabel: null }, { sourceLabel: { not: "generated_by_socrates" } }] } },
      include: { section: true, documentVersion: { include: { document: true } } },
      orderBy: { chunkIndex: "asc" }, take: 40
    });
    const permitted = await authorizeDocumentEvidence(prisma, projectId, rows);
    return rankExplicitRows(permitted.filter(row => row.parseRevision === row.documentVersion.parseRevision
        && row.documentVersionId === document.currentVersionId && row.documentVersion.document.id === document.id
        && row.content.trim() && row.documentVersion.sourceLabel !== "generated_by_socrates"),
      queryWithoutTitles, row => row.content).map(({ row }) => row);
  }));
  const rows = groups.flatMap((group, groupIndex) => group.map((row, index) => ({ row, index, groupIndex })))
    .sort((a, b) => a.index - b.index || a.groupIndex - b.groupIndex)
    .slice(0, 8).map(({ row }) => row);
  return rows.map(row => ({
    evidenceId: `document:${row.id}`, sourceType: "document_chunk", title: row.documentVersion.document.title,
    excerpt: cleanExcerpt(row.content, 4000), whySelected: "Explicitly named current document source text",
    confidence: 0.9, sourcePrecedence: "source_evidence", trace: { documentChunkId: row.id },
    citationRef: { type: "document_chunk", id: row.id, label: row.documentVersion.document.title },
    openTarget: { targetType: row.section ? "document_section" : "document", targetRef: {
      documentId: row.documentVersion.document.id, documentVersionId: row.documentVersionId,
      ...(row.section ? { anchorId: row.section.anchorId } : {})
    } }
  }));
}

async function collectCommunicationCards(
  prisma: PrismaClient,
  env: AppEnv,
  projectId: string,
  focus: string
): Promise<EvidenceCard[]> {
  const communicationProviders = getMvpEnabledCommunicationProviders(env).filter((provider) => provider !== "manual_import");
  if (communicationProviders.length === 0) return [];
  const recentRows = await prisma.communicationMessageChunk.findMany({
    where: {
      projectId,
      provider: { in: communicationProviders },
      message: readableCommunicationWhere(projectId)
    },
    include: { message: true, thread: true, connector: true },
    orderBy: [{ createdAt: "desc" }],
    take: 80
  });
  const indexedIds = await deepResearchCommunicationIds(prisma, projectId, focus, communicationProviders);
  const indexedRows = indexedIds.length > 0
    ? await prisma.communicationMessageChunk.findMany({
        where: {
          id: { in: indexedIds },
          projectId,
          provider: { in: communicationProviders },
          message: readableCommunicationWhere(projectId)
        },
        include: { message: true, thread: true, connector: true }
      })
    : [];
  const indexRank = new Map(indexedIds.map((id, index) => [id, index]));
  indexedRows.sort((a, b) => (indexRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (indexRank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  const seen = new Set<string>();
  const allowedProviders = new Set<string>(communicationProviders);
  const rows = [...indexedRows, ...recentRows].filter((row) => allowedProviders.has(String(row.provider)) && canReadCommunicationChunk(row) && !seen.has(row.id) && Boolean(seen.add(row.id)));

  return rankExplicitRows(rows, focus, (row) =>
    [row.provider, row.connector.accountLabel, row.thread.subject, row.message.senderLabel, row.lexicalContent, row.content]
      .filter(Boolean)
      .join(" ")
  ).filter(({ score }) => score > 0).slice(0, 4).map(({ row, score }) => {
    const provider = String(row.provider);
    const channel = readJsonString(row.thread.rawMetadataJson, "channelName") ?? row.thread.subject ?? row.connector.accountLabel;
    const providerName = communicationProviderLabel(provider);
    return {
      evidenceId: `deep-research-communication:${row.id}`,
      sourceType: provider === "slack" ? "slack_message" : "communication_message",
      title: `${providerName} - ${channel}`,
      excerpt: cleanExcerpt(row.contextualContent ?? row.content ?? row.lexicalContent),
      whySelected: `Explicitly requested communication evidence; lexical relevance ${score.toFixed(3)}`,
      confidence: Math.min(0.9, 0.58 + score * 0.28),
      sourcePrecedence: "communication_evidence",
      citationRef: { type: "message", id: row.messageId, label: `${providerName} - ${channel}` },
      openTarget: {
        targetType: "message",
        targetRef: {
          messageId: row.messageId,
          threadId: row.threadId,
          highlightChunkId: row.id,
          provider,
          providerPermalink: row.message.providerPermalink ?? undefined
        }
      },
      trace: { messageId: row.messageId, threadId: row.threadId }
    } satisfies EvidenceCard;
  });
}

async function collectGitHubCards(prisma: PrismaClient, projectId: string, focus: string): Promise<EvidenceCard[]> {
  const recentRows = await prisma.gitHubEngineeringEvidence.findMany({
    where: {
      projectId,
      evidenceStatus: "active",
      repositoryLink: { status: "active", archivedAt: null }
    },
    include: { mappedUser: true },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
    take: 60
  });
  const indexedIds = await deepResearchGitHubIds(prisma, projectId, focus);
  const indexedRows = indexedIds.length > 0
    ? await prisma.gitHubEngineeringEvidence.findMany({
        where: {
          id: { in: indexedIds },
          projectId,
          evidenceStatus: "active",
          repositoryLink: { status: "active", archivedAt: null }
        },
        include: { mappedUser: true }
      })
    : [];
  const indexRank = new Map(indexedIds.map((id, index) => [id, index]));
  indexedRows.sort((a, b) => (indexRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (indexRank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  const seen = new Set<string>();
  const rows = [...indexedRows, ...recentRows].filter((row) => !seen.has(row.id) && Boolean(seen.add(row.id)));

  return rankExplicitRows(rows, focus, (row) =>
    [row.evidenceType, row.title, row.summary, row.repositoryOwner, row.repositoryName, row.branch, row.sha, row.status]
      .filter(Boolean)
      .join(" ")
  ).filter(({ score }) => score > 0).slice(0, 4).map(({ row, score }) => {
    const repository = `${row.repositoryOwner}/${row.repositoryName}`;
    const title = row.title ?? row.sha ?? `${repository} ${row.evidenceType}`;
    return {
      evidenceId: `deep-research-github:${row.id}`,
      sourceType: "github_evidence",
      title,
      excerpt: cleanExcerpt([row.title, row.summary, repository, row.branch, row.sha, row.status].filter(Boolean).join("\n")),
      whySelected: `Explicitly requested GitHub evidence; lexical relevance ${score.toFixed(3)}`,
      confidence: Math.min(0.88, 0.56 + score * 0.28),
      sourcePrecedence: "engineering_artifact",
      citationRef: { type: "github_evidence", id: row.id, label: title },
      openTarget: {
        targetType: "github_evidence",
        targetRef: {
          projectId,
          evidenceId: row.id,
          repo: repository,
          sha: row.sha ?? undefined,
          url: row.sourceUrl ?? undefined
        }
      },
      trace: {}
    } satisfies EvidenceCard;
  });
}

function rankExplicitRows<T>(rows: T[], focus: string, textFor: (row: T) => string) {
  return rows
    .map((row, index) => ({ row, score: lexicalScore(focus, textFor(row)), index }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

export function mergeDeepResearchCards(
  base: EvidenceCard[], explicit: EvidenceCard[], limit: number, focus: string, requestedDocuments?: ReadonlySet<string>
) {
  if (limit <= 0) return [];
  const merged: EvidenceCard[] = [];
  const seen = new Set<string>();
  const ranked = [...base, ...explicit]
    .filter(card => card.excerpt.trim() && !/^(?:\.{3}|…)$/.test(card.excerpt.trim()))
    .map((card, index) => ({
      card,
      index,
      score: lexicalScore(focus, `${card.title} ${card.excerpt} ${card.whySelected}`)
    }))
    .sort((a, b) => b.score - a.score || b.card.confidence - a.card.confidence || a.index - b.index);
  // Reserve a slot for each explicitly requested document before filling the
  // remaining budget by relevance. Identity comes from document IDs, not titles.
  const matches = researchTitleMatcher(focus);
  const namedDocumentIds = requestedDocuments ?? new Set(explicit.filter(card => matches(card.title))
    .map(sourceDocumentId).filter((id): id is string => id !== null));
  const reserved = new Set<string>();
  const firstPerDocument = ranked.filter(({ card }) => {
    const id = sourceDocumentId(card);
    if (!id || !namedDocumentIds.has(id) || reserved.has(id)) return false;
    reserved.add(id);
    return true;
  });
  const documentsFirst = [...ranked.filter(({ card }) => sourceDocumentId(card)), ...ranked.filter(({ card }) => !sourceDocumentId(card))];
  const sourceFamily = (card: EvidenceCard) => {
    if (sourceDocumentId(card)) return "docs";
    if (card.sourceType === "decision_record" && isAcceptedDecision(card)) return "decisions";
    if (/github|commit|pull_request/.test(card.sourceType)) return "github";
    if (/message|thread|comm|slack|teams|chat/.test(card.sourceType)) return "slack";
    if (/calendar|meeting|event/.test(card.sourceType)) return "calendar";
    return null;
  };
  const reservedFamilies = new Set<string>();
  // The first named card also fills the document family slot, so topical
  // matches cannot crowd it out even when the budget is exactly full.
  const firstPerSource = [...firstPerDocument, ...ranked].filter(({ card }) => {
    const family = sourceFamily(card);
    if (!family || reservedFamilies.has(family)) return false;
    reservedFamilies.add(family);
    return true;
  });
  // Preserve each selected domain before document diversity. Documents cannot
  // exhaust a mixed-source request's slots and silently drop Slack or GitHub.
  for (const { card } of [...firstPerSource, ...firstPerDocument, ...(reservedFamilies.size > 1 ? ranked : documentsFirst)]) {
    const key = `${card.sourceType}:${card.citationRef?.id ?? card.evidenceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(card);
    if (merged.length >= limit) break;
  }
  return merged;
}

async function deepResearchCommunicationIds(
  prisma: PrismaClient,
  projectId: string,
  focus: string,
  providers: string[]
) {
  const searchQuery = buildRecallPreservingWebsearchQuery(focus);
  if (typeof (prisma as any).$queryRaw !== "function" || providers.length === 0 || !searchQuery) return [];
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT cmc.id
    FROM communication_message_chunks cmc
    JOIN communication_messages cm ON cm.id = cmc.message_id
    JOIN communication_connectors cc ON cc.id = cmc.connector_id
    JOIN communication_threads ct ON ct.id = cmc.thread_id
    WHERE cmc.project_id = ${projectId}::uuid
      AND cmc.provider::text IN (${Prisma.join(providers)})
      AND ${Prisma.raw(readableCommunicationSql)}
      AND to_tsvector('english', cmc.lexical_content) @@ websearch_to_tsquery('english', ${searchQuery})
    ORDER BY ts_rank_cd(to_tsvector('english', cmc.lexical_content), websearch_to_tsquery('english', ${searchQuery})) DESC,
             cmc.created_at DESC
    LIMIT 48
  `);
  return rows.map((row) => row.id);
}

async function deepResearchGitHubIds(prisma: PrismaClient, projectId: string, focus: string) {
  const searchQuery = buildRecallPreservingWebsearchQuery(focus);
  if (typeof (prisma as any).$queryRaw !== "function" || !searchQuery) return [];
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT ge.id
    FROM github_engineering_evidence ge
    JOIN github_repository_project_links grpl ON grpl.id = ge.repository_link_id
    WHERE ge.project_id = ${projectId}::uuid
      AND ge.evidence_status::text = 'active'
      AND grpl.status::text = 'active'
      AND grpl.archived_at IS NULL
      AND to_tsvector('english',
        coalesce(ge.title, '') || ' ' || coalesce(ge.summary, '') || ' ' ||
        coalesce(ge.repository_owner, '') || ' ' || coalesce(ge.repository_name, '') || ' ' ||
        coalesce(ge.branch, '') || ' ' || coalesce(ge.sha, '') || ' ' ||
        coalesce(ge.path, '') || ' ' || coalesce(ge.status, '')
      ) @@ websearch_to_tsquery('english', ${searchQuery})
    ORDER BY ts_rank_cd(
      to_tsvector('english',
        coalesce(ge.title, '') || ' ' || coalesce(ge.summary, '') || ' ' ||
        coalesce(ge.repository_owner, '') || ' ' || coalesce(ge.repository_name, '') || ' ' ||
        coalesce(ge.branch, '') || ' ' || coalesce(ge.sha, '') || ' ' ||
        coalesce(ge.path, '') || ' ' || coalesce(ge.status, '')
      ),
      websearch_to_tsquery('english', ${searchQuery})
    ) DESC,
    ge.occurred_at DESC NULLS LAST,
    ge.created_at DESC
    LIMIT 48
  `);
  return rows.map((row) => row.id);
}

function communicationProviderLabel(provider: string) {
  if (provider === "fireflies_ai") return "Fireflies.ai";
  if (provider === "microsoft_teams") return "Microsoft Teams";
  if (provider === "zoho_mail") return "Zoho Mail";
  if (provider === "zoho_cliq") return "Zoho Cliq";
  if (provider === "zoho_crm") return "Zoho CRM";
  if (provider === "manual_import") return "Imported communication";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function readJsonString(value: unknown, key: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function cleanExcerpt(value: unknown, maxChars = 1600) {
  return evidencePrefix(String(value ?? "").replace(/\s+/g, " ").trim(), maxChars);
}

function isGithubSource(sourceType: string) {
  return /github|commit|pull_request|\bpr\b/i.test(sourceType);
}

export function filterCardsBySources(cards: EvidenceCard[], selected: Set<string>): EvidenceCard[] {
  return cards.filter((card) => {
    const t = card.sourceType.toLowerCase();
    const isComm = /message|thread|comm|slack|teams|chat/.test(t);
    const isDoc = t === "document_section" || t === "document_chunk";
    const isCalendar = /calendar|meeting|event/.test(t);
    if (isGithubSource(t)) return selected.has("github");
    if (isComm) return selected.has("slack");
    if (isCalendar) return selected.has("calendar");
    // Uploaded documents have the same scope when combined with other
    // domains. A derived summary may contain sources the user omitted.
    if (isDoc) return selected.has("docs");
    // Unknown source domains fail closed: selecting one source must never admit
    // an unclassified card from another domain.
    return false;
  });
}

export function buildDeepResearchSources(cards: EvidenceCard[], webResults: SearchResult[]): DeepResearchSource[] {
  const items = new Map<string, DeepResearchSource>();
  const append = (key: string, item: DeepResearchSource) => {
    const existing = items.get(key);
    if (existing) {
      existing.refs = [...new Set([...(existing.refs ?? []), ...(item.refs ?? [])])];
    } else {
      items.set(key, item);
    }
  };
  for (const [index, card] of cards.entries()) {
    const documentId = sourceDocumentId(card);
    const label = safeSourceLabel(documentId ? card.title : card.citationRef?.label ?? card.title, "Project evidence");
    const derivedKinds: Record<string, string> = { brain_node: "Brain node", product_brain: "Product Brain", live_doc_section: "Live Doc" };
    const derivedKind = derivedKinds[card.sourceType];
    const ref = `E${index + 1}`;
    // A generic fallback route or shared title is not source identity. Only
    // verified document IDs or exact typed evidence IDs can group citations.
    const version = card.openTarget?.targetRef.documentVersionId;
    const target = researchPreviewTarget(card);
    const href = safeInternalHref(card);
    // Two sections of the same revision are distinct destinations. Only
    // coalesce aliases that actually navigate to the same source.
    const destination = JSON.stringify([sourceIdentity(card), documentId ? version : null, href, target ?? null]);
    append(destination, {
      provider: providerLabel(card.sourceType),
      ref,
      refs: [ref],
      label: derivedKind ? `${label.slice(0, 220)} (${derivedKind})` : label,
      kind: "internal",
      href,
      ...(target ? { target } : {}),
      ...(!href && (!target || target.kind === "brain_version") ? { excerpt: evidencePrefix(card.excerpt, 900) } : {})
    });
  }
  for (const [index, result] of webResults.entries()) {
    const href = safeExternalHref(result.url);
    if (!href) continue;
    const ref = `W${index + 1}`;
    append(`web:${href}`, { provider: "Web", ref, refs: [ref], label: safeSourceLabel(result.title, "Public source"), kind: "web", href });
  }
  return [...items.values()];
}

function sourceDocumentId(card: EvidenceCard) {
  const id = card.openTarget?.targetRef.documentId;
  const sourceType = card.sourceType.toLowerCase();
  return typeof id === "string" && id.length > 0
    && /document|doc|section|chunk/.test(sourceType)
    && !/brain|live_doc/.test(sourceType) ? id : null;
}

function sourceIdentity(card: EvidenceCard) {
  const documentId = sourceDocumentId(card);
  const target = card.openTarget;
  const githubId = target?.targetType === "github_evidence" && target.targetRef.evidenceId;
  if (isGithubSource(card.sourceType) && typeof githubId === "string" && githubId) return `github:${githubId}`;
  return documentId ? `document:${documentId}` : `evidence:${card.citationRef?.type ?? card.sourceType}:${card.citationRef?.id ?? card.evidenceId}`;
}

export function assertDeepResearchRetrievalAvailable(retrieval: { candidates: unknown[]; telemetry: { retrievalBranchFailureCount: number } }) {
  if (retrieval.candidates.length === 0 && retrieval.telemetry.retrievalBranchFailureCount > 0) {
    throw new AppError(503, "Research retrieval could not complete. Start research again; source availability could not be verified.", "deep_research_retrieval_unavailable");
  }
}

const incompleteNamedCoverage = "Research could not verify current text for every named document. Check access and processing, or compare fewer documents at a time.";

export function assertDeepResearchDocumentEvidence(
  cards: EvidenceCard[], selectedSources: Set<string>, requestedDocuments: ReadonlySet<string> = new Set()
) {
  if (selectedSources.has("docs") && requestedDocuments.size) {
    const represented = new Set(cards.filter(card => card.excerpt.trim() && !/^(?:\.{3}|…)$/.test(card.excerpt.trim())).map(sourceDocumentId));
    if ([...requestedDocuments].some(id => !represented.has(id))) {
      throw new AppError(409, incompleteNamedCoverage, "deep_research_named_coverage_incomplete");
    }
  }
  if (selectedSources.size === 1 && selectedSources.has("docs") && !cards.some(sourceDocumentId)) {
    throw new AppError(503,
      "No matching current uploaded-document text was retrieved. Derived notes cannot establish what those documents contain. Narrow the focus or check document processing; this does not mean the documents lack the requested facts.",
      "deep_research_document_evidence_unavailable");
  }
}

export function groundDeepResearchOutput(
  output: { executiveSummary: string; findings: Array<{ category: string; severity: "HIGH" | "MEDIUM"; title: string; description: string; sources: string }>; marketContext: Array<{ title: string; body: string }>; expansionOpportunities: string[]; recommendedActions: Array<{ priority: "IMMEDIATE" | "THIS WEEK" | "THIS SPRINT"; action: string; source: string }> },
  cards: EvidenceCard[],
  webResults: SearchResult[]
) {
  const allowed = new Map<string, ResearchSource>();
  // Older prompts allowed source titles. Resolve only exact, unambiguous aliases;
  // never fuzzy-match a title or map a duplicate title to an arbitrary excerpt.
  const aliases = new Map<string, string | null>();
  const alias = (label: string | undefined, ref: string) => {
    const key = label?.trim().toLowerCase();
    if (!key) return;
    aliases.set(key, aliases.has(key) && aliases.get(key) !== ref ? null : ref);
  };
  cards.forEach((card, i) => {
    const ref = `E${i + 1}`;
    allowed.set(ref, { title: card.title, excerpt: researchPromptExcerpt(card.excerpt), accepted: isAcceptedDecision(card) });
    alias(card.title, ref);
    if (card.citationRef) alias(`${card.citationRef.type}:${card.citationRef.id}`, ref);
  });
  webResults.forEach((result, i) => {
    if (!safeExternalHref(result.url)) return;
    const ref = `W${i + 1}`;
    allowed.set(ref, { title: result.title, excerpt: researchPromptExcerpt(result.snippet), accepted: false });
    alias(result.title, ref);
    alias(result.url, ref);
  });
  const refs = (value: string) => numberedRefs(value).some(ref => !allowed.has(ref)) ? [] : Array.from(new Set([
    ...numberedRefs(value),
    ...value.split(/\s*[·;\n]\s*/).flatMap(part => {
      const resolved = aliases.get(part.trim().toLowerCase());
      return resolved ? [resolved] : [];
    })
  ]));
  const assertions = researchAssertions(allowed);
  const executiveSummary = assertions.summary(output.executiveSummary);
  const findings = output.findings.flatMap((finding) => {
    const valid = refs(finding.sources);
    return assertions.item([finding.category, finding.title, finding.description], valid)
      ? [{ ...finding, sources: valid.join(" · ") }] : [];
  });
  const recommendedActions = output.recommendedActions.flatMap((action) => {
    const valid = refs(action.source);
    return assertions.item([action.action], valid) ? [{ ...action, source: valid.join(" · ") }] : [];
  });
  return {
    ...output,
    // A citation elsewhere in the report cannot substantiate this summary.
    executiveSummary: executiveSummary
      ? executiveSummary
      : cards.length || webResults.length
        ? "Sources were retrieved, but a citation-backed answer could not be established. Try narrowing the focus; this does not mean the sources contain no answer."
        : "No evidence-grounded findings could be established for this focus from the selected sources.",
    findings,
    recommendedActions,
    marketContext: output.marketContext.filter(item =>
      assertions.field(item.body, undefined, true) && assertions.field(item.title, numberedRefs(item.body), true)),
    expansionOpportunities: output.expansionOpportunities.filter(item => assertions.field(item))
  };
}

function safeSourceLabel(value: string, fallback: string) {
  const withoutIdentifiers = String(value ?? "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi, "")
    .replace(/\b(?:chunk|section|message|thread)[-_:][a-z0-9_-]+\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return (withoutIdentifiers || fallback).slice(0, 240);
}

function providerLabel(sourceType: string) {
  const value = sourceType.toLowerCase();
  if (value === "decision_record") return "Orchestra decisions";
  if (isGithubSource(value)) return "GitHub";
  if (/message|thread|comm|slack|teams|chat/.test(value)) return value.includes("teams") ? "Microsoft Teams" : "Communications";
  if (/calendar|meeting|event/.test(value)) return "Calendar";
  if (/brain|live_doc|product_brain/.test(value)) return "Product Memory";
  if (/document|doc|section|chunk/.test(value)) return "Documents";
  return "Project Memory";
}

function safeExternalHref(value: unknown) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function safeInternalHref(card: EvidenceCard) {
  const ref = card.openTarget?.targetRef ?? {};
  const targetType = card.openTarget?.targetType ?? "";
  if ((targetType.includes("document") || card.sourceType.includes("document")) && typeof ref.documentId === "string") {
    const version = typeof ref.documentVersionId === "string" ? `?versionId=${encodeURIComponent(ref.documentVersionId)}` : "";
    const anchor = typeof ref.anchorId === "string" ? `#${encodeURIComponent(ref.anchorId)}` : "";
    return `/memory/docs/${encodeURIComponent(ref.documentId)}/view${version}${anchor}`;
  }
  if (targetType === "project_context" && typeof ref.contextId === "string") {
    return `/memory/context/${encodeURIComponent(ref.contextId)}`;
  }
  return safeExternalHref(ref.url ?? ref.sourceUrl);
}

function researchPreviewTarget(card: EvidenceCard): DeepResearchSource["target"] {
  const ref = card.openTarget?.targetRef ?? {};
  const typed = (kind: NonNullable<DeepResearchSource["target"]>["kind"], id: unknown) =>
    typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? { kind, id } : undefined;
  if (card.openTarget?.targetType === "message") return typed("message", ref.messageId);
  if (card.sourceType === "decision_record" && isAcceptedDecision(card)) return typed("decision_record", card.citationRef?.id);
  if (card.sourceType === "brain_node") return typed("brain_node", ref.brainNodeId ?? card.citationRef?.id);
  if (card.sourceType === "product_brain") return typed("brain_version", ref.artifactVersionId ?? card.citationRef?.id);
  if (card.openTarget?.targetType === "github_evidence" && !safeExternalHref(ref.url ?? ref.sourceUrl)) {
    return typed("github_record", ref.evidenceId ?? card.citationRef?.id);
  }
  return undefined;
}

export function computeStats(cards: EvidenceCard[], webResults: SearchResult[], startedAtMs: number): DeepResearchStats {
  const messages = new Set<string>();
  const documents = new Set<string>();
  const engineering = new Set<string>();
  const sources = new Set<string>();
  for (const card of cards) {
    const t = card.sourceType.toLowerCase();
    const ref = card.openTarget?.targetRef ?? {};
    const id = card.citationRef?.id ?? card.evidenceId;
    const documentId = sourceDocumentId(card);
    const identity = sourceIdentity(card);
    sources.add(identity);
    if (isGithubSource(t)) engineering.add(identity);
    else if (/message|thread|comm|slack|teams|chat/.test(t)) messages.add(String(card.trace?.messageId ?? ref.messageId ?? id));
    // Derived Product Brain/Live Doc cards and unidentified chunks are not
    // additional uploaded documents. Never deduplicate by a display title.
    else if (documentId && /document|doc|section|chunk/.test(t) && !/brain|live_doc/.test(t)) documents.add(documentId);
  }
  const web = new Set(webResults.map(result => safeExternalHref(result.url)).filter(Boolean));
  const elapsedSec = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  return {
    totalSources: sources.size + web.size,
    slackMessages: messages.size,
    commits: engineering.size,
    docs: documents.size,
    webSources: web.size,
    duration: mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
  };
}
