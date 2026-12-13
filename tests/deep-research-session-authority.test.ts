import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { DeepResearchService } from "../src/modules/deep-research/service.js";

function fixture() {
  const actor = { userId: randomUUID(), orgId: randomUUID() };
  const identity = { ...actor, organizationMembershipId: randomUUID(), sessionId: randomUUID(),
    accessExpiresAt: Math.floor(Date.now() / 1000) + 60 };
  const projectId = randomUUID(), runId = randomUUID();
  const project = { name: "Retained report", description: null };
  const entries = ["visible", "uncited"].map(bodyHash => ({ id: randomUUID(), source: "manual", bodyHash }));
  const results = {
    executiveSummary: "Private assessment",
    recommendedActions: [{ priority: "IMMEDIATE", action: "Check the launch brief", source: "E1" }],
    stats: { totalSources: 1, slackMessages: 0, commits: 0, docs: 1, webSources: 0, duration: "1s" },
    sources: [{ provider: "Orchestra", kind: "internal", label: "Launch brief", href: null, ref: "E1" }],
    __lineage: { v: 1, refs: [{ kind: "project", id: projectId, hash: lineageDigest(project) },
      ...entries.map(entry => ({ kind: "project_context", id: entry.id, hash: entry.bodyHash }))] }
  };
  const run = {
    id: runId, orgId: actor.orgId, createdByUserId: randomUUID(), projectId,
    status: "completed", researchFocus: "Launch", sourcesJson: ["docs"], outputFormat: "full_report",
    privacyMode: "internal_only", webSearchRequested: false, webSearchUsed: false, progressPercent: 100,
    progressStage: "complete", resultsJson: results, createdAt: new Date(), completedAt: new Date(), updatedAt: new Date()
  };
  const state = { member: true, session: true, includeUncited: true, row: structuredClone(run) as typeof run | null };
  const recommendations = vi.fn(async () => [] as { actionId: string }[]);
  const quota = vi.fn(async () => 1);
  const audit = { recordWithClient: vi.fn(async () => {}) };
  const jobs = { enqueue: vi.fn(async () => {}) };
  const db = {
    project: { findFirst: vi.fn(async () => project) },
    projectMember: { findFirst: vi.fn(async () => state.member ? { projectRole: "dev", project: { orgId: actor.orgId } } : null) },
    refreshToken: { findFirst: vi.fn(async () => state.session ? { id: identity.sessionId } : null) },
    projectContextEntry: { findMany: vi.fn(async () => entries.slice(0, state.includeUncited ? 2 : 1)) },
    deepResearchRun: {
      findUnique: vi.fn(async () => structuredClone(state.row)),
      count: vi.fn(async () => 0),
      create: vi.fn(async () => ({ ...run, createdByUserId: actor.userId, status: "queued", resultsJson: null }))
    },
    deepResearchActionCompletion: { findMany: recommendations },
    $queryRaw: vi.fn(async () => state.member && state.session
      ? [{ id: identity.organizationMembershipId, expiresAt: new Date(Date.now() + 60_000) }] : []),
    $executeRaw: quota,
    $transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>): Promise<unknown> => write(db))
  };
  const service = new DeepResearchService(db as never,
    { BETA_DEEP_RESEARCH_ENABLED: true, DEEP_RESEARCH_MONTHLY_LIMIT: 1 } as never,
    {} as never, {} as never, {} as never, { ensureProjectAccess: vi.fn() } as never, audit as never, {} as never, jobs);
  const get = () => service.getRun(projectId, runId, actor);
  const usage = () => withAuthenticatedRequest(identity, () => service.getUsage(projectId, actor));
  const read = () => withAuthenticatedRequest(identity, get);
  const start = () => withAuthenticatedRequest(identity, () => service.startRun(projectId, actor, {
    researchFocus: "Launch", sources: ["docs"], outputFormat: "full_report", privacyMode: "internal_only", webSearchEnabled: false
  }));
  return { state, db, run, identity, recommendations, read, get, usage, quota, audit, jobs, start };
}

type Scenario = ReturnType<typeof fixture>;
type Change = [string, (fixture: Scenario) => void];
const principalChanges: Change[] = [
  ["logout", ({ state }) => { state.session = false; }],
  ["member removal", ({ state }) => { state.member = false; }],
  ["access expiry", ({ identity }) => { vi.setSystemTime(identity.accessExpiresAt * 1000); }]
];
const accessChanges: Change[] = [
  ...principalChanges,
  ["uncited input withdrawal", ({ state }) => { state.includeUncited = false; }]
];
const reportChanges: Change[] = [
  ...accessChanges,
  ["report deletion", ({ state }) => { state.row = null; }],
  ["report no longer complete", ({ state }) => { state.row!.status = "failed"; }],
  ["replacement under the same timestamp", ({ state }) => { state.row!.resultsJson.executiveSummary = "Other content"; }],
  ["replacement with another valid seal", ({ state }) => { state.row!.resultsJson.__lineage.refs.pop(); }],
  ["changed focus", ({ state }) => { state.row!.researchFocus = "Other focus"; }],
  ["changed creator", ({ state }) => { state.row!.createdByUserId = randomUUID(); }],
  ["tenant reassignment", ({ state }) => { state.row!.orgId = randomUUID(); }]
];

