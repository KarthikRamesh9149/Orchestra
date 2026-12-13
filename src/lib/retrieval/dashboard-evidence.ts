import { z } from "zod";
import type { LineageRef } from "./lineage.js";

export const DASHBOARD_FRESH_MS = 5 * 60 * 1000;
export const DASHBOARD_SAMPLE_LIMIT = 8;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const label = z.string().max(300);
const title = z.object({ id, title: label }).strict();
const samples = <T extends z.ZodType>(item: T) => z.array(item).max(DASHBOARD_SAMPLE_LIMIT);

// Only this projection is suitable as shared evidence. A rich UI response can
// contain private history, connector state and aggregates with no source IDs.
const schema = z.object({
  scope: z.literal("project"),
  evidenceVersion: z.literal(1),
  dashboardKind: z.literal("fde_readiness"),
  computedAt: z.iso.datetime(),
  project: z.object({ id, name: label }).strict(),
  decisions: samples(title.extend({ status: z.literal("accepted") })),
  changes: samples(title.extend({ status: z.enum(["detected", "needs_review", "accepted"]) })),
  documents: samples(title),
  responsibilities: samples(title.extend({ status: z.enum(["open", "blocked", "in_progress"]) })),
  findings: samples(z.object({ id, warning: z.enum(["blocking_conflict", "unsafe_to_touch"]) }).strict()),
  __lineage: z.object({
    v: z.literal(1),
    refs: z.array(z.object({
      kind: z.string().regex(/^[a-z_]{1,40}$/), id, hash: z.string().min(1).max(256).optional(),
      revision: z.number().int().nonnegative().optional()
    }).strict()).max(8192)
  }).strict()
}).strict();

export type DashboardEvidenceSource = Omit<z.infer<typeof schema>, "__lineage">;

export function dashboardEvidenceRefs(source: DashboardEvidenceSource): LineageRef[] {
  return [
    { kind: "project", id: source.project.id },
    ...source.decisions.map(({ id }) => ({ kind: "decision_record", id })),
    ...source.changes.map(({ id }) => ({ kind: "change_proposal", id })),
    ...source.documents.map(({ id }) => ({ kind: "document_identity", id })),
    ...source.responsibilities.map(({ id }) => ({ kind: "responsibility", id })),
    ...source.findings.map(({ id }) => ({ kind: "fde_finding", id }))
  ];
}

// For replay of a dated citation, the resolver also checks each stored digest
// against the current source graph. Parsing alone never confers access.
export function parseDashboardEvidence(projectId: string, payload: unknown) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success || parsed.data.project.id !== projectId) return null;
  const { __lineage, ...view } = parsed.data;
  const pins = new Set(__lineage.refs.filter(ref => ref.hash).map(ref => ref.kind + ":" + ref.id));
  const required = dashboardEvidenceRefs(view).map(ref => ref.kind + ":" + ref.id);
  if (new Set(required).size !== required.length || required.some(key => !pins.has(key))) return null;
  const warningCard = (warning: "blocking_conflict" | "unsafe_to_touch") => {
    const count = view.findings.filter(row => row.warning === warning).length;
    return count ? { value: count, status: "red" } : { value: null, status: "unknown" };
  };
  return {
    ...view,
    limitations: ["Only recent, verified items are shown. Missing warnings do not establish readiness."],
    readinessSummary: {
      blockingConflicts: warningCard("blocking_conflict"),
      unsafeToTouchFiles: warningCard("unsafe_to_touch")
    }
  };
}

// Direct summaries must also be recent. Never expire the underlying historical
// reference merely because the user last opened their dashboard five minutes ago.
export function readDashboardEvidence(projectId: string, snapshot: { computedAt: Date; payloadJson: unknown }) {
  const at = snapshot.computedAt;
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return null;
  const age = Date.now() - at.getTime();
  if (age < 0 || age > DASHBOARD_FRESH_MS) return null;
  const view = parseDashboardEvidence(projectId, snapshot.payloadJson);
  return view && view.computedAt === at.toISOString() ? view : null;
}
