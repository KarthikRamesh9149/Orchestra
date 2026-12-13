import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { jobKeys } from "./keys.js";
import { JobNames, type DecisionAttempt } from "./types.js";

function mismatch() {
  return new AppError(409, "Decision projection was replaced", "proposal_projection_mismatch");
}

export function checkDecisionTarget(decision: DecisionAttempt, projectId: string, proposalId?: string | null) {
  if (!proposalId || decision.payload.projectId !== projectId || decision.payload.proposalId !== proposalId ||
      !decision.claim?.id || !Number.isSafeInteger(decision.claim.attemptCount) || decision.claim.attemptCount < 1) {
    throw mismatch();
  }
  const expected = decision.name === JobNames.applyAcceptedChange
    ? jobKeys.applyAcceptedChange(proposalId)
    : jobKeys.generateLiveDoc(projectId, `${decision.versionId}:${proposalId}:accepted_change_applied`);
  if (decision.idempotencyKey !== expected) throw mismatch();
}

// Match approval and Product Brain lock order. Hold the trigger before
// taking the project or publication lock, then fence the SQL attempt last.
export async function lockDecisionTrigger(tx: Prisma.TransactionClient, decision: DecisionAttempt) {
  const [row] = await tx.$queryRaw<Array<{ actor: string; version: string | null }>>`
    SELECT accepted_by AS actor, accepted_brain_version_id AS version FROM spec_change_proposals
    WHERE id = ${decision.payload.proposalId}::uuid AND project_id = ${decision.payload.projectId}::uuid
      AND status = 'accepted' AND accepted_by IS NOT NULL AND accepted_at IS NOT NULL
    FOR NO KEY UPDATE`;
  if (!row || (decision.name === JobNames.generateLiveDoc &&
      (row.actor !== decision.payload.actorUserId || row.version !== decision.versionId))) throw mismatch();
}

// The SQL owner may change while this transaction is blocked. Read and
// lock the exact attempt after acquiring the domain locks. A later worker
// must wait for this publication to commit or roll back before claiming it.
export async function lockDecisionAttempt(tx: Prisma.TransactionClient, decision: DecisionAttempt) {
  const [owner] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM job_runs WHERE id = ${decision.claim.id}::uuid
      AND job_type = ${decision.name} AND idempotency_key = ${decision.idempotencyKey}
      AND payload_json = ${JSON.stringify(decision.payload)}::jsonb
      AND status = 'running' AND attempt_count = ${decision.claim.attemptCount}
    FOR NO KEY UPDATE`;
  if (!owner) throw mismatch();
}
