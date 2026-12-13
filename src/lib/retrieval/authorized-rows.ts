import type { Prisma } from "@prisma/client";
import { authorizeLineage, authorizeProjectLineage, type LineageRef } from "./lineage.js";

type Db = Prisma.TransactionClient;

// Shared summaries can only depend on sources usable without a private session.
// Resolve references in batches and apply visibility before ranking or counting.
export async function visibleRows<T>(db: Db, projectId: string, rows: T[],
  refs: (row: T) => LineageRef[] | null, actorUserId?: string) {
  const visible: T[] = [];
  for (let start = 0; start < rows.length; start += 256) {
    const batch = rows.slice(start, start + 256);
    const groups = batch.map(refs);
    const allowed = actorUserId
      ? await authorizeLineage(db, projectId, actorUserId, groups)
      : await authorizeProjectLineage(db, projectId, groups);
    visible.push(...batch.filter((_, i) => allowed[i]));
  }
  return visible;
}
