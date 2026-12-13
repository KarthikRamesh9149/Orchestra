import type { LineageRef } from "./lineage.js";

// Source row identifiers are local to a domain. Unknown kinds cannot
// disappear from a projection by being filtered out of its access check.
const kinds = new Map(Object.entries({
  product_brain: "artifact", live_doc: "artifact", artifact_version: "artifact",
  document_section: "document_section", document_version: "document_version",
  communication_message: "message", brain_node: "brain_node", project_context: "project_context",
  decision_record: "decision_record", change_proposal: "change_proposal",
  project_diagram: "diagram", coding_requirements: "coding_requirement",
  project_responsibility: "responsibility", dashboard_snapshot: "dashboard",
  agent_context_pack: "agent_pack", agent_run: "agent_run", agent_quality_review: "agent_review"
}));

export type AgentSource = { sourceRefType: string; sourceRefId: string };

export function agentSourceRef(source: AgentSource): LineageRef {
  return { kind: kinds.get(source.sourceRefType) ?? "unsupported_agent_source", id: source.sourceRefId };
}

export function coversAgentSources(refs: LineageRef[] | null, sources: readonly unknown[]) {
  if (!refs) return false;
  const keys = new Set(refs.map(ref => ref.kind + ":" + ref.id));
  return sources.every(value => {
    if (!value || typeof value !== "object") return false;
    const source = value as Partial<AgentSource>;
    if (typeof source.sourceRefType !== "string" || typeof source.sourceRefId !== "string") return false;
    const ref = agentSourceRef(source as AgentSource);
    return kinds.has(source.sourceRefType) && keys.has(ref.kind + ":" + ref.id);
  });
}

// Older pack builders embedded a candidate title or a disabled provider in
// free-text diagnostics even when that row was dropped before sealing. The
// original inputs cannot be recovered from the selected rows. Never replay
// those copies through a list, review, file, or an indirect lineage edge.
export const omittedCitation = "An invalid source citation was omitted.";
export const omittedOpenTarget = "An invalid source link was omitted.";
export function safePackDiagnostics(row: {
  bodyMarkdown?: unknown; sectionsJson?: unknown; warningsJson?: unknown; limitationsJson?: unknown
}) {
  if (row.warningsJson != null && (!Array.isArray(row.warningsJson) ||
      row.warningsJson.some(item => item !== omittedCitation && item !== omittedOpenTarget))) return false;
  const legacy = /Excluded invalid (?:citation|open target) for |Excluded disabled provider evidence from |Communication evidence from disabled providers was excluded:/i;
  return ![row.bodyMarkdown, row.sectionsJson, row.limitationsJson].some(value =>
    value != null && legacy.test(typeof value === "string" ? value : JSON.stringify(value)));
}
