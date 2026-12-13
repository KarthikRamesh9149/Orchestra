import type { ArtifactVersion, Prisma } from "@prisma/client";
import { authorizeClientShareLineage, proposalLineage, readLineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";
import { proposalEvidenceText } from "../changes/approval-wording.js";
import type { ResolvedShare } from "./client-shares.service.js";

type Db = Prisma.TransactionClient;

export function permittedInputs(db: Db, share: ResolvedShare, groups: (LineageRef[] | null)[]) {
  return authorizeClientShareLineage(db, share.projectId, {
    orgId: share.orgId, allowedDocumentIds: share.config.allowedDocumentIds
  }, groups);
}

// A share can allow reviewed changes without allowing messages, decisions,
// private notes or a hidden second document. Keep only change text approved
// against the exact visible sections. Its source title is never the body.
export async function clientChanges(db: Db, share: ResolvedShare, sections?: string[]) {
  if (!share.config.showAcceptedChangeSummaries || sections?.length === 0) return [];
  const { projectId } = share;
  const rows = await db.specChangeProposal.findMany({
    where: { projectId, status: "accepted", acceptedAt: { not: null }, acceptedBy: { not: null },
      sourceMessageCount: 0, links: { some: {
        projectId, linkType: "document_section", ...(sections ? { linkRefId: { in: sections } } : {})
      } } },
    include: { links: true, decisionRecord: true },
    orderBy: [{ acceptedAt: "desc" }, { id: "asc" }]
  });
  const candidates = rows.flatMap(row => {
    const summary = proposalEvidenceText(row);
    const pins = readLineage(row.lineageJson);
    const linked = row.decisionRecord;
    if (!hasRecordedApproval(row) || !summary || !proposalLineage(projectId, row) || row.sourceMessageCount !== 0 ||
        (row.decisionRecordId && (!linked || linked.id !== row.decisionRecordId || linked.projectId !== projectId ||
          !hasRecordedApproval(linked) || linked.statement !== summary || linked.acceptedBy !== row.acceptedBy ||
          linked.acceptedAt?.getTime() !== row.acceptedAt?.getTime())) ||
        !pins?.length || pins.some(pin => !pin.hash) || !row.links.some(link => link.linkType === "document_section") ||
        row.links.some(link => link.projectId !== projectId || !["document_section", "brain_node"].includes(link.linkType) ||
          !pins.some(pin => pin.kind === link.linkType && pin.id === link.linkRefId &&
            (pin.kind !== "document_section" || pin.revision !== undefined)))) return [];
    return [{ pins, title: row.title, summary, acceptedAt: row.acceptedAt,
      sectionIds: row.links.filter(link => link.linkType === "document_section").map(link => link.linkRefId) }];
  });
  const visible: Array<Omit<typeof candidates[number], "pins">> = [];
  for (let start = 0; start < candidates.length; start += 128) {
    const page = candidates.slice(start, start + 128);
    const grants = await permittedInputs(db, share, page.map(row => row.pins));
    for (const [index, { pins: _pins, ...row }] of page.entries()) {
      if (grants[index]) visible.push(row);
    }
    if (!sections && visible.length >= 5) break;
  }
  return sections ? visible : visible.slice(0, 5);
}

export async function visibleClientArtifact(db: Db, share: ResolvedShare, row: ArtifactVersion) {
  const pins = readLineage(row.payloadJson);
  if (!pins?.some(pin => pin.kind === "document_version" && pin.revision !== undefined && pin.hash)) return false;
  return (await permittedInputs(db, share, [[{ kind: "artifact", id: row.id, hash: lineageDigest(row.payloadJson) }]]))[0];
}

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export async function clientBrain(db: Db, share: ResolvedShare) {
  if (!share.config.showBrain) return null;
  const { projectId } = share;
  const brain = await db.artifactVersion.findFirst({
    where: { projectId, artifactType: "product_brain", status: "accepted", acceptedAt: { not: null } },
    orderBy: { versionNumber: "desc" }
  });
  if (!brain || !record(brain.payloadJson)) return null;
  if (await visibleClientArtifact(db, share, brain)) return brain;

  // A mixed publication cannot release even an apparently harmless derived
  // sentence. Rebuild a short extract from currently shared document text
  // when the exact source version and passage still exist.
  const sources = brain.payloadJson.evidenceRefs;
  if (!share.config.showDocuments || !Array.isArray(sources)) return null;
  const refs = sources.slice(0, 20).flatMap(value =>
    record(value) && !value.contextId && !value.contextChunkId && typeof value.sectionId === "string" &&
    typeof value.documentId === "string" && typeof value.documentVersionId === "string" &&
    typeof value.excerpt === "string" && value.excerpt.trim()
      ? [{ sectionId: value.sectionId, version: value.documentVersionId, document: value.documentId, text: value.excerpt }]
      : []);
  if (!refs.length) return null;
  const sections = await db.documentSection.findMany({
    where: { projectId, id: { in: refs.map(row => row.sectionId) } },
    select: { id: true, documentVersionId: true, parseRevision: true, normalizedText: true,
      documentVersion: { select: { documentId: true } } }
  });
  const grants = await permittedInputs(db, share, sections.map(row => [{
    kind: "document_section", id: row.id, revision: row.parseRevision, hash: row.documentVersionId
  }]));
  for (const ref of refs) {
    const section = sections.find((row, i) => grants[i] && row.id === ref.sectionId &&
      row.documentVersionId === ref.version && row.documentVersion.documentId === ref.document &&
      row.normalizedText.startsWith(ref.text));
    if (section) return { ...brain, payloadJson: { executiveSummary: section.normalizedText.slice(0, Math.min(220, ref.text.length)) } };
  }
  return null;
}
