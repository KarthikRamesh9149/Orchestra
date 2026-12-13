import type { AgentRun, Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { lineageDigest, runIdentity, selectedDigest } from "../../lib/retrieval/lineage-digest.js";

// Preserve the existing review receipt, including its original serialization.
// Both the detail view and indirect readers must compare the same generation.
export function packReviewBinding(projectId: string, pack: {
  id: string; generatedAt: Date; bodyMarkdown: string; sources: readonly { id: string }[]
}) {
  return createHash("sha256").update(JSON.stringify([
    projectId, pack.id, pack.generatedAt, pack.bodyMarkdown, pack.sources.map(row => row.id).sort()
  ])).digest("hex");
}

// The review command has both versions in the same locked transaction.
// Store only their binding. No prompts, outputs or notes enter the audit.
export function runApprovalDigest(reviewedDigest: string, run: AgentRun) {
  return lineageDigest({ v: 1, domain: "agent_run_accepted", reviewedDigest, run });
}

export function claimsApproval(run: Pick<AgentRun, "status" | "humanReviewResult" | "unverifiedClaims">) {
  return run.status === "accepted" || run.humanReviewResult === "accepted" || run.unverifiedClaims === false;
}

// Flags on an imported or legacy run are still part of its history. Only
// one matching service review can attest to the current implementation.
export async function provenRunApprovals(db: Prisma.TransactionClient, orgId: string, projectId: string, runs: AgentRun[]): Promise<AgentRun[]> {
  const eligible = runs.filter(run => run.orgId === orgId && run.projectId === projectId &&
    run.humanReviewResult === "accepted" && run.status === "accepted" && run.reviewedAt &&
    run.reviewedByUserId && run.createdByUserId && run.reviewedByUserId !== run.createdByUserId &&
    run.reviewedByUserId === run.updatedByUserId && run.requiresHumanReview === false && run.unverifiedClaims === false);
  if (!eligible.length) return [];
  const events = await db.auditEvent.findMany({
    where: { orgId, projectId, eventType: "agent_run_accepted", entityType: "agent_run",
      entityId: { in: eligible.map(run => run.id) } },
    select: { orgId: true, projectId: true, actorUserId: true, entityId: true, entityType: true,
      eventType: true, payloadJson: true },
    take: eligible.length + 1
  });
  if (events.length > eligible.length) {
    // A duplicate for one run must not invalidate independent siblings.
    // The result was capped, so split rather than trusting a truncated set.
    if (eligible.length === 1) return [];
    const mid = Math.floor(eligible.length / 2);
    const left = await provenRunApprovals(db, orgId, projectId, eligible.slice(0, mid));
    const right = await provenRunApprovals(db, orgId, projectId, eligible.slice(mid));
    return [...left, ...right];
  }
  return eligible.filter(run => {
    const matching = events.filter(event => event.entityId === run.id);
    if (matching.length !== 1) return false;
    const [event] = matching, proof = event.payloadJson;
    return event.orgId === orgId && event.projectId === projectId && event.actorUserId === run.reviewedByUserId &&
      event.eventType === "agent_run_accepted" && event.entityType === "agent_run" &&
      proof !== null && typeof proof === "object" && !Array.isArray(proof) &&
      proof.agentRunId === run.id && proof.previousStatus === "completed" && proof.newStatus === "accepted" &&
      proof.reviewResult === "accepted" && typeof proof.reviewedDigest === "string" &&
      /^[a-f0-9]{64}$/.test(proof.reviewedDigest) && proof.resultDigest === selectedDigest(run, runIdentity) &&
      proof.approvalDigest === runApprovalDigest(proof.reviewedDigest, run);
  });
}
