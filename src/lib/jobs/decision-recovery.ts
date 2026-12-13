import { isDeepStrictEqual } from "node:util";
import { liveDocProjection } from "../../modules/changes/decision-projection.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { projectionProposalSelect, requireProjectedChange } from "../../modules/brain/projection.js";
import { requireApprovalWording } from "../../modules/changes/approval-wording.js";
import { authorizeProjectLineage, proposalLineage, unavailableEvidence } from "../retrieval/lineage.js";
import { lineageDigest } from "../retrieval/lineage-digest.js";
import { hasRecordedApproval } from "../retrieval/source-access.js";
import { sharedDecisionProjection } from "./handlers.js";
import { normalizeBullMqJobId, type BullMqDispatcher } from "./queue.js";
import { JobNames } from "./types.js";

type Delivery = NonNullable<ReturnType<typeof sharedDecisionProjection>>;
type Broker = Pick<BullMqDispatcher, "hasProjection" | "enqueueProjection">;
type Policy = Pick<AppEnv, "BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS" | "BETA_COMMUNICATION_AUTO_APPLY_ENABLED">;

type RecoveryPolicy = Policy & Pick<AppEnv, "JOB_DEFAULT_ATTEMPTS" | "JOB_DEFAULT_BACKOFF_MS">;
type Interrupted = {
  id: string; jobType: string; idempotencyKey: string; payloadJson: Prisma.JsonValue;
  status: "pending" | "running"; attemptCount: number; startedAt: Date; lastError: string | null;
};

const batchSize = 8;
const unclaimed = { status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null } as const;

// A committed instruction never authorizes impersonating its historical
// approver or using their private evidence.
async function checkInputs(tx: Prisma.TransactionClient, job: Delivery, policy: Policy, interrupted = false) {
  const { projectId, proposalId } = job.payload;
  const live = job.name === JobNames.generateLiveDoc;
  const proposal = await tx.specChangeProposal.findFirst({
    where: { id: proposalId, projectId, status: "accepted", acceptedAt: { not: null },
      acceptedBy: live ? job.payload.actorUserId : { not: null },
      ...(!live && interrupted ? {} : { acceptedBrainVersionId: live ? job.versionId : null }) },
    select: { ...projectionProposalSelect, projectId: true, decisionRecord: true, acceptedBrainVersionId: true,
      acceptedBrainVersion: { select: { id: true, projectId: true, artifactType: true,
        status: true, acceptedAt: true, payloadJson: true } } }
  });
  if (!proposal || proposal.id !== proposalId || proposal.projectId !== projectId || !hasRecordedApproval(proposal) ||
      (proposal.proposalType === "decision_change" && !hasRecordedApproval(proposal.decisionRecord ?? undefined))) {
    throw unavailableEvidence();
  }
  requireApprovalWording(proposal);
  if ((!policy.BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS || !policy.BETA_COMMUNICATION_AUTO_APPLY_ENABLED) &&
      (proposal.sourceMessageCount > 0 || proposal.links.some(link => ["message", "thread"].includes(link.linkType)))) {
    throw unavailableEvidence();
  }
  const groups = [proposalLineage(projectId, proposal)];
  if (!live && interrupted && proposal.acceptedBrainVersionId) {
    // The parent may have committed the atomic link and handoff before
    // losing its broker. A missing child could instead be imported history.
    const prior = proposal.acceptedBrainVersion;
    if (!prior || !proposal.acceptedBy || prior.id !== proposal.acceptedBrainVersionId ||
        prior.projectId !== projectId || prior.artifactType !== "product_brain" ||
        !prior.acceptedAt || !["accepted", "superseded"].includes(prior.status)) throw unavailableEvidence();
    requireProjectedChange(prior.payloadJson, proposal);
    const child = liveDocProjection(projectId, proposalId, proposal.acceptedBy, prior.id);
    const stored = await tx.jobRun.findUnique({ where: { idempotencyKey: child.idempotencyKey } });
    if (!stored || stored.jobType !== child.name || stored.status === "dead" ||
        !isDeepStrictEqual(stored.payloadJson, child.payload)) throw unavailableEvidence();
    groups.push([{ kind: "artifact", id: prior.id, hash: lineageDigest(prior.payloadJson) }]);
  }
  if (live) {
    const linked = proposal.acceptedBrainVersion;
    if (!linked || linked.id !== job.versionId || linked.projectId !== projectId || linked.artifactType !== "product_brain" ||
        !linked.acceptedAt || !["accepted", "superseded"].includes(linked.status) || proposal.acceptedBy !== job.payload.actorUserId) {
      throw unavailableEvidence();
    }
    requireProjectedChange(linked.payloadJson, proposal);
    // Live Doc generation uses the current Brain. A newer accepted version
    // must still carry this exact approval and its own authorized inputs.
    const current = await tx.artifactVersion.findFirst({
      where: { projectId, artifactType: "product_brain", status: "accepted" },
      orderBy: { versionNumber: "desc" }, select: { id: true, payloadJson: true, acceptedAt: true }
    });
    if (!current?.acceptedAt) throw unavailableEvidence();
    requireProjectedChange(current.payloadJson, proposal);
    groups.push([{ kind: "artifact", id: current.id, hash: lineageDigest(current.payloadJson) }]);
  }
  if (!(await authorizeProjectLineage(tx, projectId, groups)).every(Boolean)) throw unavailableEvidence();
}

