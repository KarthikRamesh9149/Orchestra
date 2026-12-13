import type { DeepResearchRun, Prisma } from '@prisma/client';
import { lineageDigest } from '../../lib/retrieval/lineage-digest.js';
import { assertTeamAccess, pinTeamAccess } from '../projects/membership-authority.js';
import type { EvidenceCard } from '../../lib/retrieval/evidence-pack.js';
import type { RetrievalCandidate } from '../../lib/retrieval/types.js';
import {
  authorizeLineage, readLineage, unavailableEvidence, type LineageRef
} from '../../lib/retrieval/lineage.js';

// Pin the actual synthesis inputs, including cards absent from the model's
// citations. Presentation labels, links, excerpts and model output confer no access.
export function researchInputs(cards: EvidenceCard[], candidates: RetrievalCandidate[]): LineageRef[] {
  const refs: LineageRef[] = [];
  function add(kind: string, ...ids: unknown[]) {
    const values = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (!values.length || new Set(values).size !== 1) throw unavailableEvidence();
    refs.push({ kind, id: values[0] });
  }
  for (const card of cards) {
    const { trace, citationRef } = card;
    const target = card.openTarget?.targetRef;
    const cited = (kind: string) => citationRef?.type === kind ? citationRef.id : undefined;
    switch (card.sourceType) {
      case 'document_section':
      case 'document_chunk': {
        if (trace.documentChunkId || cited('document_chunk')) add('document_chunk', trace.documentChunkId, cited('document_chunk'));
        if (trace.documentSectionId || cited('document_section')) add('document_section', trace.documentSectionId, cited('document_section'));
        if (!trace.documentChunkId && !cited('document_chunk') && !trace.documentSectionId && !cited('document_section')) {
          throw unavailableEvidence();
        }
        if (target?.documentVersionId) add('document_version', target.documentVersionId);
        break;
      }
      case 'communication_message':
      case 'slack_message':
        add('message', trace.messageId, target?.messageId, cited('message'));
        break;
      case 'decision_record':
        add('decision_record', trace.decisionRecordId, target?.decisionRecordId, cited('decision_record'));
        break;
      case 'github_evidence':
        add('github_evidence', target?.evidenceId, cited('github_evidence'));
        break;
      case 'brain_node':
        add('brain_node', trace.brainNodeId, target?.brainNodeId, cited('brain_node'));
        break;
      case 'product_brain':
        add('artifact', trace.artifactVersionId, target?.artifactVersionId, cited('product_brain'));
        break;
      case 'live_doc_section': {
        const matches = candidates.filter(item => item.sourceType === 'live_doc_section' &&
          item.id === cited('live_doc_section'));
        add('artifact', trace.artifactVersionId, target?.artifactVersionId, ...matches.map(item => item.containerId));
        break;
      }
      case 'project_event':
        add('project_event', target?.eventId, cited('project_event'));
        break;
      default: throw unavailableEvidence();
    }
  }
  return refs;
}

export function assertResearchReader(db: Prisma.TransactionClient, projectId: string, userId: string, orgId: string) {
  return assertTeamAccess(db, projectId, userId, 'internal', undefined, undefined, orgId);
}

// Check the original inputs even if the persisted report has been replaced by
// a different, independently readable one. A timestamp alone cannot identify
// either its private seal or the focus and results about to be returned.
export async function assertResearchAccess(
  db: Prisma.TransactionClient, run: DeepResearchRun, userId: string, writeRole?: 'internal' | 'manager'
) {
  const { projectId, orgId, resultsJson: results } = run;
  const refs = readLineage(results);
  if (!refs?.some(ref => ref.kind === 'project' && ref.id === projectId && ref.hash)) throw unavailableEvidence();
  const sources = (results as { sources?: unknown[] }).sources;
  if (Array.isArray(sources) && sources.some(item => (item as { kind?: string } | null)?.kind === 'internal') &&
      !refs.some(ref => ref.kind !== 'project' && ref.hash)) throw unavailableEvidence();
  if (writeRole) {
    // The recommendation or Memory write may itself have waited. Pin the
    // report only after that wait, before comparing its current contents.
    const [locked] = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM deep_research_runs WHERE id = ${run.id}::uuid
        AND project_id = ${projectId}::uuid AND org_id = ${orgId}::uuid AND status = 'completed' FOR SHARE`;
    if (!locked) throw unavailableEvidence();
  }
  if (!(await authorizeLineage(db, projectId, userId, [refs]))[0]) throw unavailableEvidence();
  const current = await db.deepResearchRun.findUnique({ where: { id: run.id } });
  if (!current || current.status !== 'completed' || lineageDigest(current) !== lineageDigest(run)) {
    throw unavailableEvidence();
  }
  // The lineage traversal can involve multiple queries. Check the reader
  // again at delivery, including expiry during the traversal.
  if (writeRole) await pinTeamAccess(db, projectId, userId, writeRole, orgId);
  else await assertResearchReader(db, projectId, userId, orgId);
  return refs;
}
