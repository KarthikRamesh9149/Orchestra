import type { Prisma } from "@prisma/client";
import { authorizeLineage, authorizeProjectLineage, readLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import { authorizeDocumentEvidence } from "../../lib/retrieval/source-access.js";

type Db = Prisma.TransactionClient;
type Version = { id: string; sourceLabel?: string | null; lineageJson?: unknown };

export async function filterLinked<T>(
  db: Db, projectId: string, actor: string, rows: T[], group: (row: T) => LineageRef[] | null
) {
  const groups = rows.map(group);
  const [permissions, shared] = await Promise.all([
    authorizeLineage(db, projectId, actor, groups), authorizeProjectLineage(db, projectId, groups)
  ]);
  return rows.filter((_, i) => permissions[i] && shared[i]);
}

// A direct upload may be unparsed or an explicitly selected historical version.
// Its own parse state is not authority to reuse it as current evidence. The
// underlying dependencies of a derived version must still be current and shared.
export async function readableVersions<T extends Version>(
  db: Db, projectId: string, actor: string | null, versions: T[]
): Promise<T[]> {
  const bound = await authorizeDocumentEvidence(db, projectId,
    versions.map(documentVersion => ({ documentVersionId: documentVersion.id, documentVersion })));
  const derived = bound.filter(({ documentVersion: v }) => v.lineageJson != null || v.sourceLabel === "generated_by_socrates");
  const groups = derived.map(({ documentVersion }) => {
    const refs = readLineage(documentVersion.lineageJson);
    if (!refs || !refs.length || (documentVersion.sourceLabel === "generated_by_socrates" &&
      !refs.some(ref => ref.kind === "project" && ref.id === projectId && ref.hash))) return null;
    return refs;
  });
  const [shared, personal] = await Promise.all([
    authorizeProjectLineage(db, projectId, groups),
    actor ? authorizeLineage(db, projectId, actor, groups) : null
  ]);
  const denied = new Set(derived.filter((_, i) => !shared[i] || (personal && !personal[i])).map(row => row.documentVersionId));
  return bound.filter(row => !denied.has(row.documentVersionId)).map(row => row.documentVersion);
}

export async function assertReadableVersion(db: Db, projectId: string, actor: string | null, version: Version) {
  if (!(await readableVersions(db, projectId, actor, [version])).length) throw unavailableEvidence();
}
