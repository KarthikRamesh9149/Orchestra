import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { lineageDigest, proposalDigest } from "../../lib/retrieval/lineage-digest.js";

export type ProposalWithEvidence = Prisma.SpecChangeProposalGetPayload<{
  include: { links: true; decisionRecord: true };
}>;

function snapshot(row: ProposalWithEvidence) {
  // Relation order is unspecified. Bind the entire link, including relationship
  // and row identity, independently of how Prisma ordered the include.
  return proposalDigest(row, [...row.links].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

// The browser can hold a proposal open while its author saves a different
// draft under the same ID. Bind the shown version before taking any locks.
export function proposalReviewDigest(row: ProposalWithEvidence) {
  return lineageDigest({ version: 1, projectId: row.projectId, proposal: snapshot(row),
    decision: row.decisionRecord ?? null });
}

export function reviewConflict() {
  return new AppError(409, "The proposal or its evidence changed. Reopen the proposal and review it before deciding.", "proposal_state_changed");
}

export function requireReviewedDigest(input: unknown): string {
  const value = input && typeof input === "object" ? Reflect.get(input, "reviewedDigest") : undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw reviewConflict();
  return value;
}

export async function lockProposalSnapshot(tx: Prisma.TransactionClient, reviewed: ProposalWithEvidence) {
  const { id, projectId, decisionRecordId } = reviewed;
  const changed = () => new AppError(409, "Proposal changed during review. Reload before deciding.", "proposal_state_changed");
  // FOR UPDATE on the parent also excludes new foreign-key links. Existing
  // links need their own locks to prevent changes or deletion until commit.
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM spec_change_proposals
    WHERE id = ${id}::uuid AND project_id = ${projectId}::uuid FOR UPDATE`;
  if (!locked) throw changed();
  await tx.$queryRaw`SELECT id FROM spec_change_links
    WHERE spec_change_proposal_id = ${id}::uuid ORDER BY id FOR SHARE`;
  if (decisionRecordId) {
    await tx.$queryRaw`SELECT id FROM decision_records
      WHERE id = ${decisionRecordId}::uuid AND project_id = ${projectId}::uuid FOR UPDATE`;
  }

  // A separate statement sees the winner of any lock wait under READ COMMITTED.
  // updatedAt alone cannot distinguish same-millisecond edits or link rewrites.
  const current = await tx.specChangeProposal.findFirstOrThrow({
    where: { id, projectId }, include: { links: true, decisionRecord: true }
  });
  if (snapshot(current) !== snapshot(reviewed)) throw changed();
  if ((decisionRecordId && (!current.decisionRecord || current.decisionRecord.id !== decisionRecordId ||
      current.decisionRecord.projectId !== projectId)) ||
      lineageDigest(current.decisionRecord ?? null) !== lineageDigest(reviewed.decisionRecord ?? null)) {
    throw new AppError(409, "Linked decision changed during review", "proposal_decision_changed");
  }
  return current;
}