describe("Deep Research report delivery", () => {
  afterEach(() => vi.useRealTimers());

  it.each(accessChanges)("skips recommendation reads after prior %s", async (_name, change) => {
    vi.useFakeTimers();
    const f = fixture();
    change(f);
    await expect(f.read()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.recommendations).not.toHaveBeenCalled();
  });

  it.each(reportChanges)("withholds the entire report after %s during recommendation lookup", async (_name, change) => {
    vi.useFakeTimers();
    const f = fixture();
    f.recommendations.mockImplementationOnce(async () => { change(f); return []; });
    await expect(f.read()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.recommendations).toHaveBeenCalledOnce();
  });

  it("checks expiry after the final lineage and identity queries even without recommendations", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.state.row!.resultsJson.recommendedActions = [];
    f.db.deepResearchRun.findUnique.mockResolvedValueOnce(structuredClone(f.state.row)).mockImplementationOnce(async () => {
      vi.setSystemTime(f.identity.accessExpiresAt * 1000);
      return structuredClone(f.state.row);
    });
    await expect(f.read()).rejects.toMatchObject({ code: "access_token_expired" });
    expect(f.recommendations).not.toHaveBeenCalled();
  });

  it("preserves member reads, per-reader completion and private pins", async () => {
    const f = fixture();
    const dto = await f.read();
    expect(dto.results?.executiveSummary).toEqual("Private assessment");
    expect(JSON.stringify(dto)).not.toMatch(/__lineage|uncited/);
    expect(f.recommendations).toHaveBeenCalledWith({
      where: { runId: f.run.id, userId: f.identity.userId }, select: { actionId: true }
    });
    expect(f.db.refreshToken.findFirst).toHaveBeenCalledTimes(2);
    expect(f.db.projectContextEntry.findMany).toHaveBeenCalledTimes(2);
    await expect(f.get()).resolves.toHaveProperty("status", "completed");
  });

  it("withholds usage and queued progress when the initiating session goes away", async () => {
    const f = fixture();
    f.db.deepResearchRun.count.mockImplementationOnce(async () => { f.state.session = false; return 1; });
    await expect(f.usage()).rejects.toMatchObject({ code: "project_access_denied" });
    f.state.session = true;
    f.db.deepResearchRun.findUnique.mockImplementationOnce(async () => {
      f.state.session = false;
      return { ...f.run, createdByUserId: f.identity.userId, status: "queued" };
    });
    await expect(f.read()).rejects.toMatchObject({ code: "project_access_denied" });
    expect(f.recommendations).not.toHaveBeenCalled();
  });
});

describe("Deep Research admission", () => {
  afterEach(() => vi.useRealTimers());

  it.each(principalChanges)(
    "rechecks after the quota wait for %s", async (name, change) => {
      vi.useFakeTimers();
      const f = fixture();
      f.quota.mockImplementationOnce(async () => { change(f); return 1; });
      await expect(f.start()).rejects.toMatchObject({
        code: name === "access expiry" ? "access_token_expired" : "project_access_denied"
      });
      expect(f.db.deepResearchRun.count).not.toHaveBeenCalled();
      expect(f.db.deepResearchRun.create).not.toHaveBeenCalled();
      expect(f.audit.recordWithClient).not.toHaveBeenCalled();
      expect(f.jobs.enqueue).not.toHaveBeenCalled();
    });

  it("checks the signed actor and rejects a mismatched principal before creating the run", async () => {
    const f = fixture();
    f.identity.userId = randomUUID();
    await expect(f.start()).rejects.toMatchObject({ code: "project_access_denied" });
    expect(f.db.deepResearchRun.create).not.toHaveBeenCalled();
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("rejects expiry during the start receipt and dispatches only on successful commit", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.audit.recordWithClient.mockImplementationOnce(async () => { vi.setSystemTime(f.identity.accessExpiresAt * 1000); });
    await expect(f.start()).rejects.toMatchObject({ code: "access_token_expired" });
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
    f.identity.accessExpiresAt += 60;
    await expect(f.start()).resolves.toHaveProperty("status", "queued");
    expect(f.jobs.enqueue).toHaveBeenCalledOnce();
    expect(f.db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted" });
  });
});
