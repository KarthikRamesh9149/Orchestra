import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { DeepResearchService } from "../src/modules/deep-research/service.js";

function fixture(status: "queued" | "running" | "failed") {
  const actor = { userId: randomUUID(), orgId: randomUUID() };
  const projectId = randomUUID(), id = randomUUID();
  const identity = { ...actor, sessionId: randomUUID(), organizationMembershipId: randomUUID(),
    accessExpiresAt: Math.floor(Date.now() / 1000) + 60 };
  const run = {
    id, projectId, orgId: actor.orgId, createdByUserId: actor.userId, status,
    researchFocus: "Confidential launch", sourcesJson: ["docs"], outputFormat: "full_report", privacyMode: "internal_only",
    progressPercent: status === "queued" ? 0 : 40, progressStage: status === "running" ? "evidence_ready" : status,
    errorMessage: status === "failed" ? "Earlier failure" : null, resultsJson: null,
    createdAt: new Date(), completedAt: status === "failed" ? new Date() : null,
    startedAt: status === "queued" ? null : new Date(), webSearchRequested: false, webSearchUsed: false,
    leaseOwnerToken: status === "running" ? randomUUID() : null,
    leaseExpiresAt: status === "running" ? new Date(Date.now() + 60_000) : null
  };
  const events: string[] = [];
  const audit = { recordWithClient: vi.fn(async () => { events.push("audit"); }) };
  const jobs = { enqueue: vi.fn(async () => {}) };
  const reader = vi.fn(async () => [{ id: actor.userId }]);
  const pin = vi.fn(async () => {
    events.push("pin");
    return [{ id: actor.userId, expiresAt: new Date(Date.now() + 60_000) }];
  });
  const db = {
    $queryRaw: reader,
    deepResearchRun: { findUnique: async () => structuredClone(run) },
    $transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => {
      const staged = structuredClone(run);
      const scope = { id, projectId, orgId: actor.orgId, createdByUserId: actor.userId };
      const matches = (where: typeof scope) => Object.entries(scope).every(([key, value]) =>
        where[key as keyof typeof scope] === value);
      const result = await write({
        $queryRaw: pin,
        deepResearchRun: {
          updateMany: async ({ where, data }: { where: typeof scope & { status: { in: string[] } }; data: object }) => {
            if (!matches(where) || !where.status.in.includes(run.status)) return { count: 0 };
            Object.assign(staged, data);
            events.push("cancel");
            return { count: 1 };
          },
          findUnique: async ({ where }: { where: typeof scope }) => matches(where) ? staged : null
        }
      });
      Object.assign(run, staged);
      return result;
    })
  };
  const service = new DeepResearchService(db as never, { BETA_DEEP_RESEARCH_ENABLED: true } as never,
    {} as never, {} as never, {} as never, { ensureProjectAccess: vi.fn() } as never, audit as never, {} as never, jobs);
  const stop = (caller = actor, target = projectId) => withAuthenticatedRequest({ ...identity, ...caller },
    () => service.cancelRun(target, id, caller));
  return { actor, identity, run, stop, events, audit, jobs, get: () => service.getRun(projectId, id, actor) };
}

describe("Deep Research cancellation", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["queued", "running"] as const)("stops a %s run once, conserving its original quota state", async status => {
    const f = fixture(status);
    const startedAt = f.run.startedAt;
    const first = await f.stop();
    expect(first).toMatchObject({ status: "failed", progress: { stage: "cancelled" }, results: null });
    expect(first.error).toContain("may still finish");
    expect(f.run).toMatchObject({ startedAt, leaseOwnerToken: null, leaseExpiresAt: null });
    expect(f.run.completedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(first)).not.toMatch(/leaseOwnerToken|leaseExpiresAt|__lineage/);
    expect(await f.stop()).toEqual(first);
    expect(await f.get()).toEqual(first);
    expect(f.events.slice(0, 3)).toEqual(["cancel", "audit", "pin"]);
    expect(f.audit.recordWithClient).toHaveBeenCalledOnce();
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("preserves a real terminal failure and creates no cancellation receipt", async () => {
    const f = fixture("failed");
    const before = structuredClone(f.run);
    expect(await f.stop()).toEqual(await f.get());
    expect(f.run).toEqual(before);
    expect(f.audit.recordWithClient).not.toHaveBeenCalled();
  });

  it("restricts cancellation to the exact original creator, tenant and project", async () => {
    const f = fixture("running");
    const before = structuredClone(f.run);
    for (const command of [
      () => f.stop({ ...f.actor, userId: randomUUID() }),
      () => f.stop({ ...f.actor, orgId: randomUUID() }),
      () => f.stop(f.actor, randomUUID())
    ]) await expect(command()).rejects.toMatchObject({ code: "deep_research_not_found" });
    expect(f.run).toEqual(before);
    expect(f.audit.recordWithClient).not.toHaveBeenCalled();
  });

  it("rolls back a stop when the access token expires while writing the receipt", async () => {
    vi.useFakeTimers();
    const f = fixture("running");
    const before = structuredClone(f.run);
    f.audit.recordWithClient.mockImplementationOnce(async () => { vi.setSystemTime(f.identity.accessExpiresAt * 1000); });
    await expect(f.stop()).rejects.toMatchObject({ code: "access_token_expired" });
    expect(f.run).toEqual(before);
  });
});
