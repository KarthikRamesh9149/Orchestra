import type { Prisma } from "@prisma/client";
import { workerErrorCode } from "./worker-errors.js";
import { isDeepStrictEqual } from "node:util";
import { Queue, Worker } from "bullmq";
import { AppError } from "../../app/errors.js";
import { projectionProposalSelect, requireProjectedChange } from "../../modules/brain/projection.js";
import { sharedDashboardJob, sharedDecisionProjection, sharedDocumentJob, sharedSourceRefresh } from "./handlers.js";
import Redis from "ioredis";
import type { AppContext } from "../../types/index.js";
import { JobNames, type DocumentDelivery, type DocumentStageDelivery, type BrainStage, type ClaimedRefresh, type DecisionAttempt, type DecisionProjection, type SourceRefresh, type JobDispatcher, type JobName } from "./types.js";
import type { AppEnv } from "../../config/env.js";
import { assertProductionQueueMode, getJobExecutionPolicy } from "./policy.js";
import { normalizeCorrelationId, resolveRequestId } from "../observability/correlation.js";

// Only the first argument comes from job.data. All other arguments are worker-owned.
export type JobHandler = (payload: unknown, issued?: ClaimedRefresh, dashboardTx?: Prisma.TransactionClient,
  documentDelivery?: DocumentDelivery, decision?: DecisionAttempt) => Promise<void>;

export type WorkerJobDescriptor = {
  id?: string;
  name: string;
  data: unknown;
  attemptsMade?: number;
  opts?: { attempts?: number };
};

export function buildWorkerObservation(job: WorkerJobDescriptor) {
  const jobId = normalizeCorrelationId(job.id) ?? "unassigned";
  const payloadRequestId =
    job.data && typeof job.data === "object" ? normalizeCorrelationId((job.data as { requestId?: unknown }).requestId) : null;
  const attempt = (job.attemptsMade ?? 0) + 1;
  return {
    requestId: payloadRequestId ?? resolveRequestId(job.id),
    jobId,
    attempt,
    attemptClass: attempt > 1 ? "retry" : "initial",
    maxAttempts: job.opts?.attempts ?? 1
  } as const;
}

export function normalizeBullMqJobId(idempotencyKey: string): string {
  // BullMQ reserves ":" inside custom job ids. Keep deterministic idempotency while using a safe alphabet.
  return idempotencyKey.replace(/:/g, "|");
}

export class InlineJobDispatcher implements JobDispatcher {
  constructor(
    public handlers: Partial<Record<JobName, JobHandler>>,
    private readonly env?: AppEnv
  ) {
    if (env) {
      assertProductionQueueMode(env);
    }
  }

  async enqueue<TPayload>(name: JobName, payload: TPayload) {
    if (this.env) {
      assertProductionQueueMode(this.env);
    }
    const handler = this.handlers[name];
    if (!handler) {
      throw new Error(`No inline handler registered for job ${name}`);
    }

    await handler(payload);
  }
}

export class BullMqDispatcher implements JobDispatcher {
  private readonly queue: InstanceType<typeof Queue>;

