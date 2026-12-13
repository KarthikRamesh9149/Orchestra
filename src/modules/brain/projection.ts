import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { readLineage, withoutLineage } from "../../lib/retrieval/lineage.js";
import { proposalDigest, proposalIdentity, selectedDigest } from "../../lib/retrieval/lineage-digest.js";
import { productBrainSchema } from "./schemas.js";
import { proposalEvidenceText, resolveApprovalWording } from "../changes/approval-wording.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";

export const decisionProjectionIdentity = {
  id: true, acceptedBy: true, acceptedAt: true, status: true, statement: true, title: true
} as const satisfies Prisma.DecisionRecordSelect;

export const projectionProposalSelect = {
  ...proposalIdentity,
  decisionRecord: { select: decisionProjectionIdentity },
  links: { select: { id: true, linkType: true, linkRefId: true, relationship: true, projectId: true } }
} as const satisfies Prisma.SpecChangeProposalSelect;

type ProjectionProposal = Prisma.SpecChangeProposalGetPayload<{ select: typeof projectionProposalSelect }>;

// A foreign key proves neither that the triggering approval was included
// nor that its visible text agrees with the exact proposal used at generation.
export function requireProjectedChange(payload: unknown, proposal: ProjectionProposal) {
  const parsed = productBrainSchema.safeParse(withoutLineage(payload));
  const changes = parsed.success ? parsed.data.recentAcceptedChanges.filter(row => row.proposalId === proposal.id) : [];
  const refs = readLineage(payload);
  const pins = refs?.filter(pin => pin.kind === "change_proposal" && pin.id === proposal.id);
  const links = [...proposal.links].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ linkType, linkRefId, relationship, projectId }) => ({ linkType, linkRefId, relationship, projectId }));
  const body = proposalEvidenceText(proposal);
  // An acceptance may promote an existing candidate or refer to a prior
  // decision. When no proposal wording was approved, only the independently
  // pinned decision may appear, in its own section and under its own name.
  const decision = proposal.decisionRecord;
  const decisions = parsed.success ? parsed.data.acceptedDecisions.filter(row => row.decisionId === proposal.decisionRecordId) : [];
  const decisionPins = refs?.filter(pin => pin.kind === "decision_record" && pin.id === proposal.decisionRecordId);
  const projected = body !== null
    ? changes.length === 1 && changes[0].title === proposal.title && changes[0].summary === body
    : !changes.length && proposal.proposalType === "decision_change" && !resolveApprovalWording(proposal).ambiguous &&
      decision && decision.id === proposal.decisionRecordId && hasRecordedApproval(decision) &&
      decisions.length === 1 && decisions[0].title === decision.title && decisions[0].statement === decision.statement &&
      decisionPins?.length === 1 && decisionPins[0].hash === selectedDigest(decision, decisionProjectionIdentity);
  if (!hasRecordedApproval(proposal) || !projected || pins?.length !== 1 || pins[0].hash !== proposalDigest(proposal, links)) {
    throw new AppError(409, "The recorded Brain does not contain the approved change", "proposal_projection_mismatch");
  }
}
