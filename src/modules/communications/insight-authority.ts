import type { Prisma } from "@prisma/client";
import {
  authorizeLineage, authorizeProjectLineage, readLineage, unavailableEvidence, type Lineage, type LineageRef
} from "../../lib/retrieval/lineage.js";

type Db = Prisma.TransactionClient;
type InsightKind = "message_insight" | "thread_insight";

export async function assertCommunicationInputs(
  db: Db, projectId: string, actorUserId: string | null, refs: readonly LineageRef[]
) {
  const [shared] = await authorizeProjectLineage(db, projectId, [refs]);
  if (!shared || (actorUserId !== null && !(await authorizeLineage(db, projectId, actorUserId, [refs]))[0])) {
    throw unavailableEvidence();
  }
}

export function classifierInputs(lineage: Lineage) {
  const refs = readLineage({ __lineage: lineage });
  if (!refs?.some(r => r.kind === "message" && r.hash) || !refs.some(r => r.kind === "thread_subject" && r.hash))
    throw unavailableEvidence();
  return refs;
}

type Insight = { id: string; generatedProposalId?: string | null };
export function insightRefs(kind: InsightKind, row: Insight): LineageRef[] {
  return [{ kind, id: row.id },
    ...(row.generatedProposalId ? [{ kind: "change_proposal", id: row.generatedProposalId }] : [])];
}

export async function visibleCommunicationRows<T>(
  db: Db, projectId: string, actorUserId: string, rows: T[], refs: (row: T) => LineageRef[] | null
) {
  const permitted = await authorizeLineage(db, projectId, actorUserId, rows.map(refs));
  return rows.filter((_, index) => permitted[index]);
}
