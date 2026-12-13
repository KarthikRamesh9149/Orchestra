import { randomUUID } from "node:crypto";
import type { LiveDocSectionRevision, Prisma } from "@prisma/client";
import { lineageDigest } from "./lineage-digest.js";
import { hasRecordedApproval } from "./source-access.js";

type Link = { linkType: string; linkRefId: string; projectId?: string };
type Proposal = {
  newUnderstandingJson?: unknown; oldUnderstandingJson?: unknown; impactSummaryJson?: unknown;
  links: readonly Link[];
};
const record = (raw: unknown): raw is Record<string, unknown> =>
  !!raw && typeof raw === "object" && !Array.isArray(raw);

// A proposal summary describes the decision. Only explicit replacement text
// with one determinable target can replace an existing document section.
export function manualReplacement(proposal: Proposal) {
  const next = proposal.newUnderstandingJson;
  if (!record(next) || (record(proposal.impactSummaryJson) && proposal.impactSummaryJson.changeSource === "live_doc_edit")) return null;
  const ids = new Set(proposal.links.filter(l => l.linkType === "document_section").map(l => l.linkRefId));
  const id = next.documentSectionId === undefined && ids.size === 1 ? [...ids][0] : next.documentSectionId;
  if (typeof id !== "string" || !ids.has(id) || (next.sectionKey !== undefined && next.sectionKey !== "doc:" + id)) return null;
  const values = new Set([next.content, next.text, next.requirement].flatMap(value =>
    typeof value === "string" && value.trim() ? [value.trim()] : []));
  return values.size === 1 ? { id, text: [...values][0] } : null;
}

export const revisionIdentity = {
  id: true, projectId: true, sectionKey: true, eventType: true, eventKey: true,
  draftId: true, proposalId: true, actorUserId: true, artifactVersionId: true,
  sourceDocumentId: true, sourceDocumentVersionId: true, documentSectionId: true, anchorId: true,
  previousContent: true, nextContent: true, changeSummary: true, lineageJson: true, createdAt: true
} as const satisfies Prisma.LiveDocSectionRevisionSelect;

type Write = Prisma.LiveDocSectionRevisionUncheckedCreateInput;
type Identity = Pick<LiveDocSectionRevision, keyof typeof revisionIdentity>;
const { id: _id, createdAt: _createdAt, lineageJson: _lineage, ...written } = revisionIdentity;
const contentKeys = Object.keys(written) as (keyof typeof written)[];

// Preserve the exact v2 body projection. Optional fields become SQL NULL.
// The previous format left the generated ID and timestamp to the reader.
function bodyHash(row: Write | Identity, seal: unknown) {
  return lineageDigest({ v: 2, seal, body: Object.fromEntries(contentKeys.map(k => [k, row[k] ?? null])) });
}

function receiptVersion(value: unknown) {
  if (typeof value !== "string") return;
  if (/^v3:[a-f0-9]{64}$/.test(value)) return 3;
  if (/^[a-f0-9]{64}$/.test(value)) return 2;
}

function receipt(row: Write | Identity, seal: unknown, version: 2 | 3) {
  const body = bodyHash(row, seal);
  return version === 2 ? body : "v3:" + lineageDigest({ v: 3, id: row.id, createdAt: row.createdAt, body });
}

// Both sort keys determine the effective approval. Allocate them once,
// respecting a section writer's locked monotonic timestamp when supplied.
export function bindRevision<T extends Write>(row: T) {
  const payload: unknown = row.lineageJson;
  if (!record(payload) || !record(payload.__lineage)) throw new Error("Revision requires sealed inputs");
  const write = { ...row, id: row.id ?? randomUUID(), createdAt: row.createdAt ?? new Date() };
  return { ...write, lineageJson: {
    __lineage: payload.__lineage, __revision: receipt(write, payload.__lineage, 3)
  } as Prisma.InputJsonObject };
}