  constructor(
    redisUrl: string,
    queueName: string,
    private readonly env: AppEnv
  ) {
    this.queue = new Queue(queueName, {
      // Publishers must fail promptly; only worker blocking connections retry indefinitely.
      connection: new (Redis as any)(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 5000, commandTimeout: 10_000 })
    });
  }

  enqueueProjection(projection: DecisionProjection, retry = false, beforeMutation?: () => Promise<void>, spentAttempts = 0) {
    // Only a missing delivery may spend the remaining SQL attempt budget.
    // A retained failure must still require its explicit operator retry.
    if (spentAttempts && retry) throw retryUnavailable();
    return this.enqueueRetained(projection, retry, beforeMutation, beforeMutation, spentAttempts);
  }

  async hasProjection(projection: DecisionProjection) {
    return Boolean(await this.retainedJob(projection));
  }

  enqueueSourceRefresh(refresh: SourceRefresh, retry = false) {
    return this.enqueueRetained(refresh, retry);
  }

  enqueueBrainStage(refresh: BrainStage, retry = false) {
    return this.enqueueRetained(refresh, retry);
  }

  async enqueueDocumentStage(stage: DocumentStageDelivery, beforeMutation?: () => Promise<void>): Promise<"scheduled"> {
    const descriptor = sharedDocumentJob({ name: stage.name, data: stage.payload });
    if (!descriptor || !isDeepStrictEqual(descriptor, stage)) throw projectionMismatch();
    // An unclaimed SQL receipt cannot correspond to a completed producer.
    // A retained failed entry may have exhausted its deliveries before claim.
    const result = await this.enqueueRetained(stage, true, beforeMutation, beforeMutation);
    if (result !== "scheduled") throw retryUnavailable();
    return result;
  }

  private async retainedJob({ name, payload, idempotencyKey }: DecisionProjection | SourceRefresh | BrainStage | DocumentStageDelivery) {
    const id = normalizeBullMqJobId(idempotencyKey);
    const job = await this.queue.getJob(id);
    if (job && (job.id !== id || job.name !== name || !isDeepStrictEqual(job.data, payload))) {
      throw projectionMismatch();
    }
    return job;
  }

  private async enqueueRetained(delivery: DecisionProjection | SourceRefresh | BrainStage | DocumentStageDelivery,
    retry: boolean, beforeAdd?: () => Promise<void>, beforeRetry?: () => Promise<void>, spentAttempts = 0) {
    const { name, payload, idempotencyKey } = delivery;
    const retained = () => this.retainedJob(delivery);
    let job = await retained();
    const missing = !job;
    if (!job) {
      if (beforeAdd) await beforeAdd();
      await this.enqueue(name, payload, idempotencyKey, spentAttempts);
      // Queue.add returns the caller's data even when a concurrent insert won.
      // Always check the actual winner before acknowledging the handoff.
      job = await retained();
    }
    if (!job) throw retryUnavailable();
    let state: string = await job.getState();
    if (state === "failed" && !missing && retry) {
      if (beforeRetry) await beforeRetry();
      try {
        // BullMQ's atomic reprocess script moves only a member of the failed set.
        // Re-adding the same id silently leaves a retained failure in that set.
        await job.retry("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
        return "scheduled" as const;
      } catch (error) {
        const winner = await retained();
        if (!winner) throw error;
        state = await winner.getState();
        if (state === "failed") throw error;
      }
    }
    if (state === "completed") return "completed" as const;
    if (["active", "waiting", "delayed", "prioritized"].includes(state) ||
        (state === "paused" && "proposalId" in payload)) return "scheduled" as const;
    throw retryUnavailable();
  }

  async enqueue<TPayload>(name: JobName, payload: TPayload, idempotencyKey: string, spentAttempts = 0) {
    const policy = getJobExecutionPolicy(name, this.env);
    if (!Number.isSafeInteger(spentAttempts) || spentAttempts < 0 || spentAttempts >= policy.attempts) {
      throw retryUnavailable();
    }
    await this.queue.add(name, payload, {
      jobId: normalizeBullMqJobId(idempotencyKey),
      attempts: policy.attempts - spentAttempts,
      backoff: {
        type: "exponential",
        delay: policy.backoffMs
      },
      removeOnComplete: 100,
      removeOnFail: 100
    });
  }
}

function projectionMismatch() {
  return new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
}

function retryUnavailable() {
  return new AppError(409, "Projection cannot be retried", "proposal_projection_retry_unavailable");
}

