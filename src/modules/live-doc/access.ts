import { Prisma, type LiveDocSectionDraft } from "@prisma/client";
import { authorizeLineage, authorizeProjectLineage, readLineage, sealLineage, sealProjectLineage, unavailableEvidence,
  type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { filterLinked } from "../documents/access.js";
import { reviewedReplacement, revisionIdentity, revisionRef } from "../../lib/retrieval/revision-identity.js";
import type { LiveDocArtifact } from "./schemas.js";

type Db = Prisma.TransactionClient;
type Draft = { artifactVersionId: string | null; sourceDocumentVersionId: string | null;
  documentSectionId: string | null; linkedProposalId: string | null; sectionKey: string; lineageJson: unknown };

// The seal captures evidence as it existed when the text was written. The
// proposal's status may subsequently change without changing that evidence.
export function draftSnapshotRefs(draft: Draft): LineageRef[] | null {
  const refs: LineageRef[] = [];
  if (draft.artifactVersionId) refs.push({ kind: "artifact", id: draft.artifactVersionId });
  if (draft.sourceDocumentVersionId) refs.push({ kind: "document_version", id: draft.sourceDocumentVersionId });
  if (draft.documentSectionId) {
    if (draft.sectionKey !== "doc:" + draft.documentSectionId) return null;
    refs.push({ kind: "document_section", id: draft.documentSectionId });
  }
  if (!refs.length) return null;
  if (draft.lineageJson == null) return refs;
  const pins = readLineage(draft.lineageJson);
  if (!pins?.length || pins.some(r => r.kind === "socrates_message") ||
      refs.some(ref => !pins.some(pin => pin.kind === ref.kind && pin.id === ref.id && pin.hash))) return null;
  return pins;
}

export function draftRefs(draft: Draft): LineageRef[] | null {
  const refs = draftSnapshotRefs(draft);
  if (!refs) return null;
  return draft.linkedProposalId ? [...refs, { kind: "change_proposal", id: draft.linkedProposalId }] : refs;
}

export function draftWritePredicate(row: LiveDocSectionDraft): Prisma.LiveDocSectionDraftWhereInput {
  // updatedAt is millisecond precision. Compare the actual reviewed snapshot
  // too, including its binding, even for writes with identical timestamps.
  const { id, projectId, sectionKey, artifactVersionId, sourceDocumentId, sourceDocumentVersionId,
    documentSectionId, anchorId, linkedProposalId, updatedAt, status, baseContent, proposedContent, sectionLabel, createdBy } = row;
  return { id, projectId, sectionKey, artifactVersionId, sourceDocumentId, sourceDocumentVersionId,
    documentSectionId, anchorId, linkedProposalId, updatedAt, status, baseContent, proposedContent, sectionLabel, createdBy,
    lineageJson: { equals: row.lineageJson ?? Prisma.DbNull } };
}

export async function commentRefs(db: Db, projectId: string, sectionKey: string, draftId: string | null,
  artifactId?: string): Promise<LineageRef[]> {
  const refs: LineageRef[] = [];
  if (sectionKey.startsWith("doc:")) refs.push({ kind: "document_section", id: sectionKey.slice(4) });
  else if (artifactId) refs.push({ kind: "artifact", id: artifactId });
  if (draftId) {
    const draft = await db.liveDocSectionDraft.findFirst({ where: { id: draftId, projectId, sectionKey } });
    // A status change on the proposal must not erase a valid comment.
    const parents = draft && (draft.lineageJson ? draftSnapshotRefs(draft) : draftRefs(draft));
    if (!parents) throw unavailableEvidence();
    refs.push(...parents);
  }
  if (!refs.length) throw unavailableEvidence();
  return refs;
}

export async function visibleComments<T extends { sectionKey: string; draftId: string | null; lineageJson: unknown }>(
  db: Db, projectId: string, actor: string, rows: T[]
) {
  const ids = rows.flatMap(row => row.draftId ? [row.draftId] : []);
  const drafts = ids.length ? await db.liveDocSectionDraft.findMany({ where: { projectId, id: { in: ids } } }) : [];
  const byId = new Map(drafts.map(d => [d.id, d]));
  return filterLinked(db, projectId, actor, rows, row => {
    const refs: LineageRef[] = [];
    if (row.sectionKey.startsWith("doc:")) refs.push({ kind: "document_section", id: row.sectionKey.slice(4) });
    if (row.draftId) {
      if (row.lineageJson == null) return null;
      const draft = byId.get(row.draftId);
      const parents = draft && draft.sectionKey === row.sectionKey && draftRefs(draft);
      if (!parents) return null;
      refs.push(...parents);
    }
    if (row.lineageJson != null) {
      const pinned = readLineage(row.lineageJson);
      if (!pinned?.length || pinned.some(ref => ref.kind === "socrates_message")) return null;
      refs.push(...pinned);
    }
    // Section labels alone are mutable. Legacy unbound text has no witness.
    return refs.length ? refs : null;
  });
}

export async function sealShared(db: Db, projectId: string, actor: string | null | undefined, refs: LineageRef[]) {
  const sealed = await sealProjectLineage(db, projectId, refs);
  if (actor) await sealLineage(db, projectId, actor, sealed.refs);
  return sealed;
}

// Hold the same transaction lock while publishing a generated document
// and while verifying the exact publication behind a generated approval.
export async function lockLiveDocPublication(db: Db, projectId: string) {
  const key = "live-doc:publish:" + projectId;
  await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
}

// A proposal can affect many sections. Only its single, authorized acceptance
// revision carries replacement text. Resolve it independently of the global
// recent-edits window so unrelated activity never drops an approved edit.
export async function acceptedBySection(
  db: Db, projectId: string, actor: string | null | undefined, sectionKeys: string[], documentVersionId: string | null,
  requireVisible = false
) {
  const rows = await db.liveDocSectionRevision.findMany({
    where: {
      projectId, sectionKey: { in: sectionKeys }, eventType: "proposal_accepted",
      sourceDocumentVersionId: documentVersionId,
      // Select the latest event before validating its approval. Only deliberate
      // supersession can uncover a prior edit. Incomplete approval metadata
      // must leave the overlay unavailable and block dependent writes.
      proposal: { isNot: { projectId, status: "superseded" } }
    },
    select: {
      ...revisionIdentity,
      proposal: { select: { id: true, projectId: true, title: true, status: true, acceptedAt: true, acceptedBy: true,
        newUnderstandingJson: true, impactSummaryJson: true,
        links: { select: { linkType: true, linkRefId: true, projectId: true } } } }
    },
    orderBy: [{ sectionKey: "asc" }, { createdAt: "desc" }, { id: "desc" }],
    distinct: ["sectionKey"]
  });
  const ref = (row: typeof rows[number]) => [revisionRef(row)];
  const permitted = actor ? null : await authorizeProjectLineage(db, projectId, rows.map(ref));
  const visible = actor ? await filterLinked(db, projectId, actor, rows, ref) : rows.filter((_, i) => permitted![i]);
  const edits = new Map<string, {
    id: string; content: string; proposalId: string; title: string; ref: LineageRef; createdAt: Date
  }>();
  for (const row of visible) {
    if (!row.proposal || !row.nextContent || !reviewedReplacement(row) ||
        (documentVersionId ? row.sectionKey !== "doc:" + row.documentSectionId : row.documentSectionId !== null)) continue;
    edits.set(row.sectionKey, { id: row.id, content: row.nextContent, proposalId: row.proposal.id,
      title: row.proposal.title, ref: revisionRef(row), createdAt: row.createdAt });
  }
  // A hidden prior edit must never be silently replaced as if no edit existed.
  if (requireVisible && rows.some(row => !edits.has(row.sectionKey))) throw unavailableEvidence();
  return edits;
}

export function artifactInputs(payload: LiveDocArtifact) {
  return [{ kind: "artifact", id: payload.generatedFromProductBrainId },
    ...[...payload.sourceRefs, ...payload.sections.flatMap(s => s.sourceRefs)]
      .map(ref => ({ kind: ref.refType, id: ref.refId }))];
}

export async function assertLiveArtifact(db: Db, projectId: string, actor: string,
  row: { id: string; payloadJson: unknown }, payload: LiveDocArtifact) {
  const pinned = readLineage(row.payloadJson);
  const required = artifactInputs(payload);
  if (!pinned || pinned.some(ref => ref.kind === "socrates_message") ||
      !required.every(ref => pinned.some(pin => pin.kind === ref.kind && pin.id === ref.id && pin.hash))) {
    throw unavailableEvidence();
  }
  if (!(await authorizeLineage(db, projectId, actor,
    [[{ kind: "artifact", id: row.id, hash: lineageDigest(row.payloadJson) }, ...required]]))[0]) throw unavailableEvidence();
}
