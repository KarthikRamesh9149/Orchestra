import { bindRevision } from "../../lib/retrieval/revision-identity.js";
import { Prisma, type LiveDocSectionDraft, type SpecChangeProposal } from "@prisma/client";
import { draftConflict, isLiveDocEdit } from "./approval-wording.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { proposalLineage, unavailableEvidence, withoutLineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { acceptedBySection, assertLiveArtifact, draftSnapshotRefs, draftWritePredicate, lockLiveDocPublication,
  sealShared } from "../live-doc/access.js";
import { liveDocArtifactSchema } from "../live-doc/schemas.js";

export { approvedLiveDocText, draftConflict, isLiveDocEdit } from "./approval-wording.js";

type Proposal = SpecChangeProposal & { links: Array<{ linkType: string; linkRefId: string }> };
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function liveDocProposalPredicate(proposal: SpecChangeProposal): Prisma.SpecChangeProposalWhereInput {
  if (!isLiveDocEdit(proposal)) return {};
  return {
    oldUnderstandingJson: { equals: proposal.oldUnderstandingJson ?? Prisma.DbNull },
    newUnderstandingJson: { equals: proposal.newUnderstandingJson ?? Prisma.DbNull },
    impactSummaryJson: { equals: proposal.impactSummaryJson ?? Prisma.DbNull },
    lineageJson: { equals: proposal.lineageJson ?? Prisma.DbNull }
  };
}

export function matchesDraft(proposal: SpecChangeProposal, draft: LiveDocSectionDraft) {
  const matches = (value: unknown, content: string) => record(value) &&
    value.sectionKey === draft.sectionKey && value.sectionLabel === draft.sectionLabel &&
    value.content === content && (value.documentSectionId ?? null) === draft.documentSectionId;
  return proposal.id === draft.linkedProposalId && proposal.projectId === draft.projectId &&
    proposal.status === draft.status && matches(proposal.oldUnderstandingJson, draft.baseContent) &&
    matches(proposal.newUnderstandingJson, draft.proposedContent);
}

function nextAcceptanceTime(prior?: { createdAt: Date }) {
  return new Date(Math.max(Date.now(), (prior?.createdAt.getTime() ?? 0) + 1));
}

