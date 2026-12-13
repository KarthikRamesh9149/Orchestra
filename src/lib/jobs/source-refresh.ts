import { isDeepStrictEqual } from "node:util";
import type { JobRun, Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { jobKeys } from "./keys.js";
import { transactionClient } from "./postgres-worker.js";
import { PostgresJobDispatcher } from "./postgres.js";
import { JobNames, type BrainRefresh, type ClaimedRefresh, type JobDispatcher, type SourceRefresh } from "./types.js";

export function sourceRefreshRequest(projectId: string, signature: string): SourceRefresh {
  if (!/^[0-9a-f]{16}$/.test(signature)) throw new AppError(409, "Invalid source refresh signature", "source_refresh_mismatch");
  return { name: JobNames.generateSourcePackage, payload: { projectId },
    idempotencyKey: jobKeys.generateSourcePackage(projectId, signature) };
}

// An upload identifies an ordered document snapshot. A deliberate rebuild
// also includes manual context. Preserve the issuing identity across both.
export async function issueSourceRefresh(
  db: Prisma.TransactionClient, jobs: JobDispatcher, projectId: string, signature: string
) {
  return issueBrainRefresh(db, jobs, sourceRefreshRequest(projectId, signature));
}

// Check ownership after any wait at the project fence. Lock through commit,
// so a replacement cannot take over between this check and publication.
export async function lockBrainRefresh(tx: Prisma.TransactionClient, issued?: ClaimedRefresh) {
  if (!issued?.claim) return;
  const [held] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM job_runs WHERE id = ${issued.claim.id}::uuid AND status = 'running'
      AND job_type = ${issued.name} AND idempotency_key = ${issued.idempotencyKey}
      AND payload_json = ${JSON.stringify(issued.payload)}::jsonb AND attempt_count = ${issued.claim.attemptCount}
    FOR NO KEY UPDATE`;
  if (!held) throw new AppError(409, "Source refresh was replaced", "source_refresh_mismatch");
}

export function checkBrainReceipt(ledger: JobRun, request: BrainRefresh) {
  if (!ledger || ledger.jobType !== request.name || ledger.idempotencyKey !== request.idempotencyKey ||
      !isDeepStrictEqual(ledger.payloadJson, request.payload) || ledger.status === "dead") {
    throw new AppError(409, "Source refresh ledger mismatch", "source_refresh_mismatch");
  }
}

function stageReceipt(tx: Prisma.TransactionClient, { name, idempotencyKey, payload }: BrainRefresh) {
  return tx.jobRun.upsert({
    // Keep a native INSERT ON CONFLICT even on the first concurrent issue.
    // An empty update lets Prisma read then insert, racing on the unique key.
    where: { idempotencyKey }, update: { idempotencyKey },
    create: { jobType: name, idempotencyKey, status: "pending", payloadJson: payload }
  });
}

export async function lockRefreshProject(tx: Prisma.TransactionClient, projectId: string) {
  const [active] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM projects WHERE id = ${projectId}::uuid AND status = 'active' FOR NO KEY UPDATE`;
  if (!active) throw refreshUnavailable();
}

export async function stageBrainRefresh(tx: Prisma.TransactionClient, request: BrainRefresh) {
  const row = await stageReceipt(tx, request);
  checkBrainReceipt(row, request);
  return row;
}

export async function issueBrainRefresh(
  db: Prisma.TransactionClient, jobs: JobDispatcher, request: BrainRefresh,
  options: { retry?: boolean; parent?: { prisma: PrismaClient; issued: ClaimedRefresh } } = {}
) {
  // Publication may already have committed when a replacement claims the
  // parent. Re-fence the handoff itself and stage the SQL child atomically.
  // Redis dispatch must see the committed child, outside this transaction.
  const { parent, retry = false } = options;
  const ledger = parent?.issued.claim ? await parent.prisma.$transaction(async tx => {
    await lockBrainRefresh(tx, parent.issued);
    const child = await stageBrainRefresh(tx, request);
    if (child.status !== "failed" || child.attemptCount !== 0 || child.lastError !== "dispatch_failed") return child;

    // A previous send failed before any handler took this exact child. Only
    // the current owner of its immediate parent may resume that handoff.
    const chain = [JobNames.generateSourcePackage, JobNames.generateClarifiedBrief,
      JobNames.generateBrainGraph, JobNames.generateProductBrain, JobNames.generateLiveDoc];
    if (request.payload.projectId !== parent.issued.payload.projectId ||
        chain[chain.indexOf(parent.issued.name) + 1] !== request.name ||
        (request.name === JobNames.generateLiveDoc && request.payload.reason !== "product_brain_accepted")) {
      throw refreshUnavailable();
    }
    const resumed = await tx.jobRun.updateMany({
      where: { id: child.id, jobType: request.name, idempotencyKey: request.idempotencyKey,
        payloadJson: { equals: request.payload }, status: "failed", attemptCount: 0, lastError: "dispatch_failed" },
      data: { status: "pending", lastError: null, startedAt: null, finishedAt: null }
    });
    if (resumed.count !== 1) throw refreshUnavailable();
    return { ...child, status: "pending" as const };
  }) : await stageReceipt(db, request);
  const dispatch = await prepareBrainRefresh(db, jobs, request, ledger, retry);
  return dispatch(db);
}

// Reserve SQL work and enqueue local jobs inside the caller's authorization
// transaction. A shared dispatcher can only see the committed reservation.
export async function prepareBrainRefresh(
  db: Prisma.TransactionClient, jobs: JobDispatcher, request: BrainRefresh, ledger: JobRun, retry: boolean
): Promise<(committed: Prisma.TransactionClient) => Promise<boolean>> {
  const { name, idempotencyKey, payload } = request;
  const send = request.name === JobNames.generateSourcePackage
    ? jobs.enqueueSourceRefresh && (() => jobs.enqueueSourceRefresh!(request, retry))
    : jobs.enqueueBrainStage && (() => jobs.enqueueBrainStage!(request, retry));
  if (!send && !(jobs instanceof PostgresJobDispatcher)) {
    return async () => {
      await jobs.enqueue(name, payload, idempotencyKey);
      return true;
    };
  }
  checkBrainReceipt(ledger, request);
  if (ledger.status === "completed") return async () => false;
  if (ledger.status === "failed" && !retry) throw refreshUnavailable();
  if (!send) {
    // Desktop retries require its own bounded retry and cancellation checks.
    // Never report an inert retained failure as a newly scheduled delivery.
    if (ledger.status === "failed") throw refreshUnavailable();
    await jobs.enqueue(name, payload, idempotencyKey);
    const retained = await db.desktopJob.findUnique({
      where: { name_idempotencyKey: { name, idempotencyKey } },
      select: { status: true, attempts: true, maxAttempts: true, cancellation: true }
    });
    if (retained?.status === "completed") return async () => false;
    if (!retained || retained.cancellation || (retained.status !== "running" &&
        (retained.status !== "queued" || retained.attempts >= retained.maxAttempts))) {
      throw new AppError(409, "Desktop refresh is unavailable", "source_refresh_unavailable");
    }
    return async () => true;
  }
  const where = { id: ledger.id, jobType: name, idempotencyKey, payloadJson: { equals: payload },
    status: ledger.status, attemptCount: ledger.attemptCount };
  // An exhausted Redis delivery cannot authorize its own retry. Reserve the
  // exact failed SQL attempt first so even a very fast retry sees it pending.
  if (ledger.status === "failed") {
    const armed = await db.jobRun.updateMany({ where,
      data: { status: "pending", startedAt: null, finishedAt: null, lastError: null } });
    if (armed.count !== 1) throw refreshUnavailable();
    where.status = "pending";
  }
  return async committed => {
    let state: "scheduled" | "completed";
    try {
      state = await send();
    } catch (error) {
      if (ledger.status === "failed") {
        // An ambiguous transport failure may have started the next attempt.
        // Restore only a reservation the worker has not taken.
        await committed.jobRun.updateMany({ where, data: {
          status: "failed", startedAt: ledger.startedAt, finishedAt: ledger.finishedAt, lastError: ledger.lastError
        } });
      } else if (ledger.status === "pending" && !(error instanceof AppError)) {
        await committed.jobRun.updateMany({ where, data: { status: "failed", finishedAt: new Date(), lastError: "dispatch_failed" } });
      }
      throw error;
    }
    // A retained, verified success predating the worker receipt can close an
    // orphaned row. Never overwrite an attempt started after this read.
    if (state === "completed") {
      await committed.jobRun.updateMany({ where, data: { status: "completed", finishedAt: new Date(), lastError: null } });
    }
    return state === "scheduled";
  };
}

export function refreshUnavailable() {
  return new AppError(409, "Source refresh cannot be resumed", "source_refresh_unavailable");
}

// Only the signed rebuild route may authorize this transition. Ordinary
// producers must never clear a terminal receipt or a cancellation request.
export async function retryDesktopBrainRefresh(
  prisma: PrismaClient, request: BrainRefresh, previous: JobRun,
  authorize: (tx: Prisma.TransactionClient) => Promise<() => void>
) {
  const { name, idempotencyKey, payload } = request;
  return prisma.$transaction(async tx => {
    // Match the worker's queue-first lock order. FOR UPDATE also orders
    // cancellation inserts, which reference this row by foreign key.
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM desktop_jobs WHERE name = ${name} AND idempotency_key = ${idempotencyKey} FOR UPDATE`;
    if (!row) throw refreshUnavailable();
    await lockRefreshProject(tx, payload.projectId);
    await tx.$queryRaw`SELECT id FROM job_runs WHERE id = ${previous.id}::uuid FOR NO KEY UPDATE`;
    const job = await tx.desktopJob.findUnique({ where: { id: row.id }, include: { cancellation: true } });
    const ledger = await tx.jobRun.findUnique({ where: { idempotencyKey } });
    if (!job || job.cancellation || !isDeepStrictEqual(job.payload, payload) || !ledger || ledger.id !== previous.id) {
      throw refreshUnavailable();
    }
    checkBrainReceipt(ledger, request);
    const verifyExpiry = await authorize(tx);
    // A concurrent signed retry may have won while we waited for this job.
    if (ledger.status === "completed" && job.status === "completed") return false;
    if (ledger.status === "pending" && (job.status === "running" ||
        (job.status === "queued" && job.attempts < job.maxAttempts))) return true;
    if (ledger.status !== "failed" || job.status !== "failed" || job.ownerToken || job.leaseUntil ||
        job.attempts !== previous.attemptCount || job.attempts !== ledger.attemptCount || job.attempts >= job.maxAttempts) {
      throw refreshUnavailable();
    }
    const local = new PostgresJobDispatcher(transactionClient(tx));
    if (!await local.retryFailed(job.id)) throw refreshUnavailable();
    const updated = await tx.jobRun.updateMany({
      where: { id: ledger.id, idempotencyKey, jobType: name, status: "failed", attemptCount: job.attempts,
        payloadJson: { equals: payload } },
      data: { status: "pending", lastError: null, startedAt: null, finishedAt: null }
    });
    if (updated.count !== 1) throw refreshUnavailable();
    verifyExpiry();
    return true;
  }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 120_000 });
}
