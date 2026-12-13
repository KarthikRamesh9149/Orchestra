import type { RetrievalCandidate } from "./types.js";
import type { LineageRef } from "./lineage.js";

// Prefer the stored parent identity to an evidence slot, chunk alias or
// mutable human-readable section name. Unknown families never get a grant.
export function candidateLineage(row: RetrievalCandidate): LineageRef[] | null {
  const ref = (kind: string, id?: string) => id ? [{ kind, id }] : null;
  let root: LineageRef[] | null;
  switch (row.sourceType) {
    case "document_chunk":
      root = row.documentChunkId ? ref("document_chunk", row.documentChunkId)
        : row.documentSectionId ? ref("document_section", row.documentSectionId) : ref("document_chunk", row.id);
      break;
    case "live_doc_section":
      root = ref("artifact", row.artifactVersionId ?? row.containerId);
      break;
    case "product_brain":
      root = ref("artifact", row.artifactVersionId ?? row.containerId ?? row.id);
      break;
    case "brain_node": root = ref("brain_node", row.brainNodeId ?? row.id); break;
    case "communication_message":
      root = row.sourceBodyHash ? [{ kind: "message", id: row.messageId ?? row.id, hash: row.sourceBodyHash }] : null;
      break;
    case "change_proposal": root = ref("change_proposal", row.changeProposalId ?? row.id); break;
    case "decision_record": root = ref("decision_record", row.decisionRecordId ?? row.id); break;
    case "dashboard_snapshot": root = ref("dashboard", row.dashboardSnapshotId ?? row.id); break;
    case "project_context": {
      const id = row.contextId ?? row.containerId;
      root = id && row.sourceBodyHash ? [{ kind: "project_context", id, hash: row.sourceBodyHash }] : null;
      break;
    }
    case "project_diagram": root = ref("diagram", row.diagramId ?? row.id); break;
    case "coding_requirements": root = ref("coding_requirement", row.codingRequirementsId ?? row.id); break;
    case "project_responsibility": root = ref("responsibility", row.responsibilityId ?? row.id); break;
    default: return null;
  }
  if (!root) return null;
  for (const [kind, ids] of [["document_section", row.linkedSectionIds], ["message", row.linkedMessageIds],
    ["change_proposal", row.linkedChangeProposalIds], ["decision_record", row.decisionRecordIds]] as const) {
    for (const id of ids ?? []) root.push({ kind, id });
  }
  return root;
}