// SKIP LOCKED avoids competing with a foreground claim, approval or another
// recovery pass. Keep the exact receipt locked across the bounded Redis send.
// A process exit rolls back the locks. A concurrent publisher uses the same
// deterministic job id and the dispatcher verifies the actual Redis winner.
async function sendMissing(db: PrismaClient, broker: Broker, policy: Policy, id: string, job: Delivery, signal?: AbortSignal,
  interrupted?: Interrupted) {
  const { name, idempotencyKey, payload } = job;
  if (await broker.hasProjection(job) || signal?.aborted) return;
  const failed = await db.$transaction(async tx => {
    const [locked] = interrupted ? await tx.$queryRaw<Array<{ id: string }>>`
      SELECT j.id FROM job_runs j
      JOIN projects p ON p.id = ${payload.projectId}::uuid AND p.status = 'active'
      JOIN spec_change_proposals s ON s.project_id = p.id AND s.id = ${payload.proposalId}::uuid
      WHERE j.id = ${id}::uuid AND j.job_type = ${name} AND j.idempotency_key = ${idempotencyKey}
        AND j.payload_json = ${JSON.stringify(payload)}::jsonb AND j.status::text = ${interrupted.status}
        AND j.attempt_count = ${interrupted.attemptCount} AND j.started_at = ${interrupted.startedAt}
        AND j.finished_at IS NULL AND j.last_error IS NOT DISTINCT FROM ${interrupted.lastError}
        AND NOT EXISTS (SELECT 1 FROM desktop_jobs d WHERE d.name = j.job_type AND d.idempotency_key = j.idempotency_key)
      FOR NO KEY UPDATE OF j SKIP LOCKED FOR SHARE OF p SKIP LOCKED FOR UPDATE OF s SKIP LOCKED`
      : await tx.$queryRaw<Array<{ id: string }>>`
      SELECT j.id FROM job_runs j
      JOIN projects p ON p.id = ${payload.projectId}::uuid AND p.status = 'active'
      JOIN spec_change_proposals s ON s.project_id = p.id AND s.id = ${payload.proposalId}::uuid
      WHERE j.id = ${id}::uuid AND j.job_type = ${name} AND j.idempotency_key = ${idempotencyKey}
        AND j.payload_json = ${JSON.stringify(payload)}::jsonb AND j.status = 'pending' AND j.attempt_count = 0
        AND j.started_at IS NULL AND j.finished_at IS NULL AND j.last_error IS NULL
        AND NOT EXISTS (SELECT 1 FROM desktop_jobs d WHERE d.name = j.job_type AND d.idempotency_key = j.idempotency_key)
      FOR NO KEY UPDATE OF j SKIP LOCKED FOR SHARE OF p SKIP LOCKED FOR UPDATE OF s SKIP LOCKED`;
    if (!locked) return;
    await tx.$queryRaw`SELECT id FROM spec_change_links
      WHERE spec_change_proposal_id = ${payload.proposalId}::uuid ORDER BY id FOR SHARE`;
    const fence = { id, jobType: name, idempotencyKey, payloadJson: { equals: payload },
      ...(interrupted ? { status: interrupted.status, attemptCount: interrupted.attemptCount,
        startedAt: interrupted.startedAt, finishedAt: null, lastError: interrupted.lastError } : unclaimed) };
    let authorized = false;
    try {
      // The broker lookup may have waited. Recheck the shared evidence
      // after that wait and immediately before attempting the missing add.
      const outcome = await broker.enqueueProjection(job, false, async () => {
        await checkInputs(tx, job, policy, Boolean(interrupted));
        signal?.throwIfAborted();
        authorized = true;
      }, interrupted?.attemptCount);
      if (interrupted && authorized && outcome === "scheduled") {
        // At most one automatic reissue per SQL attempt, even if the
        // replacement disappears before it can claim. A real claim clears
        // this marker. The original worker can still finish until replaced.
        const marked = await tx.jobRun.updateMany({ where: fence, data: { lastError: "decision_redelivered" } });
        if (marked.count !== 1) throw unavailableEvidence();
      }
    } catch (error) {
      if (!authorized || error instanceof AppError) throw error;
      // Match the normal sender's bounded failure path. Never reset attempts
      // or allow a transport error to create an endless automatic retry.
      await tx.jobRun.updateMany({
        where: fence,
        data: { status: "failed", lastError: "dispatch_failed", finishedAt: new Date() }
      });
      return true;
    }
  }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
  if (failed) throw new Error("Decision dispatch failed");
}

export function decisionRecoveryPass(db: PrismaClient, broker: Broker, policy: Policy, onError: () => void, signal?: AbortSignal) {
  let after: string | undefined;
  return async () => {
    // Keyset pagination keeps retained, malformed or temporarily blocked
    // receipts at the head of the queue from starving later projects.
    const rows = await db.jobRun.findMany({
      where: { ...unclaimed, ...(after && { id: { gt: after } }), OR: [
        { jobType: JobNames.applyAcceptedChange, idempotencyKey: { startsWith: "apply-change:" } },
        { jobType: JobNames.generateLiveDoc, idempotencyKey: { endsWith: ":accepted_change_applied" } }
      ] },
      select: { id: true, jobType: true, idempotencyKey: true, payloadJson: true },
      orderBy: { id: "asc" }, take: batchSize
    });
    for (const row of rows) {
      if (signal?.aborted) return;
      try {
        if (!row.idempotencyKey) continue;
        const job = sharedDecisionProjection({
          id: normalizeBullMqJobId(row.idempotencyKey), name: row.jobType, data: row.payloadJson
        });
        if (!job || job.idempotencyKey !== row.idempotencyKey) throw unavailableEvidence();
        await sendMissing(db, broker, policy, row.id, job, signal);
      } catch {
        if (!signal?.aborted) onError();
      }
    }
    after = rows.length === batchSize ? rows.at(-1)?.id : undefined;
  };
}

// Keep a separate cursor so a large backlog of retained work cannot delay
// fresh outbox deliveries. The age filter is conservative. The current SQL
// attempt remains authoritative until a replacement actually claims.
export function interruptedDecisionRecoveryPass(db: PrismaClient, broker: Broker, policy: RecoveryPolicy,
  onError: () => void, signal?: AbortSignal) {
  let after: string | null = null;
  return async () => {
    if (signal?.aborted || policy.JOB_DEFAULT_ATTEMPTS < 2) return;
    const rows = await db.$queryRaw<Interrupted[]>`
      SELECT j.id, j.job_type AS "jobType", j.idempotency_key AS "idempotencyKey", j.payload_json AS "payloadJson",
        j.status::text AS status, j.attempt_count AS "attemptCount", j.started_at AS "startedAt", j.last_error AS "lastError"
      FROM job_runs j
      WHERE (${after}::uuid IS NULL OR j.id > ${after}::uuid)
        AND j.attempt_count BETWEEN 1 AND ${policy.JOB_DEFAULT_ATTEMPTS - 1} AND j.finished_at IS NULL
        AND ((j.status = 'running' AND j.last_error IS NULL) OR (j.status = 'pending' AND j.last_error = 'handler_failed'))
        AND j.started_at <= clock_timestamp() - interval '120 seconds'
          - ${policy.JOB_DEFAULT_BACKOFF_MS} * power(2, least(9, greatest(j.attempt_count - 1, 0))) * interval '1 millisecond'
        AND ((j.job_type = 'apply_accepted_change' AND j.idempotency_key LIKE 'apply-change:%')
          OR (j.job_type = 'generate_live_doc' AND j.idempotency_key LIKE '%:accepted_change_applied'))
        AND NOT EXISTS (SELECT 1 FROM desktop_jobs d WHERE d.name = j.job_type AND d.idempotency_key = j.idempotency_key)
      ORDER BY j.id LIMIT ${batchSize}`;
    for (const row of rows) {
      if (signal?.aborted) return;
      try {
        const job = sharedDecisionProjection({
          id: normalizeBullMqJobId(row.idempotencyKey), name: row.jobType, data: row.payloadJson
        });
        if (!job || row.idempotencyKey !== job.idempotencyKey) throw unavailableEvidence();
        await sendMissing(db, broker, policy, row.id, job, signal, row);
      } catch {
        if (!signal?.aborted) onError();
      }
    }
    after = rows.length === batchSize ? rows[rows.length - 1].id : null;
  };
}

export function startDecisionRecovery(db: PrismaClient, broker: Broker, policy: RecoveryPolicy, onError: () => void) {
  const controller = new AbortController();
  const pass = decisionRecoveryPass(db, broker, policy, onError, controller.signal);
  const interrupted = interruptedDecisionRecoveryPass(db, broker, policy, onError, controller.signal);
  let timer: NodeJS.Timeout | undefined;
  const poll = async () => {
    await pass().catch(onError);
    if (!controller.signal.aborted) await interrupted().catch(onError);
    if (!controller.signal.aborted) timer = setTimeout(poll, 30_000).unref();
  };
  void poll();
  return () => { controller.abort(); clearTimeout(timer); };
}
