import { createHash } from "node:crypto";
import type { Prisma, ProjectResponsibility } from "@prisma/client";

// Timestamps can be reused in restores, imports or same-millisecond updates.
// Bind narrative content and decision state as well as origin and time.
// A full Prisma row and the same row after a narrow select must hash equally.
export const proposalIdentity = {
  id: true, updatedAt: true, sourceMessageCount: true, lineageJson: true, title: true,
  summary: true, proposalType: true, status: true, oldUnderstandingJson: true,
  newUnderstandingJson: true, impactSummaryJson: true, externalEvidenceRefsJson: true,
  // acceptedBrainVersionId is the acknowledgement of a successful downstream
  // projection. Hashing it here would make that projection its own dependency.
  acceptedBy: true, acceptedAt: true, decisionRecordId: true
} as const satisfies Prisma.SpecChangeProposalSelect;
export const runIdentity = {
  id: true, updatedAt: true, contextPackId: true, exportRefJson: true, taskTitle: true,
  taskType: true, taskDescription: true, provider: true, agentLabel: true, status: true,
  humanReviewResult: true, humanReviewNotes: true, requiresHumanReview: true, unverifiedClaims: true,
  reviewedByUserId: true, reviewedAt: true, createdByUserId: true,
  outputSummary: true, retrievalSummary: true, implementationNotes: true, branchName: true,
  commitSha: true, prUrl: true, filesChangedJson: true, risksFoundJson: true,
  followUpQuestionsJson: true, modulesTouchedJson: true, testsRunJson: true,
  docsUpdatedJson: true, testStatus: true, limitationsJson: true, warningsJson: true
} as const satisfies Prisma.AgentRunSelect;
export const reviewIdentity = {
  id: true, updatedAt: true, contextPackId: true, agentRunId: true, fallbackMetadataJson: true,
  reviewType: true, summary: true, recommendation: true, status: true, scoreLabel: true,
  overallScore: true, criticalFindingCount: true, highSeverityFindingCount: true,
  findingsJson: true, missingRequirementsJson: true, openQuestionsJson: true, docsGapsJson: true,
  testGapsJson: true, driftFindingsJson: true, riskFindingsJson: true, citationsJson: true,
  openTargetsJson: true, limitationsJson: true
} as const satisfies Prisma.AgentQualityReviewSelect;
export const findingIdentity = {
  id: true, updatedAt: true, evidenceIdsJson: true, metadataJson: true, findingKey: true,
  findingType: true, findingSubType: true, status: true, summary: true, whyItMatters: true,
  severity: true, confidence: true, suggestedAction: true, limitationsJson: true, citationsJson: true,
  openTargetsJson: true, affectedJson: true, actorsJson: true, reasonsJson: true
} as const satisfies Prisma.FdeReadinessFindingSelect;

export function selectedDigest(row: object, selection: Record<string, true>) {
  return lineageDigest(Object.fromEntries(Object.keys(selection).map(name => [name, Reflect.get(row, name)])));
}
export function proposalDigest(row: object, links: readonly unknown[]) {
  return selectedDigest({ ...row, links }, { ...proposalIdentity, links: true });
}

// Keep the lookup identity independent of any descriptive fields that
// happen to have been selected to construct a prompt or presentation.
export const responsibilityIdentity = {
  id: true, memberId: true, updatedAt: true, source: true, lineageJson: true
} as const;
export function responsibilityDigest(row: Pick<ProjectResponsibility, keyof typeof responsibilityIdentity>) {
  const { id, memberId, updatedAt, source, lineageJson } = row;
  return lineageDigest({ id, memberId, updatedAt, source, lineageJson });
}

// PostgreSQL jsonb and transfer archives may reorder object keys. Array order
// remains significant. JSON.stringify applies Date.toJSON before the replacer.
export function lineageDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return part;
    return Object.fromEntries(Object.keys(part).sort().map(name => [name, part[name]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}
