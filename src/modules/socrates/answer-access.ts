import type { Prisma } from "@prisma/client";
import { authorizeLineage, readAnswerLineage, readLineage, unavailableEvidence, type Lineage, type LineageRef } from "../../lib/retrieval/lineage.js";

type Row = { role: string; answerPayloadJson?: unknown };
export function answerDependencies(message: Row) {
  // Only an original user-authored question has no system-provided parents.
  if (message.role === "user" && message.answerPayloadJson == null) return [];
  return message.role === "assistant"
    ? readAnswerLineage(message.answerPayloadJson) : readLineage(message.answerPayloadJson);
}

export async function visibleMessages(db: Prisma.TransactionClient, projectId: string, actorUserId: string, rows: readonly Row[]) {
  return authorizeLineage(db, projectId, actorUserId, rows.map(answerDependencies));
}

export async function assertAnswerCurrent(db: Prisma.TransactionClient, projectId: string, actorUserId: string, seal: Lineage) {
  if (!(await authorizeLineage(db, projectId, actorUserId, [seal.refs]))[0]) throw unavailableEvidence();
}

const kinds = new Map(Object.entries({
  dataset_profile: "document_section", document: "document_chunk", timeline: "project_event",
  proposal: "change_proposal", livedoc: "revision", socrates: "socrates_message",
  member: "member", responsibility: "responsibility", subscription: "subscription",
  github: "github_evidence", vscode: "vscode"
}));

export function evidenceRef(item: {
  evidenceId: string; sourceType: string; hash?: string; revision?: number
}): LineageRef {
  const [prefix, id, ...rest] = item.evidenceId.split(":");
  const kind = item.sourceType === "communication_message" || item.sourceType === "slack_message"
    ? "message" : kinds.get(prefix);
  if (!id || !kind || rest.length) throw unavailableEvidence();
  return { kind, id, ...(item.hash ? { hash: item.hash } : {}), ...(item.revision != null ? { revision: item.revision } : {}) };
}

export const withheldContent = "This message is unavailable because its sources or permissions changed or could not be verified. Ask again to check current evidence.";
