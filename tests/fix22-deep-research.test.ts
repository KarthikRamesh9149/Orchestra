import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import {
  buildDeepResearchSources,
  collectExplicitDeepResearchSourceCards,
  DeepResearchService,
  filterCardsBySources,
  groundDeepResearchOutput
} from "../src/modules/deep-research/service.js";

const now = new Date("2026-08-20T00:00:00.000Z");
const project = { name: "Research project", description: null };
const projectPin = { kind: "project", id: "33333333-3333-4333-8333-333333333333", hash: lineageDigest(project) };
const versionPin = { kind: "document_version", id: "source-version", hash: "source-checksum", revision: 2 };
const results = {
  __lineage: { v: 1, refs: [projectPin, versionPin] },
  executiveSummary: "Authoritative report",
  findings: [],
  marketContext: [],
  expansionOpportunities: [],
  recommendedActions: [],
  stats: { totalSources: 1, slackMessages: 0, commits: 0, docs: 1, webSources: 0, duration: "2s" },
  sources: [{ provider: "Documents", label: "Product brief", kind: "internal", href: "/memory" }]
};

function createService(envOverrides: Record<string, unknown> = {}, embeddingUnavailable = false, searchKind: "mock" | "openai" = "mock") {
  const run = {
    id: "11111111-1111-4111-8111-111111111111",
    orgId: "22222222-2222-4222-8222-222222222222",
    projectId: "33333333-3333-4333-8333-333333333333",
    createdByUserId: "44444444-4444-4444-8444-444444444444",
    researchFocus: "release readiness",
    sourcesJson: ["docs"],
    outputFormat: "full_report",
    privacyMode: "internal_only",
    webSearchRequested: false,
    webSearchUsed: false,
    status: "completed",
    progressPercent: 100,
    progressStage: "completed",
    resultsJson: results,
    statsJson: results.stats,
    estimatedCostUsd: null,
    errorMessage: null,
    startedAt: now,
    completedAt: now,
    createdAt: now,
    updatedAt: now
  };
  let saved: any;
  const prisma = {
    projectMember: { findFirst: vi.fn().mockResolvedValue({ projectRole: "manager", project: { orgId: run.orgId } }) },
    project: { findFirst: vi.fn().mockResolvedValue(project) },
    documentVersion: { findMany: vi.fn().mockResolvedValue([{
      id: versionPin.id, checksumSha256: versionPin.hash, parseRevision: versionPin.revision,
      sourceLabel: null, document: { currentVersionId: versionPin.id }
    }]) },
    deepResearchRun: {
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({ ...run, status: "queued", progressPercent: 0, progressStage: "queued", resultsJson: null, completedAt: null }),
      findUnique: vi.fn().mockResolvedValue(run),
      findMany: vi.fn().mockResolvedValue([run]),
      update: vi.fn().mockResolvedValue(run),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    projectContextEntry: {
      upsert: vi.fn().mockImplementation(async ({ create }) => saved ??= {
        ...create, id: "55555555-5555-4555-8555-555555555555", createdAt: now, deletedAt: null
      }),
      findMany: vi.fn().mockImplementation(async () => saved ? [saved] : [])
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([{ id: run.id }])
  } as any;
  prisma.$transaction = vi.fn(async (callback: (tx: any) => unknown) => callback(prisma));
  const projectService = {
    ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }),
    ensureProjectMemberCanManageTeamContext: vi.fn().mockResolvedValue({ projectRole: "manager" })
  } as any;
  const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) } as any;
  const audit = { record: vi.fn().mockResolvedValue(undefined), recordWithClient: vi.fn().mockResolvedValue(undefined) } as any;
  const service = new DeepResearchService(
    prisma,
    { BETA_DEEP_RESEARCH_ENABLED: true, DEEP_RESEARCH_MONTHLY_LIMIT: 20, DEEP_RESEARCH_MAX_WEB_QUERIES: 4,
      DEEP_RESEARCH_MAX_COST_USD: 2, ...envOverrides } as any,
    {} as any,
    { unavailable: embeddingUnavailable } as any,
    { kind: searchKind, search: vi.fn() },
    projectService,
    audit,
    {} as any,
    jobs
  );
  return { service, prisma, projectService, jobs, audit, run };
}