export async function runSharedJob(context: AppContext, job: WorkerJobDescriptor, handler: JobHandler) {
  const dashboard = sharedDashboardJob(job);
  if (dashboard) {
    const { idempotencyKey, payload } = dashboard;
    if (job.id !== normalizeBullMqJobId(idempotencyKey)) throw projectionMismatch();
    const db = context.prisma;
    const row = await db.jobRun.findUnique({ where: { idempotencyKey } });
    if (!row || row.jobType !== job.name || row.idempotencyKey !== idempotencyKey ||
        !isDeepStrictEqual(row.payloadJson, payload)) throw projectionMismatch();
    if (row.status === "completed") return;
    if (row.status === "dead") throw retryUnavailable();
    // A broker can deliver the same message after a stall. Only the latest
    // SQL attempt may commit projections. A loser rolls back all its writes.
    const identity = { id: row.id, jobType: job.name, idempotencyKey, payloadJson: { equals: payload } };
    const claimed = await db.jobRun.updateMany({
      where: { ...identity, status: row.status, attemptCount: row.attemptCount },
      data: { status: "running", startedAt: new Date(), finishedAt: null, lastError: null, attemptCount: { increment: 1 } }
    });
    if (claimed.count !== 1) throw projectionMismatch();
    const current = { ...identity, status: "running" as const, attemptCount: row.attemptCount + 1 };
    try {
      await db.$transaction(async tx => {
        await handler(payload, undefined, tx);
        const finished = await tx.jobRun.updateMany({ where: current,
          data: { status: "completed", finishedAt: new Date(), lastError: null } });
        if (finished.count !== 1) throw projectionMismatch();
      }, { timeout: 30000 });
    } catch (error) {
      await db.jobRun.updateMany({ where: current,
        data: { status: "failed", finishedAt: new Date(), lastError: workerErrorCode(error) } });
      throw error;
    }
    return;
  }
  const document = sharedDocumentJob(job);
  if (document) {
    const { name, payload, idempotencyKey } = document;
    if (job.id !== normalizeBullMqJobId(idempotencyKey)) throw projectionMismatch();
    const row = await context.prisma.jobRun.findUnique({ where: { idempotencyKey } });
    if (!row || row.idempotencyKey !== idempotencyKey || row.jobType !== name || row.status === "dead") {
      throw projectionMismatch();
    }
    // Only a completed producer can hold a temporary SQL handoff pointer.
    // The service validates the exact child before any resumed dispatch.
    const handoff = (row.payloadJson as { handoff?: unknown } | null)?.handoff;
    const expected = row.status === "completed" && handoff ? { ...payload, handoff } : payload;
    if (!isDeepStrictEqual(row.payloadJson, expected)) throw projectionMismatch();
    // The database observation must survive any wait in the handler's input
    // checks. A new operator delivery may observe and retry a failed attempt.
    // A delayed one cannot inherit that authority from the intervening failure.
    const anotherAttempt = (job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? 1);
    try {
      return await handler(payload, undefined, undefined, {
        id: row.id, status: row.status, attemptCount: row.attemptCount, anotherAttempt
      });
    } catch (error) {
      // Earlier work can have failed after claim and entered backoff. If
      // every remaining delivery fails before claim, close that exact SQL
      // attempt. Leave wholly unclaimed work available to an authorized
      // upload, and never rewrite the source that just failed access checks.
      if (!anotherAttempt && row.status === "pending" && row.attemptCount > 0) {
        await context.prisma.jobRun.updateMany({
          where: { id: row.id, jobType: name, idempotencyKey, payloadJson: { equals: payload },
            status: "pending", attemptCount: row.attemptCount, finishedAt: null, lastError: row.lastError },
          data: { status: "failed", finishedAt: new Date(), lastError: workerErrorCode(error) }
        });
      }
      throw error;
    }
  }
  const decision = sharedDecisionProjection(job);
  const refresh = decision ? undefined : sharedSourceRefresh(job);
  const projection = decision ?? refresh;
  if (!projection) return handler(job.data);
  const { name, idempotencyKey, payload } = projection;
  if (job.id !== normalizeBullMqJobId(idempotencyKey)) throw projectionMismatch();
  const db = context.prisma;
  const ledger = await db.jobRun.findUnique({ where: { idempotencyKey } });
  if (!ledger || ledger.idempotencyKey !== idempotencyKey || ledger.jobType !== name ||
      !isDeepStrictEqual(ledger.payloadJson, payload)) throw projectionMismatch();
  if (ledger.status === "completed") return;
  if (ledger.status === "dead" || (refresh && ledger.status === "failed")) throw retryUnavailable();

  if (decision && ledger.status === "failed") {
    // A fast broker can deliver while its sender still holds the receipt.
    // A plain read sees the previous failure. Wait on the exact row before
    // deciding whether that sender committed a pending retry reservation.
    const [settled] = await db.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM job_runs WHERE id = ${ledger.id}::uuid AND job_type = ${name}
        AND idempotency_key = ${idempotencyKey} AND payload_json = ${JSON.stringify(payload)}::jsonb
        AND attempt_count = ${ledger.attemptCount} FOR SHARE`;
    if (settled?.status === "completed") return;
    if (settled?.status !== "pending") throw retryUnavailable();
  }

  if (decision) {
    const projection = decision;
    const { projectId, proposalId } = projection.payload;
    const approved = await db.specChangeProposal.findFirst({
      where: {
        id: proposalId, projectId, project: { status: "active" },
        status: "accepted", acceptedAt: { not: null },
        ...(projection.name === JobNames.generateLiveDoc ? {
          acceptedBy: projection.payload.actorUserId, acceptedBrainVersionId: projection.versionId,
          acceptedBrainVersion: { projectId, artifactType: "product_brain", status: { in: ["accepted", "superseded"] },
            acceptedAt: { not: null } }
        } : { acceptedBy: { not: null } })
      },
      select: { ...projectionProposalSelect, acceptedBrainVersion: { select: { payloadJson: true } } }
    });
    if (!approved) throw projectionMismatch();
    if (projection.name === JobNames.generateLiveDoc) requireProjectedChange(approved.acceptedBrainVersion?.payloadJson, approved);
  }

  // The SQL attempt survives Redis eviction and explicit retry. Pass the
  // same identity to the effect transactions and the final acknowledgment.
  const identity = { id: ledger.id, jobType: name, idempotencyKey, payloadJson: { equals: payload } };
  const claim = await db.jobRun.updateMany({
    where: {
      ...identity, attemptCount: ledger.attemptCount,
      // A stalled running attempt may be replaced. A terminal failure
      // cannot grant retry authority, even if it appeared during approval.
      status: ledger.status === "running" ? "running" : "pending"
    },
    data: { status: "running", attemptCount: { increment: 1 }, startedAt: new Date(), finishedAt: null, lastError: null }
  });
  if (claim.count !== 1) throw retryUnavailable();
  const where = { ...identity, status: "running" as const, attemptCount: ledger.attemptCount + 1 };
  try {
    const owner = { id: ledger.id, attemptCount: where.attemptCount };
    if (decision) await handler(payload, undefined, undefined, undefined, { ...decision, claim: owner });
    else if (refresh) await handler(payload, { ...refresh, claim: owner });
    else throw projectionMismatch();
  } catch (error) {
    const terminal = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
    await db.jobRun.updateMany({
      where,
      data: { status: terminal ? "failed" : "pending", finishedAt: terminal ? new Date() : null, lastError: workerErrorCode(error) }
    });
    throw error;
  }
  const completed = await db.jobRun.updateMany({
    where, data: { status: "completed", finishedAt: new Date(), lastError: null }
  });
  if (completed.count !== 1) throw retryUnavailable();
}

export function registerWorker(
  context: AppContext,
  queueName: string,
  handlers: Partial<Record<JobName, JobHandler>>
) {
  assertProductionQueueMode(context.env);
  if (context.env.QUEUE_MODE !== "bullmq") {
    return null;
  }

  const connection = new (Redis as any)(context.env.REDIS_URL, {
    maxRetriesPerRequest: null
  });

  return new Worker(
    queueName,
    async (job: WorkerJobDescriptor) => {
      const startedAt = process.hrtime.bigint();
      const handler = handlers[job.name as JobName];
      if (!handler || !Object.values(JobNames).includes(job.name as JobName)) {
        throw new Error("worker_handler_missing");
      }

      const { requestId, jobId, attempt, attemptClass, maxAttempts } = buildWorkerObservation(job);

      try {
        await runSharedJob(context, job, handler);
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        context.telemetry.increment("orchestra_jobs_total", {
          job_name: job.name,
          status: "completed"
        });
        context.telemetry.observeDuration("orchestra_job_duration_ms", durationMs, {
          job_name: job.name
        });
        context.telemetry.increment("orchestra_worker_attempts_total", {
          job_name: job.name,
          attempt_class: attemptClass,
          status: "completed"
        });
        context.logger.info(
          { requestId, jobId, jobName: job.name, attempt, maxAttempts, durationMs: Number(durationMs.toFixed(2)) },
          "worker_job_completed"
        );
      } catch (error) {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        context.telemetry.increment("orchestra_jobs_total", {
          job_name: job.name,
          status: "failed"
        });
        context.telemetry.observeDuration("orchestra_job_duration_ms", durationMs, {
          job_name: job.name
        });
        context.telemetry.increment("orchestra_worker_attempts_total", {
          job_name: job.name,
          attempt_class: attemptClass,
          status: "failed"
        });
        context.logger.error(
          { code: workerErrorCode(error), jobName: job.name, attempt, maxAttempts, durationMs: Number(durationMs.toFixed(2)) },
          "worker_job_failed"
        );
        // BullMQ stores the thrown message and stack. Do not rethrow the
        // service error, including its cause, provider response or file paths.
        const code = workerErrorCode(error);
        const safe = Object.assign(new Error(code), { code });
        delete safe.stack;
        if (error instanceof Error && error.name === "UnrecoverableError") safe.name = "UnrecoverableError";
        throw safe;
      }
    },
    { connection, concurrency: context.env.WORKER_CONCURRENCY }
  );
}
