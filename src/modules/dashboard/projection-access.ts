import type { Prisma } from '@prisma/client';
import { visibleRows } from "../../lib/retrieval/authorized-rows.js";
import { lineageDigest, proposalDigest } from '../../lib/retrieval/lineage-digest.js';
import { authorizeDocumentEvidence, hasRecordedApproval } from '../../lib/retrieval/source-access.js';

type Db = Prisma.TransactionClient;

type AggregateSource = {
  id: string;
  documents: { id: string; currentVersionId: string | null; archivedAt: Date | null;
    versions: { id: string; sourceLabel: string | null; lineageJson: unknown }[] }[];
  changeProposals: { id: string; links: readonly unknown[]; status: string; acceptedBy: string | null; acceptedAt: Date | null }[];
  decisions: { id: string; status: string; acceptedBy: string | null; acceptedAt: Date | null }[];
  artifacts: { id: string }[];
  messageInsights: { id: string; generatedProposalId: string | null }[];
};

export async function visibleProject<T extends AggregateSource>(db: Db, project: T, actorUserId?: string): Promise<T> {
  const current = project.documents.flatMap(document => {
    const version = document.versions.find(version => version.id === document.currentVersionId);
    return !document.archivedAt && version ? [{ document, documentVersionId: version.id, documentVersion: { ...version, documentId: document.id } }] : [];
  });
  const permitted = await authorizeDocumentEvidence(db, project.id, current);
  const [documents, changeProposals, decisions, artifacts, messageInsights] = await Promise.all([
    visibleRows(db, project.id, permitted, row =>
      row.documentVersion.sourceLabel === 'generated_by_socrates' || row.documentVersion.lineageJson != null
        ? [{ kind: 'document_version', id: row.documentVersionId }] : [], actorUserId),
    // Resolve the complete record including all shared decision origins.
    // Also pin the digest of the row about to be displayed. A later change
    // can never authorize an earlier title read by the aggregate query.
    visibleRows(db, project.id, project.changeProposals, row => [
      { kind: "change_proposal", id: row.id, hash: proposalDigest(row, row.links) }
    ], actorUserId),
    visibleRows(db, project.id, project.decisions, row => [
      { kind: "proposal_decision", id: row.id, hash: lineageDigest(row) }
    ], actorUserId),
    visibleRows(db, project.id, project.artifacts, row => [{ kind: 'artifact', id: row.id }], actorUserId),
    visibleRows(db, project.id, project.messageInsights, row => [
      { kind: 'message_insight', id: row.id },
      ...(row.generatedProposalId ? [{ kind: 'change_proposal', id: row.generatedProposalId }] : [])
    ], actorUserId)
  ]);
  return {
    ...project,
    documents: documents.map(({ document, documentVersion }) => ({ ...document, versions: [documentVersion] })),
    changeProposals: changeProposals.filter(row => row.status !== 'accepted' || hasRecordedApproval(row)),
    decisions: decisions.filter(row => row.status !== 'accepted' || hasRecordedApproval(row)),
    artifacts, messageInsights
  };
}

// Determine the first instant of the requested calendar day. Comparing local
// calendar dates avoids assuming a fixed time-zone offset around DST changes.
export function dashboardDay(now: Date, requested?: string): { start: Date; zone: string } {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: requested || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch { return dashboardDay(now, 'UTC'); }
  const zone = format.resolvedOptions().timeZone;
  const key = (time: number) => format.format(time);
  const today = key(now.getTime());
  let low = now.getTime() - 36 * 3600_000, high = now.getTime();
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (key(mid) === today) high = mid;
    else low = mid;
  }
  return { start: new Date(high), zone };
}
