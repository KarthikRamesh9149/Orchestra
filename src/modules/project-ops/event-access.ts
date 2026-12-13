import type { Prisma, ProjectEvent } from "@prisma/client";
import { authorizeLineage, authorizeProjectLineage, readLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";

type EventWitness = Pick<ProjectEvent, "id"|"updatedAt"|"linkedRefType"|"linkedRefId"|"lineageJson"|"source">;

// Match the live resolver's digest. An old copy of authorized event text is
// not interchangeable with a later edit under a different source grant.
export function projectEventRef({ id, updatedAt, linkedRefType, linkedRefId, lineageJson, source }: EventWitness): LineageRef {
  return { kind: "project_event", id, hash: lineageDigest({ id, updatedAt, linkedRefType, linkedRefId, lineageJson, source }) };
}

export function eventParents(type?: string | null, id?: string | null, lineageJson?: unknown): LineageRef[] {
  const refs = lineageJson == null ? [] : readLineage(lineageJson);
  if (!refs) throw unavailableEvidence();
  if (type === "suggestion" || type === "socrates_action") {
    if (!refs.length) throw unavailableEvidence();
    return refs;
  }
  if (!type && !id || /^manual_[a-z_]+_reference$/.test(type ?? "")) return refs;
  if (!type || !id) throw unavailableEvidence();
  return [...refs, {kind:type,id}];
}

// The organization calendar contains more than one project. Never resolve a
// linked event using a different project's membership or shared job scope.
export async function visibleEvents<T extends EventWitness & {projectId:string}>(
  db: Prisma.TransactionClient, actor: string | null, rows: T[]
): Promise<T[]> {
  const groups = new Map<string,T[]>();
  for (const row of rows) {
    const group = groups.get(row.projectId) ?? [];
    group.push(row);
    groups.set(row.projectId,group);
  }
  const included = new Set<T>();
  for (const [projectId,group] of groups) {
    const refs = group.map(row => [projectEventRef(row)]);
    const visible = actor ? await authorizeLineage(db,projectId,actor,refs) : await authorizeProjectLineage(db,projectId,refs);
    group.forEach((row,i) => { if (visible[i]) included.add(row); });
  }
  return rows.filter(row=>included.has(row));
}
