import { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { readLineage, sealLineage, sealProjectLineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { resolveApprovalWording } from "./approval-wording.js";
import { readSectionOverlay } from "./decision-draft.js";

type Overlay = Awaited<ReturnType<typeof readSectionOverlay>>;
type Proposal = Parameters<typeof resolveApprovalWording>[0] & { oldUnderstandingJson?: object };

function sectionChanged() {
  return new AppError(409, "The section changed or its original wording is unverified. Create a new proposal against the current section and review it.", "proposal_section_changed");
}

// A flattened seal may also include the original passage and older revisions.
// Explicitly identify which one the reviewer saw, even when the text repeats.
function sectionBase({ section, prior }: Overlay) {
  const { id, documentVersionId, parseRevision, anchorId, normalizedText } = section;
  const pin: LineageRef = prior?.ref ?? {
    kind: "document_passage", id, revision: parseRevision,
    hash: lineageDigest({ id, documentVersionId, parseRevision, anchorId, normalizedText })
  };
  return { pin, documentSectionId: id, revisionId: prior?.id ?? null, content: prior?.content ?? normalizedText };
}

function checkPrevious(old: unknown, base: ReturnType<typeof sectionBase>, requireIdentity: boolean) {
  const previous = old && typeof old === "object" && !Array.isArray(old) ? old as Record<string, unknown> : {};
  const fields = { documentSectionId: base.documentSectionId, revisionId: base.revisionId, content: base.content };
  for (const [key, expected] of Object.entries(fields)) {
    if ((requireIdentity || key in previous) && previous[key] !== expected) throw sectionChanged();
  }
  if ((previous.sectionKey !== undefined && previous.sectionKey !== "doc:" + base.documentSectionId) ||
      ["text", "requirement"].some(key => key in previous && previous[key] !== base.content)) throw sectionChanged();
  return { ...previous, ...fields };
}

// Capture the base when preparing the proposal. The existing review digest
// covers both oldUnderstandingJson and the sealed inputs. Never refresh either
// field on a read, a decision retry or an upgrade of existing approvals.
export async function sealProposalReview(
  tx: Prisma.TransactionClient, projectId: string, actor: string | null, proposal: Proposal, refs: readonly LineageRef[]
) {
  const { replacement } = resolveApprovalWording(proposal);
  const base = replacement ? sectionBase(await readSectionOverlay(tx, projectId, actor, replacement.id)) : null;
  const inputs = base ? [...refs, base.pin] : refs;
  const lineageJson = inputs.length ? { __lineage: actor
    ? await sealLineage(tx, projectId, actor, inputs)
    : await sealProjectLineage(tx, projectId, inputs) } : Prisma.DbNull;
  // Check the author's assertion only after the actor can read those inputs.
  const oldUnderstandingJson = base ? checkPrevious(proposal.oldUnderstandingJson, base, false) : proposal.oldUnderstandingJson;
  return { lineageJson, oldUnderstandingJson };
}

// The caller holds the section lock and has re-read the effective approval.
// A missing witness on a legacy pending edit cannot be reconstructed here.
export function requireReviewedSection(
  proposal: { oldUnderstandingJson: unknown; lineageJson: unknown }, current: Overlay
) {
  const base = sectionBase(current);
  checkPrevious(proposal.oldUnderstandingJson, base, true);
  const { pin } = base;
  const matches = readLineage(proposal.lineageJson)?.filter(p => p.kind === pin.kind && p.id === pin.id);
  if (!pin.hash || matches?.length !== 1 || matches[0].hash !== pin.hash || matches[0].revision !== pin.revision)
    throw sectionChanged();
}
