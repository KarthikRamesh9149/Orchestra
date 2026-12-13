import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import type { Prisma } from "@prisma/client";
import { authorizeLineage, unavailableEvidence } from "../../lib/retrieval/lineage.js";

export async function eligibleAgentRows<T extends {id: string}>(
  db: Prisma.TransactionClient, projectId: string, actor: string, kind: string, rows: readonly T[],
  allowedMessageProviders?: ReadonlySet<string>
) {
  const result: T[] = [];
  for (let i = 0; i < rows.length; i += 128) {
    const batch = rows.slice(i, i + 128);
    const allowed = await authorizeLineage(db, projectId, actor, batch.map(row => [{kind, id: row.id}]), allowedMessageProviders);
    result.push(...batch.filter((_, index) => allowed[index]));
  }
  return result;
}

export async function requireAgentRow(
  db: Prisma.TransactionClient, projectId: string, actor: string, kind: string, id: string,
  allowedMessageProviders?: ReadonlySet<string>
) {
  const [allowed] = await authorizeLineage(db, projectId, actor, [[{kind, id}]], allowedMessageProviders);
  if (!allowed) throw unavailableEvidence();
}

export function publicAgentMetadata(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { __lineage: _, ...visible } = value as Record<string, unknown>;
  return visible;
}

// Keep the binding beside the in-memory result, never in JSON returned to
// callers. A second lookup by ID after dispatch cannot prove what was read.
export type AgentObservation = {
  kind: "agent_pack" | "agent_run";
  rows: { id: string; hash: string }[];
  counted: string[];
};
const observations = new WeakMap<object, AgentObservation>();

export function observeAgentRead<T extends object>(
  result: T, kind: AgentObservation["kind"], rows: readonly { id: string }[], counted: readonly { id: string }[] = rows
): T {
  observations.set(result, {
    kind, rows: rows.map(row => ({ id: row.id, hash: lineageDigest(row) })), counted: counted.map(row => row.id)
  });
  return result;
}

export function agentObservation(result: object) {
  const observed = observations.get(result);
  if (!observed) throw unavailableEvidence();
  return observed;
}

export async function assertObservedAgents(
  tx: Prisma.TransactionClient, projectId: string, observed: AgentObservation
) {
  if (!observed.rows.length) return;
  const where = { projectId, id: { in: observed.rows.map(row => row.id) }, deletedAt: null, archivedAt: null, visibility: "internal" as const };
  const current = observed.kind === "agent_pack"
    ? await tx.agentContextPack.findMany({ where: { ...where, status: "active" },
      include: { sources: { orderBy: { sortOrder: "asc" } } } })
    : await tx.agentRun.findMany({ where: { ...where, status: { notIn: ["archived", "deleted"] } } });
  const hashes = new Map(current.map(row => [row.id, lineageDigest(row)] as const));
  if (observed.rows.some(row => hashes.get(row.id) !== row.hash)) throw unavailableEvidence();
}