// Use a row lock shared by draft and non-draft approvals. A Postgres
// transaction can begin before a prior writer commits, so CURRENT_TIMESTAMP
// alone cannot establish the order in which the edits became effective.
export async function lockSectionOverlay(
  tx: Prisma.TransactionClient, projectId: string, actor: string, id: string
) {
  const [target] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM document_sections
    WHERE id = ${id}::uuid AND project_id = ${projectId}::uuid FOR NO KEY UPDATE`;
  if (!target) throw unavailableEvidence();
  const current = await readSectionOverlay(tx, projectId, actor, id);
  return { ...current, createdAt: nextAcceptanceTime(current.prior) };
}

export async function readSectionOverlay(
  tx: Prisma.TransactionClient, projectId: string, actor: string | null, id: string
) {
  const section = await tx.documentSection.findFirst({
    where: { id, projectId }, include: { documentVersion: true }
  });
  if (!section) throw unavailableEvidence();
  const key = "doc:" + section.id;
  const prior = (await acceptedBySection(tx, projectId, actor, [key], section.documentVersionId, true)).get(key);
  return { section, key, prior };
}

// The conditional draft update owns the unique (project, section) row.
// Serialize publication too, then read the winner after any wait. The
// generated section can have an effective edit newer than its publication.
async function generatedAcceptanceTime(
  tx: Prisma.TransactionClient, draft: LiveDocSectionDraft, actor: string,
  inputs: LineageRef[], sources: LineageRef[]
) {
  const { projectId, sectionKey, artifactVersionId } = draft;
  if (!artifactVersionId || sectionKey.startsWith("doc:") || draft.sourceDocumentId || draft.sourceDocumentVersionId)
    throw draftConflict();
  await lockLiveDocPublication(tx, projectId);
  const artifact = await tx.artifactVersion.findFirst({
    where: { projectId, artifactType: "live_doc", status: "accepted" },
    orderBy: { versionNumber: "desc" }, select: { id: true, payloadJson: true }
  });
  const original = inputs.find(pin => pin.kind === "artifact" && pin.id === artifactVersionId);
  if (!artifact || artifact.id !== artifactVersionId || original?.hash !== lineageDigest(artifact.payloadJson))
    throw draftConflict();
  const parsed = liveDocArtifactSchema.safeParse(withoutLineage(artifact.payloadJson));
  if (!parsed.success) throw unavailableEvidence();
  await assertLiveArtifact(tx, projectId, actor, artifact, parsed.data);
  const sections = parsed.data.sections.filter(section => section.sectionKey === sectionKey);
  if (sections.length !== 1 || sections[0].sectionLabel !== draft.sectionLabel) throw draftConflict();
  const prior = (await acceptedBySection(tx, projectId, actor, [sectionKey], null, true)).get(sectionKey);
  if (draft.baseContent !== (prior?.content ?? sections[0].content)) throw draftConflict();
  if (prior && ![inputs, sources].every(group =>
    group.some(pin => pin.kind === "revision" && pin.id === prior.id && pin.hash === prior.ref.hash))) throw draftConflict();
  return nextAcceptanceTime(prior);
}

export async function applyDraftDecision(
  tx: Prisma.TransactionClient, proposal: Proposal, actorUserId: string, status: "accepted" | "rejected"
) {
  const { id: proposalId, projectId } = proposal;
  const draft = await tx.liveDocSectionDraft.findFirst({ where: { projectId, linkedProposalId: proposalId } });
  if (!draft) {
    // A detached edit must not silently fall back to a generic section overlay.
    if (isLiveDocEdit(proposal)) throw draftConflict();
    return false;
  }
  if (!matchesDraft(proposal, draft)) throw draftConflict();
  const changed = await tx.liveDocSectionDraft.updateMany({ where: draftWritePredicate(draft), data: { status } });
  if (changed.count !== 1) throw draftConflict();
  const inputs = draftSnapshotRefs(draft);
  const sources = proposalLineage(projectId, proposal);
  if (!inputs || !sources) throw unavailableEvidence();
  let createdAt: Date | undefined;
  if (status === "accepted" && draft.documentSectionId) {
    const current = await lockSectionOverlay(tx, projectId, actorUserId, draft.documentSectionId);
    const { section, prior } = current;
    if (section.documentVersionId !== draft.sourceDocumentVersionId || section.documentVersion.documentId !== draft.sourceDocumentId ||
        draft.baseContent !== (prior?.content ?? section.normalizedText) ||
        (prior && !inputs.some(p => p.kind === "revision" && p.id === prior.id && p.hash === prior.ref.hash))) {
      throw draftConflict();
    }
    createdAt = current.createdAt;
  } else if (status === "accepted") {
    createdAt = await generatedAcceptanceTime(tx, draft, actorUserId, inputs, sources);
  }
  const lineageJson = { __lineage: await sealShared(tx, projectId, actorUserId, [...inputs, ...sources]) };
  const eventKey = `live-doc-proposal-${status}:${proposalId}`;
  await tx.liveDocSectionRevision.upsert({
    where: { eventKey },
    update: {},
    create: bindRevision({
      projectId, sectionKey: draft.sectionKey, artifactVersionId: draft.artifactVersionId,
      sourceDocumentId: draft.sourceDocumentId, sourceDocumentVersionId: draft.sourceDocumentVersionId,
      documentSectionId: draft.documentSectionId, anchorId: draft.anchorId,
      draftId: draft.id, proposalId, actorUserId, lineageJson, eventKey, createdAt,
      eventType: status === "accepted" ? "proposal_accepted" : "proposal_rejected",
      previousContent: draft.baseContent, nextContent: draft.proposedContent,
      changeSummary: `${status === "accepted" ? "Accepted" : "Rejected"} live doc proposal for ${draft.sectionLabel}`
    })
  });
  return true;
}
