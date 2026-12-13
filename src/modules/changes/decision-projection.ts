import { isDeepStrictEqual } from "node:util";
import type { JobRun, Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import { checkDecisionTarget, lockDecisionAttempt } from "../../lib/jobs/decision-attempt.js";
import type { ApplyAttempt } from "../../lib/jobs/types.js";
import { PostgresJobDispatcher } from "../../lib/jobs/postgres.js";
import { transactionClient } from "../../lib/jobs/postgres-worker.js";
import { JobNames, type DecisionProjection, type JobDispatcher } from "../../lib/jobs/types.js";

export function liveDocProjection(projectId: string, proposalId: string, actorUserId: string, versionId: string) {
  return {
    name: JobNames.generateLiveDoc,
    idempotencyKey: jobKeys.generateLiveDoc(projectId, `${versionId}:${proposalId}:accepted_change_applied`),
    payload: { projectId, actorUserId, proposalId, reason: "accepted_change_applied" }
  } as const;
}

// SQL is the recovery ledger. Only initial work may create a row, and a
// post-commit sender cannot overwrite a later worker attempt or its outcome.
async function stageSharedProjection(
  tx: Prisma.TransactionClient,
  enqueueProjection: NonNullable<JobDispatcher["enqueueProjection"]>,
  projection: DecisionProjection,
  retry: boolean,
  parent?: ApplyAttempt
) {
  const { name, payload, idempotencyKey } = projection;
  const where = { idempotencyKey };
  const ledger = retry
    ? await tx.jobRun.findUnique({ where })
    : await tx.jobRun.upsert({
        where, update: {},
        create: { jobType: name, status: "pending", idempotencyKey, payloadJson: payload }
      });
  if (!ledger) return; // An imported approval is not evidence of queued work.
  if (ledger.jobType !== name || ledger.idempotencyKey !== idempotencyKey || !isDeepStrictEqual(ledger.payloadJson, payload)) {
    throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
  }
  if (ledger.status === "completed") return;
  if (ledger.status === "dead") {
    throw new AppError(409, "Projection cannot be retried", "proposal_projection_retry_unavailable");
  }

  const send = async (db: Prisma.TransactionClient) => {
    // A recovery worker may have spent the entire budget and lost its
    // retained Redis entry since the approval committed. Serialize the
    // broker lookup, add or retry and its settlement with SQL claims.
    const lock = async () => {
      if (parent) await lockDecisionAttempt(db, parent);
      const [current] = await db.$queryRaw<Array<{
        status: JobRun["status"]; attempts: number; fault: string | null; started: Date | null; finished: Date | null;
      }>>`
        SELECT status, attempt_count AS attempts, last_error AS fault, started_at AS started, finished_at AS finished
        FROM job_runs WHERE id = ${ledger.id}::uuid AND job_type = ${name} AND idempotency_key = ${idempotencyKey}
          AND payload_json = ${JSON.stringify(payload)}::jsonb FOR NO KEY UPDATE`;
      if (!current || current.status === "dead") {
        throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
      }
      return current;
    };
    const current = await lock();
    if (current.status === "completed") return;
    const explicit = retry && !parent;
    const unchanged = current.status === ledger.status && current.attempts === ledger.attemptCount &&
      current.fault === ledger.lastError && isDeepStrictEqual(current.started, ledger.startedAt) &&
      isDeepStrictEqual(current.finished, ledger.finishedAt);
    // A parent replay may repair an unsent child, but only an explicit
    // retry may rearm a retained failure or replace work after a claim.
    const unclaimed = current.attempts === 0 && current.started == null &&
      ((current.status === "pending" && current.finished == null && current.fault === null) ||
        (parent && current.status === "failed" && current.fault === "dispatch_failed"));
    if (!unchanged || (!explicit && !unclaimed)) {
      if (!parent && current.status === "failed") {
        throw new AppError(409, "Projection cannot be retried", "proposal_projection_retry_unavailable");
      }
      return;
    }
    const fence = {
      id: ledger.id, jobType: name, idempotencyKey, payloadJson: { equals: payload },
      attemptCount: ledger.attemptCount, status: ledger.status
    };
    let outcome: Awaited<ReturnType<typeof enqueueProjection>>;
    try {
      outcome = await enqueueProjection(projection, explicit, async () => {
        // A slow Redis lookup can outlive even a bounded SQL transaction.
        // Verify the reservation again immediately before mutating Redis.
        if (!isDeepStrictEqual(await lock(), current)) {
          throw new AppError(409, "Projection cannot be retried", "proposal_projection_retry_unavailable");
        }
      });
    } catch (error) {
      if (ledger.status === "pending" && !(error instanceof AppError)) {
        await db.jobRun.updateMany({
          where: fence, data: { status: "failed", finishedAt: new Date(), lastError: "dispatch_failed" }
        });
      }
      throw error;
    }
    if (outcome === "completed") {
      await db.jobRun.updateMany({
        where: fence, data: { status: "completed", finishedAt: new Date(), lastError: null }
      });
    } else if (ledger.status === "failed") {
      await db.jobRun.updateMany({
        where: fence, data: { status: "pending", startedAt: null, finishedAt: null, lastError: null }
      });
    }
  };

  return async (db: Prisma.TransactionClient & Partial<Pick<PrismaClient, "$transaction">>) => {
    // The parent handoff already runs in a bounded transaction. Foreground
    // senders receive the root client after their approval has committed.
    if (!db.$transaction) return send(db);
    const failure = await db.$transaction(async client => {
      try { await send(client); }
      catch (error) { return { error }; } // Commit a conditional dispatch failure before reporting it.
    }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
    if (failure) throw failure.error;
  };
}

// Local jobs share the proposal transaction. External queues must only see
// committed state, so return their dispatch to the caller for after commit.
export async function stageDecisionProjection(
  tx: Prisma.TransactionClient,
  jobs: JobDispatcher,
  projectId: string,
  proposalId: string,
  retry: boolean,
  applied?: { versionId: string; acceptedBy: string },
  parent?: ApplyAttempt
) {
  if (parent) {
    checkDecisionTarget(parent, projectId, proposalId);
    if (!applied || !jobs.enqueueProjection) throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
  }
  const projection: DecisionProjection = applied
    ? liveDocProjection(projectId, proposalId, applied.acceptedBy, applied.versionId)
    : { name: JobNames.applyAcceptedChange, idempotencyKey: jobKeys.applyAcceptedChange(proposalId), payload: { projectId, proposalId } };

  if (jobs.enqueueProjection) return stageSharedProjection(tx, jobs.enqueueProjection.bind(jobs), projection, retry, parent);
  const { name, idempotencyKey, payload } = projection;
  const local = jobs instanceof PostgresJobDispatcher ? new PostgresJobDispatcher(transactionClient(tx)) : null;
  if (applied && !local) return;
  if (local) {
    const existing = retry && await tx.desktopJob.findUnique({
      where: { name_idempotencyKey: { name, idempotencyKey } }
    });
    // Do not invent work for a historical or imported approval. The local
    // worker creates the follow-on job and version link in one transaction.
    if (retry && !existing) return;
    if (applied && (!existing || existing.status === "completed")) return;
    if (existing) {
      if (!isDeepStrictEqual(existing.payload, payload)) {
        throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
      }
      // Do not rewrite live worker state or clear a deliberate cancellation.
      if (existing.status === "running" || existing.status === "queued") return;
      const unavailable = () => new AppError(409, "Projection cannot be retried", "proposal_projection_retry_unavailable");
      if (existing.status !== "failed") throw unavailable();
      // Lock the delivery before checking the cancellation FK and receipt.
      // queue.fail may have committed while the sweep skipped a busy ledger.
      // In that interval a retry must neither consume a lease nor invent a row.
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM desktop_jobs WHERE id=${existing.id}::uuid AND name=${name}
          AND idempotency_key=${idempotencyKey} AND status='failed' AND attempts=${existing.attempts}
          AND fence=${existing.fence} AND payload=${JSON.stringify(payload)}::jsonb
          AND owner_token IS NULL AND lease_until IS NULL FOR UPDATE`;
      if (!locked || await tx.desktopJobCancellation.findUnique({ where: { jobId: existing.id } })) throw unavailable();
      const updated = await tx.jobRun.updateMany({
        where: { idempotencyKey, jobType: name, status: "failed", attemptCount: existing.attempts,
          payloadJson: { equals: payload } },
        data: { status: "pending", startedAt: null, finishedAt: null, lastError: null }
      });
      if (updated.count !== 1 || !(await local.retryFailed(existing.id))) throw unavailable();
      return;
    } else {
      await local.enqueue(name, payload, idempotencyKey);
    }
  }
  await tx.jobRun.upsert({
    where: { idempotencyKey },
    update: {},
    create: { jobType: name, status: "pending", idempotencyKey, payloadJson: payload }
  });
  if (retry) {
    await tx.jobRun.updateMany({
      where: { idempotencyKey, jobType: name, status: "failed" },
      data: { status: "pending", startedAt: null, finishedAt: null, lastError: null }
    });
  }
  if (!local) return () => jobs.enqueue(name, payload, idempotencyKey);
}