// Only used on a private transfer copy after verification of the source
// receipt. A mapping cannot certify more fields than the original writer did.
export function remapRevisionReceipt(row: Write) {
  const payload: unknown = row.lineageJson;
  const version = record(payload) && receiptVersion(payload.__revision);
  if (!version || !record(payload) || !record(payload.__lineage) || !row.id || !row.createdAt)
    throw new Error("Missing revision receipt or identity");
  return { __lineage: payload.__lineage, __revision: receipt(row, payload.__lineage, version) } as Prisma.InputJsonObject;
}

export function validRevisionBody(row: Identity) {
  const payload = row.lineageJson;
  // A read-time fingerprint can catch a race. It cannot attest to the
  // original writer's input when the stored receipt is absent.
  if (!record(payload) || !record(payload.__lineage)) return false;
  const version = receiptVersion(payload.__revision);
  return !!version && !!row.id && !!row.createdAt && payload.__revision === receipt(row, payload.__lineage, version);
}

export function revisionRef(row: Identity) {
  return { kind: "revision", id: row.id,
    hash: lineageDigest({ v: 2, id: row.id, createdAt: row.createdAt, lineage: row.lineageJson, body: bodyHash(row, null) }) };
}

type Recorded = Proposal & {
  id: string; projectId: string; status: string; acceptedAt: Date | null; acceptedBy: string | null;
};
export function reviewedReplacement(row: Identity & { proposal: Recorded | null }) {
  return validRevisionBody(row) && matchesReplacement(row);
}

function matchesReplacement(row: Identity & { proposal: Recorded | null }) {
  const proposal = row.proposal;
  if (!proposal || !hasRecordedApproval(proposal) || row.eventType !== "proposal_accepted" ||
      row.projectId !== proposal.projectId || row.proposalId !== proposal.id || row.actorUserId !== proposal.acceptedBy ||
      !row.nextContent?.trim()) return false;
  if (row.documentSectionId && (row.sectionKey !== "doc:" + row.documentSectionId || !row.sourceDocumentVersionId)) return false;
  const impact = proposal.impactSummaryJson;
  if (record(impact) && impact.changeSource === "live_doc_edit") {
    const next = proposal.newUnderstandingJson;
    return record(next) && next.sectionKey === row.sectionKey &&
      (next.documentSectionId ?? null) === row.documentSectionId && next.content === row.nextContent;
  }
  if (!Array.isArray(proposal.links)) return false;
  const target = manualReplacement(proposal);
  return !!target && target.id === row.documentSectionId && target.text === row.nextContent;
}

// Pre-v2 approval pins did not cover the body. A structured edit can
// independently prove both sides, the section, the label and the signer.
// Callers must also verify the original, co-pinned proposal digest.
export function legacyApprovalPin(row: Identity & {
  draft: { projectId: string; sectionKey: string } | null; proposal: Recorded | null
}) {
  const { proposal, draft, id, sectionKey, eventType, lineageJson, artifactVersionId,
    sourceDocumentVersionId, documentSectionId, proposalId, draftId } = row;
  if (!record(lineageJson) || "__revision" in lineageJson || !record(lineageJson.__lineage) ||
      !draftId || !draft || draft.projectId !== row.projectId || draft.sectionKey !== sectionKey ||
      !proposal || !proposalId || !matchesReplacement(row) ||
      !record(proposal.impactSummaryJson) || proposal.impactSummaryJson.changeSource !== "live_doc_edit") return;
  const old = proposal.oldUnderstandingJson, next = proposal.newUnderstandingJson;
  if (!record(old) || !record(next) || old.sectionKey !== sectionKey ||
      (old.documentSectionId ?? null) !== documentSectionId || old.content !== row.previousContent ||
      typeof next.sectionLabel !== "string" || !next.sectionLabel || old.sectionLabel !== next.sectionLabel ||
      row.changeSummary !== "Accepted live doc proposal for " + next.sectionLabel ||
      row.eventKey !== "live-doc-proposal-accepted:" + proposalId) return;
  return { proposalId, hash: lineageDigest({ id, sectionKey, eventType, lineageJson, artifactVersionId,
    sourceDocumentVersionId, documentSectionId, proposalId, draftId, draft }) };
}
