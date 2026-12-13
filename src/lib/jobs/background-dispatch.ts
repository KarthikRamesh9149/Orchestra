import type { PrismaClient } from "@prisma/client";
import type { JobDispatcher, JobName } from "./types.js";

async function markPendingJobDispatchFailed(
  prisma: Pick<PrismaClient, "jobRun">,
  idempotencyKey: string
) {
  try {
    await prisma.jobRun.updateMany({
      where: {
        idempotencyKey,
        status: "pending"
      },
      data: {
        status: "failed",
        finishedAt: new Date(),
        lastError: "background_dispatch_failed"
      }
    });
  } catch {
    // Best-effort dispatch telemetry must never crash the request path.
  }
}

export function enqueueJobInBackground<TPayload>(
  prisma: Pick<PrismaClient, "jobRun">,
  jobs: JobDispatcher,
  name: JobName,
  payload: TPayload,
  idempotencyKey: string,
  onFailure?: () => Promise<unknown>
) {
  const failed = async () => {
    await markPendingJobDispatchFailed(prisma, idempotencyKey);
    try {
      await onFailure?.();
    } catch {
      // Follow-up telemetry is best effort for both throws and rejections.
    }
  };
  try {
    void Promise.resolve(jobs.enqueue(name, payload, idempotencyKey)).catch(failed);
  } catch {
    void failed();
  }
}
