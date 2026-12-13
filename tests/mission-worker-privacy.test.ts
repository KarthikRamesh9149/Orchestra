import { describe, expect, it, vi } from "vitest";
import { enqueueJobInBackground } from "../src/lib/jobs/background-dispatch.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { MessageIndexingService } from "../src/modules/communications/message-indexing.service.js";
import { MessageIngestionService } from "../src/modules/communications/message-ingestion.service.js";
import { MessageInsightsService } from "../src/modules/communications/message-insights.service.js";
import { ThreadInsightsService } from "../src/modules/communications/thread-insights.service.js";

describe("communication failure records", () => {
  it.each(["dispatch", "index", "message", "thread"] as const)(
    "retains the failure classification without diagnostics for %s", async kind => {
      const jobRun = { upsert: vi.fn(), updateMany: vi.fn(), update: vi.fn() };
      const db = { jobRun } as never;
      const other = {} as never;
      const dependencies = [db, other, other, other, other, other, other, other, other] as const;
      const error = Object.assign(new Error("private.example.invalid/fixture/document"),
        { code: kind === "message" ? "source_access_changed" : "unreviewed-fixture" });
      const input = { projectId: "project", idempotencyKey: "queue-key", messageId: "message", threadId: "thread" };
      if (kind === "dispatch") {
        await new MessageIngestionService(db, other)["markIndexDispatchFailed"](input.idempotencyKey, error);
      } else if (kind === "index") {
        const service = new MessageIndexingService(db, other, other, other);
        vi.spyOn(service, "indexCommunicationMessage").mockRejectedValueOnce(error);
        await expect(service.runIndexJob(input)).rejects.toBe(error);
      } else if (kind === "message") {
        const service = new MessageInsightsService(...dependencies);
        vi.spyOn(service, "classifyMessage").mockRejectedValueOnce(error);
        await expect(service.runClassificationJob(input)).rejects.toBe(error);
      } else {
        const service = new ThreadInsightsService(...dependencies);
        vi.spyOn(service, "classifyThread").mockRejectedValueOnce(error);
        await expect(service.runClassificationJob(input)).rejects.toBe(error);
      }
      const persistence = kind === "dispatch" ? jobRun.updateMany : jobRun.update;
      expect(persistence).toHaveBeenCalledTimes(1);
      expect(persistence.mock.calls[0]![0].data).toMatchObject({
        status: "failed", lastError: kind === "message" ? "source_access_changed" : "handler_failed"
      });
      expect(JSON.stringify(persistence.mock.calls)).not.toContain("private.example.invalid");
    });
});

it.each(["sync", "async", "string"] as const)("classifies %s background dispatch failures without copying diagnostics", async mode => {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const done = vi.fn().mockResolvedValue(null);
  const marker = "orchestra.private.fixture/dispatch";
  const enqueue = () => {
    if (mode === "sync") throw new Error(marker);
    return Promise.reject(mode === "string" ? marker : Object.assign(new Error(marker), { code: marker }));
  };
  enqueueJobInBackground({ jobRun: { updateMany } } as never, { enqueue }, JobNames.classifyThreadInsight, {}, "key", done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(updateMany.mock.calls)).not.toContain(marker);
  expect(updateMany).toHaveBeenCalledWith({ where: { idempotencyKey: "key", status: "pending" },
    data: { status: "failed", finishedAt: expect.any(Date), lastError: "background_dispatch_failed" } });
});

it("ignores a synchronous failure in a background job's follow-up callback", async () => {
  const updateMany = vi.fn().mockRejectedValue(new Error("synthetic database failure"));
  const followup = vi.fn(() => { throw new Error("synthetic callback failure"); });
  enqueueJobInBackground({ jobRun: { updateMany } } as never, { enqueue: async () => { throw new Error("synthetic transport failure"); } },
    JobNames.classifyThreadInsight, {}, "key", followup);
  await vi.waitFor(() => expect(followup).toHaveBeenCalledTimes(1));
  expect(updateMany).toHaveBeenCalledTimes(1);
});