describe("[FIX-22] Deep Research authoritative contracts", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["withdrawn", "unsealed", "inactive", "reparsed", "unknown parent"])(
    "denies every retained report path when an input is %s", async reason => {
      const { service, prisma, run, jobs } = createService();
      const actor = { userId: run.createdByUserId, orgId: run.orgId };
      if (reason === "withdrawn") prisma.documentVersion.findMany.mockResolvedValue([]);
      if (reason === "reparsed") prisma.documentVersion.findMany.mockResolvedValue([{
        id: versionPin.id, checksumSha256: versionPin.hash, parseRevision: 3,
        sourceLabel: null, document: { currentVersionId: versionPin.id }
      }]);
      if (reason === "unsealed") prisma.deepResearchRun.findUnique.mockResolvedValue({
        ...run, resultsJson: { ...results, __lineage: undefined }
      });
      if (reason === "unknown parent") prisma.deepResearchRun.findUnique.mockResolvedValue({
        ...run, resultsJson: { ...results, __lineage: { v: 1, refs: [projectPin, versionPin, { kind: "unsupported", id: "alpha" }] } }
      });
      if (reason === "inactive") prisma.projectMember.findFirst.mockResolvedValue(null);
      for (const pending of [
        () => service.getRun(run.projectId, run.id, actor),
        () => service.setActionCompletion(run.projectId, run.id, actor, "no-action", true),
        () => service.getSourcePreview(run.projectId, run.id, actor, "E1"),
        () => service.addToMemory(run.projectId, run.id, actor),
        () => service.exportReport(run.projectId, run.id, actor, "markdown"),
        () => service.exportReport(run.projectId, run.id, actor, "pdf")
      ]) await expect(pending()).rejects.toMatchObject({ code: "source_access_changed" });
      expect(prisma.projectContextEntry.upsert).not.toHaveBeenCalled();
      expect(jobs.enqueue).not.toHaveBeenCalled();
    });

  it("keeps report pins private and rechecks publication when the persisted report changes", async () => {
    const { service, run, prisma, jobs } = createService();
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    expect(JSON.stringify(await service.getRun(run.projectId, run.id, actor))).not.toContain("__lineage");
    const exported = await service.exportReport(run.projectId, run.id, actor, "markdown");
    expect(exported.body).not.toContain(versionPin.hash);
    prisma.deepResearchRun.findMany.mockResolvedValue([{ ...run, resultsJson: { ...results, executiveSummary: "changed" } }]);
    await expect(service.addToMemory(run.projectId, run.id, actor)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(prisma.projectContextEntry.upsert).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it.each(["openai", "openai-compatible", "anthropic", "google"])("accepts explicitly configured desktop %s generation without an OpenAI environment key", async (provider) => {
    const { service, run, prisma } = createService({ RUNTIME_PROFILE: "desktop-local", DESKTOP_AI_PROVIDER: provider });
    await service.startRun(run.projectId, { userId: run.createdByUserId, orgId: run.orgId }, {
      researchFocus: "release readiness", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false
    });
    expect(prisma.deepResearchRun.create).toHaveBeenCalledOnce();
  });

  it("does not create or charge an unconfigured desktop run merely because a stale vendor key exists", async () => {
    const { service, run, prisma } = createService({ RUNTIME_PROFILE: "desktop-local", DESKTOP_AI_PROVIDER: "none", OPENAI_API_KEY: "test-stale-placeholder" });
    await expect(service.startRun(run.projectId, { userId: run.createdByUserId, orgId: run.orgId }, {
      researchFocus: "release readiness", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false
    })).rejects.toMatchObject({ code: "ai_not_configured" });
    expect(prisma.deepResearchRun.create).not.toHaveBeenCalled();
  });

  it("refuses generation-only research before allocating a monthly slot", async () => {
    const { service, run, prisma, jobs } = createService({ RUNTIME_PROFILE: "desktop-local", DESKTOP_AI_PROVIDER: "anthropic" }, true);
    await expect(service.startRun(run.projectId, { userId: run.createdByUserId, orgId: run.orgId }, {
      researchFocus: "release readiness", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false
    })).rejects.toMatchObject({ code: "research_embeddings_required", message: expect.stringMatching(/Settings/) });
    expect(prisma.deepResearchRun.create).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("completes only the selected recommendation for its current viewer and run", async () => {
    const { service, run, prisma } = createService();
    const other = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const actions = [{ priority: "IMMEDIATE", action: "Check the providedEvidenceReferences.", source: "E1" }];
    prisma.deepResearchRun.findUnique.mockImplementation(async ({ where: { id } }: any) =>
      ({ ...run, id, resultsJson: { ...run.resultsJson, recommendedActions: actions } }));
    const checked = new Set<string>();
    prisma.deepResearchActionCompletion = {
      findMany: async ({ where }: any) => [...checked].map(entry => entry.split("/"))
        .filter(([runId, userId]) => runId === where.runId && userId === where.userId)
        .map(([, , actionId]) => ({ actionId })),
      upsert: async ({ create }: any) => { checked.add(`${create.runId}/${create.userId}/${create.actionId}`); },
      deleteMany: async ({ where }: any) => { checked.delete(`${where.runId}/${where.userId}/${where.actionId}`); },
    };
    const owner = { userId: run.createdByUserId, orgId: run.orgId };
    const first = await service.getRun(run.projectId, run.id, owner);
    expect(first.results?.recommendedActions[0]?.action).toBe("Check the retrieved evidence references.");
    const id = (first.results?.recommendedActions[0] as any)?.id;
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    await (service as any).setActionCompletion(run.projectId, run.id, owner, id, true);
    expect((await service.getRun(run.projectId, run.id, owner)).results?.recommendedActions[0]).toMatchObject({ id, completed: true });
    expect((await service.getRun(run.projectId, run.id, { ...owner, userId: other })).results?.recommendedActions[0]).toMatchObject({ completed: false });
    expect((await service.getRun(run.projectId, other, owner)).results?.recommendedActions[0]).toMatchObject({ completed: false });
    await expect((service as any).setActionCompletion(run.projectId, run.id, owner, "0".repeat(64), true)).rejects.toMatchObject({ statusCode: 404 });
    await (service as any).setActionCompletion(run.projectId, run.id, owner, id, false);
    expect((await service.getRun(run.projectId, run.id, owner)).results?.recommendedActions[0]).toMatchObject({ completed: false });
  });

  it("opens the actual recorded decision, and reports honestly when it is no longer available", async () => {
    const { service, run, prisma } = createService();
    const id = "b7ffad33-4d00-4fdd-ba0f-cceabafda0e1";
    const record = { id, title: "Helix ceiling", statement: "Approved ceiling: twenty seats.", status: "accepted", acceptedAt: now, acceptedBy: run.createdByUserId };
    prisma.deepResearchRun.findUnique.mockResolvedValue({ ...run, resultsJson: { ...results,
      __lineage: { v: 1, refs: [projectPin, { kind: "decision_record", id, hash: lineageDigest(record) }] }, sources: [
      { provider: "Orchestra decisions", kind: "internal", ref: "E1", label: "Helix ceiling", href: null, target: { kind: "decision_record", id } }
    ] } });
    const findFirst = vi.fn().mockResolvedValueOnce({ statement: "Approved ceiling: twenty seats.", acceptedAt: now }).mockResolvedValue(null);
    prisma.decisionRecord = { findFirst, findMany: vi.fn().mockResolvedValue([record]) };
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    await expect(service.getSourcePreview(run.projectId, run.id, actor, "E1")).resolves.toMatchObject({
      title: "Helix ceiling", text: "Approved ceiling: twenty seats."
    });
    expect(findFirst.mock.calls[0]?.[0].where).toMatchObject({ id, projectId: run.projectId, status: "accepted" });
    await expect(service.getSourcePreview(run.projectId, run.id, actor, "E1")).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getSourcePreview(run.projectId, run.id, actor, "E2")).rejects.toMatchObject({ statusCode: 404 });
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it("requires active GitHub access when opening a retained exact citation", async () => {
    const { service, prisma, run } = createService();
    const id = "b7ffad33-4d00-4fdd-ba0f-cceabafda0e1";
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    const record = { id, repositoryId: "repo", installationId: "installation", updatedAt: now,
      repository: { installationId: "installation" }, repositoryLink: { installationId: "installation", repositoryId: "repo" } };
    prisma.deepResearchRun.findUnique.mockResolvedValue({ ...run, resultsJson: { ...results,
      __lineage: { v: 1, refs: [projectPin, { kind: "github_evidence", id, hash: lineageDigest(record) }] }, sources: [
      { provider: "GitHub", label: "Export PR", kind: "internal", href: null, ref: "E1", target: { kind: "github_record", id } }
    ] } });
    const states = { repositoryLink: "active", repository: "active", installation: "active" };
    const findFirst = vi.fn(async ({ where }) => Object.entries(states).every(([key, state]) => where[key]?.status === state && where[key]?.archivedAt === null)
      ? { title: "Export PR", summary: "Adds validation to exports.", sha: "c123456" } : null);
    prisma.gitHubEngineeringEvidence = { findFirst, findMany: vi.fn().mockResolvedValue([record]) };
    await expect(service.getSourcePreview(run.projectId, run.id, actor, "E1")).resolves.toMatchObject({
      text: "Adds validation to exports.", detail: "c123456"
    });
    expect(findFirst.mock.calls[0]?.[0].where).toMatchObject({ id, projectId: run.projectId, orgId: actor.orgId, evidenceStatus: "active" });
    states.installation = "suspended";
    await expect(service.getSourcePreview(run.projectId, run.id, actor, "E1")).rejects.toMatchObject({ code: "deep_research_source_unavailable" });
  });

  it("[LR-01] keeps a healthy owner alive through pending work and fences a late failure", async () => {
    vi.useFakeTimers();
    const { service, prisma, run } = createService();
    const state: any = { ...run, status: "queued", completedAt: null, leaseOwnerToken: null, leaseExpiresAt: null };
    prisma.$queryRaw.mockImplementation(async () => [{ id: run.id, expiresAt: state.leaseExpiresAt }]);
    prisma.deepResearchRun.findUnique.mockImplementation(async () => ({ ...state }));
    prisma.deepResearchRun.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (where.status !== state.status || (where.leaseOwnerToken && where.leaseOwnerToken !== state.leaseOwnerToken)
        || (where.leaseExpiresAt?.gt && !(state.leaseExpiresAt > where.leaseExpiresAt.gt))
        || (where.leaseExpiresAt?.lte && !(state.leaseExpiresAt <= where.leaseExpiresAt.lte))) return { count: 0 };
      Object.assign(state, data); return { count: 1 };
    });
    let rejectProvider!: (error: Error) => void;
    prisma.project = { findUniqueOrThrow: () => new Promise((_resolve, reject) => { rejectProvider = reject; }) };
    const working = service.runResearchJob(run.projectId, run.id, run.createdByUserId);
    await vi.advanceTimersByTimeAsync(180000);
    expect(state.status).toBe("running");
    expect(state.leaseExpiresAt.getTime()).toBeGreaterThan(Date.now());
    const healthy = await service.getRun(run.projectId, run.id, { userId: run.createdByUserId, orgId: run.orgId });
    expect(healthy.status).toBe("running");
    // Simulate an owner losing its lease while the external call remains pending.
    state.status = "failed"; state.errorMessage = "Reconciled interruption"; state.leaseOwnerToken = null;
    rejectProvider(new Error("late provider failure must not overwrite recovery"));
    await working;
    expect(state.errorMessage).toBe("Reconciled interruption");
    expect(state.status).toBe("failed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("[LR-01] polling makes an expired owned research run explicitly failed", async () => {
    const { service, prisma, run } = createService();
    const abandoned = { ...run, status: "running", completedAt: null, resultsJson: null,
      leaseOwnerToken: "55555555-5555-4555-8555-555555555555", leaseExpiresAt: new Date(Date.now() - 1000) };
    prisma.deepResearchRun.findUnique.mockImplementation(async () => abandoned);
    prisma.deepResearchRun.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (where.status === "running" && where.leaseExpiresAt.lte >= abandoned.leaseExpiresAt) {
        Object.assign(abandoned, data); return { count: 1 };
      }
      return { count: 0 };
    });
    const result = await service.getRun(run.projectId, run.id, { userId: run.createdByUserId, orgId: run.orgId });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/interrupt|restart|again/i);
    expect(result.results).toBeNull();
  });

  it("[LR-01] a retry cannot report success while a healthy owner is still running", async () => {
    const { service, prisma, run } = createService();
    prisma.deepResearchRun.findUnique.mockResolvedValue({ ...run, status: "running", completedAt: null,
      leaseOwnerToken: "55555555-5555-4555-8555-555555555555", leaseExpiresAt: new Date(Date.now() + 120000) });
    await expect(service.runResearchJob(run.projectId, run.id, run.createdByUserId)).rejects.toThrow(/running|owned|active/i);
    expect(prisma.deepResearchRun.update).not.toHaveBeenCalled();
  });

  it("[R10] cannot resurrect a run failed by polling after the worker's read", async () => {
    const { service, prisma, run } = createService();
    prisma.deepResearchRun.findUnique.mockResolvedValue({ ...run, status: "queued" });
    // The database CAS loses to the poller's queued -> failed transition.
    prisma.deepResearchRun.updateMany.mockResolvedValue({ count: 0 });
    await service.runResearchJob(run.projectId, run.id, run.createdByUserId);
    expect(prisma.deepResearchRun.update).not.toHaveBeenCalled();
    expect(prisma.deepResearchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: run.id, projectId: run.projectId, orgId: run.orgId, createdByUserId: run.createdByUserId, status: "queued" },
      data: expect.objectContaining({ status: "running" })
    }));
  });

  it.each([
    ["disabled", false, "openai", 0.1],
    ["provider_unavailable", true, "mock", 0.1],
    ["pricing_unconfigured", true, "openai", undefined],
    ["pricing_unconfigured", true, "openai", Number.POSITIVE_INFINITY],
    ["pricing_unconfigured", true, "openai", 1],
    ["pricing_unconfigured", true, "openai", 0]
  ] as const)("reports %s and rejects web-only and mixed requests before quota or dispatch", async (reason, enabled, kind, price) => {
    const { service, run, prisma, jobs, audit } = createService({
      RUNTIME_PROFILE: "desktop-local", DESKTOP_AI_PROVIDER: "openai", DEEP_RESEARCH_WEB_SEARCH_ENABLED: enabled,
      DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: price
    }, false, kind);
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    expect((await service.getUsage(run.projectId, actor)).webSearch).toEqual({ available: false, reason });
    prisma.deepResearchRun.count.mockClear();
    for (const sources of [["web"], ["docs", "web"]] as const) {
      await expect(service.startRun(run.projectId, actor, {
        researchFocus: "Public benchmarks", sources: [...sources], outputFormat: "full_report",
        privacyMode: "internal_plus_web", webSearchEnabled: true
      })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("No research slot was used."), code: reason === "pricing_unconfigured"
        ? "deep_research_web_cost_unconfigured" : "deep_research_web_unavailable" });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.deepResearchRun.count).not.toHaveBeenCalled();
    expect(prisma.deepResearchRun.create).not.toHaveBeenCalled();
    expect(audit.recordWithClient).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("checks the actual bounded web plan when the configured maximum exceeds the available queries", async () => {
    const { service, run } = createService({
      DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.5,
      DEEP_RESEARCH_MAX_WEB_QUERIES: 8, DEEP_RESEARCH_MAX_COST_USD: 2
    }, false, "openai");
    expect((await service.getUsage(run.projectId, { userId: run.createdByUserId, orgId: run.orgId })).webSearch)
      .toEqual({ available: true, reason: null });
  });

  const hostedResearch = {
    RUNTIME_PROFILE: "managed", OPENAI_API_KEY: "synthetic-test",
    DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.1,
    SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: 1, SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M: 2,
    SOCRATES_EMBEDDING_COST_PER_1M: 0.1
  };

  it.each([
    ["web", { SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: undefined }],
    ["web", { SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M: 0 }],
    ["docs", { SOCRATES_EMBEDDING_COST_PER_1M: 0 }],
    ["mixed", { SOCRATES_EMBEDDING_COST_PER_1M: undefined }],
    ["mixed", { SOCRATES_MODEL_STRATEGY: "fast" }]
  ] as const)("rejects missing hosted prices before admission and on queued %s runs", async (selection, overrides) => {
    const { service, run, prisma, jobs, audit } = createService({ ...hostedResearch, ...overrides }, false, "openai");
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    const sources: ("docs" | "web")[] = selection === "mixed" ? ["docs", "web"] : [selection];
    const webSearchEnabled = selection !== "docs";
    const privacyMode = webSearchEnabled ? "internal_plus_web" : "internal_only";
    if (selection === "web") {
      expect((await service.getUsage(run.projectId, actor)).webSearch).toEqual({ available: false, reason: "pricing_unconfigured" });
    }
    await expect(service.startRun(run.projectId, actor, {
      researchFocus: run.researchFocus, sources, privacyMode, webSearchEnabled, outputFormat: "full_report"
    })).rejects.toMatchObject({ code: "ai_pricing_unconfigured" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(audit.recordWithClient).not.toHaveBeenCalled();

    prisma.deepResearchRun.findUnique.mockResolvedValue({
      ...run, status: "queued", startedAt: null, privacyMode, webSearchRequested: webSearchEnabled, sourcesJson: sources
    });
    await service.runResearchJob(run.projectId, run.id, actor.userId);
    expect(prisma.deepResearchRun.updateMany).toHaveBeenCalledOnce();
    expect(prisma.deepResearchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "queued" }),
      data: expect.objectContaining({ status: "failed", errorMessage: expect.stringMatching(/pricing/i) })
    }));
    expect(prisma.deepResearchRun.updateMany.mock.calls[0][0].data.startedAt).toBeUndefined();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not require unused embedding or model-tier prices for hosted web-only research", async () => {
    const { service, run, prisma } = createService({ ...hostedResearch, SOCRATES_EMBEDDING_COST_PER_1M: 0 }, true, "openai");
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    expect((await service.getUsage(run.projectId, actor)).webSearch).toEqual({ available: true, reason: null });
    await service.startRun(run.projectId, actor, {
      researchFocus: run.researchFocus, sources: ["web"], privacyMode: "internal_plus_web",
      webSearchEnabled: true, outputFormat: "full_report"
    });
    expect(prisma.deepResearchRun.create).toHaveBeenCalledOnce();
  });

  it("requires positive web consent at the service boundary even for a configured provider", async () => {
    const { service, run, prisma } = createService({
      DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.1
    }, false, "openai");
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    for (const [source, privacyMode, webSearchEnabled] of [
      ["web", "internal_only", true], ["web", "internal_plus_web", false], ["docs", "internal_plus_web", true]
    ] as const) {
      await expect(service.startRun(run.projectId, actor, {
        researchFocus: "Market readiness", sources: [source], outputFormat: "full_report", privacyMode, webSearchEnabled
      })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not infer web search outcomes from legacy completion flags", async () => {
    const { service, run, prisma } = createService();
    const actor = { userId: run.createdByUserId, orgId: run.orgId };
    const web = { ...run, sourcesJson: ["docs", "web"], privacyMode: "internal_plus_web", webSearchRequested: true };
    prisma.deepResearchRun.findUnique.mockResolvedValue(web);
    expect((await service.getRun(run.projectId, run.id, actor)).webSearchStatus).toBeNull();
    for (const status of ["used", "no_results"] as const) {
      prisma.deepResearchRun.findUnique.mockResolvedValue({ ...web, webSearchUsed: status === "used",
        statsJson: { ...run.statsJson, webSearchStatus: status } });
      expect((await service.getRun(run.projectId, run.id, actor)).webSearchStatus).toBe(status);
    }
  });

  it("persists explicit privacy, web choice, and initial real progress", async () => {
    const { service, prisma, run } = createService({
      DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.1
    }, false, "openai");
    expect((await service.getUsage(run.projectId, { userId: run.createdByUserId, orgId: run.orgId })).webSearch)
      .toEqual({ available: true, reason: null });
    const created = await service.startRun(
      "33333333-3333-4333-8333-333333333333",
      { userId: "44444444-4444-4444-8444-444444444444", orgId: "22222222-2222-4222-8222-222222222222" },
      { researchFocus: "market readiness", sources: ["docs", "web"], outputFormat: "full_report", privacyMode: "internal_plus_web", webSearchEnabled: true }
    );

    expect(prisma.deepResearchRun.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      privacyMode: "internal_plus_web",
      webSearchRequested: true,
      progressPercent: 0,
      progressStage: "queued"
    }) });
    expect(created.progress).toEqual({ percent: 0, stage: "queued" });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("counts failed attempts against the monthly quota", async () => {
    const { service, prisma } = createService();
    await service.getUsage(
      "33333333-3333-4333-8333-333333333333",
      { userId: "44444444-4444-4444-8444-444444444444", orgId: "22222222-2222-4222-8222-222222222222" }
    );
    const where = prisma.deepResearchRun.count.mock.calls.at(-1)?.[0].where;
    expect(where).toEqual(expect.objectContaining({ projectId: "33333333-3333-4333-8333-333333333333" }));
    expect(where).not.toHaveProperty("status");
    expect(where.NOT).toEqual({ status: "failed", startedAt: null });
  });

  it("persists a retryable domain failure when dispatch is rejected", async () => {
    const { service, prisma, jobs, run } = createService();
    prisma.deepResearchRun.updateMany = vi.fn().mockResolvedValue({ count: 1 });
    jobs.enqueue.mockRejectedValue(new Error("Queue unavailable"));
    await service.startRun(run.projectId, { userId: run.createdByUserId, orgId: run.orgId }, {
      researchFocus: "release readiness", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false
    });
    await vi.waitFor(() => expect(prisma.deepResearchRun.updateMany).toHaveBeenCalledWith({
      where: { id: run.id, projectId: run.projectId, status: "queued" },
      data: expect.objectContaining({ status: "failed", progressStage: "failed", errorMessage: expect.stringContaining("Start research again") })
    }));
  });

  it("returns the queued run without waiting for inline research execution", async () => {
    const { service, jobs } = createService();
    let finishJob!: () => void;
    jobs.enqueue.mockReturnValueOnce(new Promise<void>((resolve) => { finishJob = resolve; }));

    const started = service.startRun(
      "33333333-3333-4333-8333-333333333333",
      { userId: "44444444-4444-4444-8444-444444444444", orgId: "22222222-2222-4222-8222-222222222222" },
      { researchFocus: "release readiness", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false }
    );

    await expect(Promise.race([
      started,
      new Promise((_, reject) => setTimeout(() => reject(new Error("startRun waited for inline execution")), 100))
    ])).resolves.toEqual(expect.objectContaining({ status: "queued" }));
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    finishJob();
  });

  it("saves one idempotent, manager-authorized Memory artifact and returns its destination", async () => {
    const { service, prisma, projectService } = createService();
    const actor = { userId: "44444444-4444-4444-8444-444444444444", orgId: "22222222-2222-4222-8222-222222222222" };
    const saved = await service.addToMemory("33333333-3333-4333-8333-333333333333", "11111111-1111-4111-8111-111111111111", actor);
    const retried = await service.addToMemory("33333333-3333-4333-8333-333333333333", "11111111-1111-4111-8111-111111111111", actor);

    expect(projectService.ensureProjectMemberCanManageTeamContext).toHaveBeenCalledTimes(2);
    expect(prisma.projectContextEntry.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { deepResearchRunId: "11111111-1111-4111-8111-111111111111" },
      create: expect.objectContaining({ deepResearchRunId: "11111111-1111-4111-8111-111111111111", source: "generated",
        lineageJson: { __lineage: { v: 1, refs: expect.arrayContaining([projectPin, versionPin,
          { kind: "research", id: "11111111-1111-4111-8111-111111111111", hash: lineageDigest(results) }]) } } })
    }));
    expect(retried.memoryEntryId).toBe(saved.memoryEntryId);
    expect(saved.destination.route).toBe("/memory/context/55555555-5555-4555-8555-555555555555");
  });

  it("projects clickable source labels without exposing raw chunk identifiers", () => {
    const projected = buildDeepResearchSources([
      {
        evidenceId: "chunk-secret",
        sourceType: "document_chunk",
        title: "Product brief",
        excerpt: "Evidence",
        whySelected: "match",
        confidence: 0.9,
        sourcePrecedence: "uploaded_document",
        citationRef: { type: "document_chunk", id: "chunk-secret", label: "Product brief 66666666-6666-4666-8666-666666666666" },
        openTarget: { targetType: "document_section", targetRef: { documentId: "77777777-7777-4777-8777-777777777777" } },
        trace: {}
      }
    ] as any, [{ title: "Public benchmark", url: "https://example.com/report", snippet: "Public" }]);

    expect(projected).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Product brief", href: "/memory/docs/77777777-7777-4777-8777-777777777777/view" }),
      expect.objectContaining({ label: "Public benchmark", href: "https://example.com/report" })
    ]));
    expect(JSON.stringify(projected)).not.toContain("chunk-secret");
    expect(projected[0].label).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{27}/i);
  });

  it("treats selected Communications and GitHub sources as retrieval instructions", async () => {
    const prisma = {
      communicationMessageChunk: {
        findMany: vi.fn().mockResolvedValue([{
          id: "comm-chunk-1",
          messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          provider: "fireflies_ai",
          content: "Pilot readiness review requires a live walkthrough before onboarding.",
          contextualContent: null,
          lexicalContent: "pilot readiness live walkthrough onboarding",
          projectId: "33333333-3333-4333-8333-333333333333", connectorId: "ff",
          metadataJson: { sourceBodyHash: "pilot-rev-1" },
          message: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bodyHash: "pilot-rev-1", senderLabel: "Product lead", providerPermalink: null, projectId: "33333333-3333-4333-8333-333333333333",
            connectorId: "ff", threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", provider: "fireflies_ai", isDeletedByProvider: false },
          thread: { subject: "Pilot readiness review", rawMetadataJson: {}, provider: "fireflies_ai",
            connectorId: "ff", projectId: "33333333-3333-4333-8333-333333333333" },
          connector: { accountLabel: "Fireflies QA", provider: "fireflies_ai", projectId: "33333333-3333-4333-8333-333333333333", status: "connected" }
        }])
      },
      gitHubEngineeringEvidence: {
        findMany: vi.fn().mockResolvedValue([{
          id: "github-evidence-1",
          projectId: "33333333-3333-4333-8333-333333333333",
          evidenceType: "github_commit",
          title: "Fix beta onboarding reliability",
          summary: "Release readiness fixes for the beta pilot",
          repositoryOwner: "orchestra",
          repositoryName: "app",
          branch: "mvp-beta-beta",
          sha: "abcdef1",
          status: "success",
          sourceUrl: "https://github.com/orchestra/app/commit/abcdef1",
          mappedUser: null
        }])
      }
    } as any;

    const cards = await collectExplicitDeepResearchSourceCards(
      prisma,
      {} as any,
      "33333333-3333-4333-8333-333333333333",
      "five-customer beta pilot readiness",
      new Set(["docs", "slack", "github"])
    );

    expect(prisma.communicationMessageChunk.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "33333333-3333-4333-8333-333333333333" })
    }));
    expect(prisma.gitHubEngineeringEvidence.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "33333333-3333-4333-8333-333333333333", evidenceStatus: "active" })
    }));
    expect(cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceType: "communication_message", title: expect.stringContaining("Fireflies.ai") }),
      expect.objectContaining({ sourceType: "github_evidence", openTarget: expect.objectContaining({ targetType: "github_evidence" }) })
    ]));
  });

  it("does not present unrelated recent communication or GitHub rows as matching evidence", async () => {
    const prisma = {
      communicationMessageChunk: {
        findMany: vi.fn().mockResolvedValue([{
          id: "comm-unrelated",
          messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          provider: "slack",
          content: "Lunch menu and office coffee order.",
          contextualContent: null,
          lexicalContent: "lunch menu office coffee",
          message: { senderLabel: "Office", providerPermalink: null },
          thread: { subject: "Social", rawMetadataJson: {} },
          connector: { accountLabel: "Slack" }
        }])
      },
      gitHubEngineeringEvidence: {
        findMany: vi.fn().mockResolvedValue([{
          id: "github-unrelated",
          evidenceType: "github_commit",
          title: "Update icon padding",
          summary: "Cosmetic icon adjustment",
          repositoryOwner: "orchestra",
          repositoryName: "app",
          branch: "main",
          sha: "abcdef1",
          status: "success",
          sourceUrl: null,
          mappedUser: null
        }])
      }
    } as any;

    const cards = await collectExplicitDeepResearchSourceCards(
      prisma,
      { MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack"] } as any,
      "33333333-3333-4333-8333-333333333333",
      "enterprise authentication threat model",
      new Set(["slack", "github"])
    );

    expect(cards).toEqual([]);
    expect(JSON.stringify(cards)).not.toContain("recent-source fallback");
  });

  it("uses recall-preserving content terms for complete-corpus communication and GitHub search", async () => {
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      communicationMessageChunk: { findMany: vi.fn().mockResolvedValue([]) },
      gitHubEngineeringEvidence: { findMany: vi.fn().mockResolvedValue([]) }
    } as any;

    await collectExplicitDeepResearchSourceCards(
      prisma,
      { MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack"] } as any,
      "33333333-3333-4333-8333-333333333333",
      "What did Slack say about OAuth replay in GitHub evidence?",
      new Set(["slack", "github"])
    );

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [sql] of prisma.$queryRaw.mock.calls as Array<[{ values: unknown[] }]>) {
      expect(sql.values).toEqual(expect.arrayContaining(["oauth OR replay"]));
    }
  });

  it("fails closed for unclassified source domains", () => {
    const cards = filterCardsBySources([{
      evidenceId: "unknown-1",
      sourceType: "mystery_provider_payload",
      title: "Unknown",
      excerpt: "Should not leak into a selected-source report",
      whySelected: "unknown",
      confidence: 0.5,
      sourcePrecedence: "unknown",
      trace: {}
    } as any], new Set(["docs"]));
    expect(cards).toEqual([]);
  });

  it("drops findings and actions whose claimed citations do not resolve", () => {
    const grounded = groundDeepResearchOutput({
      executiveSummary: "Claimed summary",
      findings: [
        { category: "RISK", severity: "HIGH", title: "Grounded", description: "Supported", sources: "E1" },
        { category: "RISK", severity: "HIGH", title: "Invented", description: "Unsupported", sources: "E99" }
      ],
      marketContext: [],
      expansionOpportunities: [],
      recommendedActions: [
        { priority: "THIS WEEK", action: "Grounded action", source: "E1" },
        { priority: "THIS WEEK", action: "Invented action", source: "W22" }
      ]
    }, [{ evidenceId: "e1", title: "Review record", excerpt: "Grounded. Supported. Grounded action." } as any], []);
    expect(grounded.findings).toEqual([expect.objectContaining({ title: "Grounded", sources: "E1" })]);
    expect(grounded.recommendedActions).toEqual([expect.objectContaining({ action: "Grounded action", source: "E1" })]);
  });

  it("does not accept a valid citation ID with no supplied evidence text", () => {
    const grounded = groundDeepResearchOutput({
      executiveSummary: "Claimed summary",
      findings: [{ category: "RISK", severity: "HIGH", title: "Grounded", description: "Supported", sources: "E1" }],
      marketContext: [], expansionOpportunities: [],
      recommendedActions: [{ priority: "THIS WEEK", action: "Grounded action", source: "E1" }]
    }, [{ evidenceId: "e1", title: "Grounded", excerpt: "" } as any], []);
    expect(grounded.findings).toEqual([]);
    expect(grounded.recommendedActions).toEqual([]);
  });

  it("ships the additive progress, privacy, and one-run-one-artifact migration", () => {
    const sql = readFileSync(resolve("prisma/migrations/20260820103000_deep_research_truth_contract/migration.sql"), "utf8");
    expect(sql).toContain('"privacy_mode"');
    expect(sql).toContain('"progress_percent"');
    expect(sql).toContain('"deep_research_run_id"');
    expect(sql).toContain("CREATE UNIQUE INDEX");
  });

  it("ships the evidence-backed GitHub full-text index used by complete-corpus retrieval", () => {
    const sql = readFileSync(resolve("prisma/migrations/20260823090000_socrates_full_corpus_github_search/migration.sql"), "utf8");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS");
    expect(sql).toContain("github_engineering_evidence_lexical_content_idx");
    expect(sql).toContain("to_tsvector");
  });
});
