import { describe, expect, it, vi } from "vitest";
import { startSparseBackfill } from "../src/lib/retrieval/sparse/backfill.js";
import { startDecisionRecovery } from "../src/lib/jobs/decision-recovery.js";
import { startEmbeddedWorker } from "../src/lib/jobs/embedded-worker.js";

vi.mock("../src/lib/jobs/queue.js", () => ({
  BullMqDispatcher: class {},
  registerWorker: vi.fn(() => ({ on: vi.fn(), once: vi.fn() }))
}));

vi.mock("../src/lib/retrieval/sparse/backfill.js", () => ({ startSparseBackfill: vi.fn(() => vi.fn()) }));
vi.mock("../src/lib/jobs/decision-recovery.js", () => ({ startDecisionRecovery: vi.fn(() => vi.fn()) }));

vi.mock("../src/lib/jobs/handlers.js", () => ({
  createJobHandlers: vi.fn(() => ({}))
}));

describe("embedded BullMQ worker", () => {
  it("stays disabled by default", () => {
    const context = { env: { ORCHESTRA_EMBED_WORKER: false } } as never;
    expect(startEmbeddedWorker(context)).toBeNull();
    expect(startSparseBackfill).not.toHaveBeenCalled();
    expect(startDecisionRecovery).not.toHaveBeenCalled();
  });

  it("registers the existing worker against the API context when enabled", async () => {
    const { registerWorker, BullMqDispatcher } = await import("../src/lib/jobs/queue.js");
    const context = {
      env: { ORCHESTRA_EMBED_WORKER: true, QUEUE_PREFIX: "orchestra" },
      prisma: {},
      jobs: Object.create(BullMqDispatcher.prototype),
      logger: { error: vi.fn(), warn: vi.fn() }
    } as never;

    const worker = startEmbeddedWorker(context);
    expect(worker).not.toBeNull();
    const [event, onError] = vi.mocked(worker!.on).mock.calls[0] as unknown as [string, (error: Error) => void];
    expect(event).toBe("error");
    const diagnostic = "/private/local-vault/project-id private-sentinel";
    onError(Object.assign(new Error(diagnostic), { code: diagnostic, cause: new Error(diagnostic) }));
    expect((context as any).logger.error).toHaveBeenCalledWith({ code: "handler_failed" }, "embedded_worker_error");
    expect(registerWorker).toHaveBeenCalledWith(context, "orchestra-jobs", {});
    const { prisma, jobs, env } = context;
    expect(startSparseBackfill).toHaveBeenCalledWith(prisma, expect.any(Function));
    expect(startDecisionRecovery).toHaveBeenCalledWith(prisma, jobs, env, expect.any(Function));
    expect(worker!.once).toHaveBeenCalledWith("closed", vi.mocked(startSparseBackfill).mock.results[0].value);
    expect(worker!.once).toHaveBeenCalledWith("closed", vi.mocked(startDecisionRecovery).mock.results[0].value);
  });
});
