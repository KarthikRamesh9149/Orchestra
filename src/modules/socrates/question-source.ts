import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { sealLineage, unavailableEvidence, type Lineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import type { QuestionSource } from "./schemas.js";

// Preserve the origin even when the user edits the proposed question. An
// independent, typed question has no generated parent. Never trust client
// hashes, titles or quotations as authority to read an underlying source.
export async function sealQuestion(db: PrismaClient, input: {
  projectId: string;
  actorUserId: string;
  questionSource?: QuestionSource;
  promptLineage?: Lineage;
}): Promise<Lineage | null> {
  const { projectId, actorUserId, questionSource: source, promptLineage } = input;
  if (!source) return promptLineage ? sealLineage(db, projectId, actorUserId, promptLineage.refs) : null;
  return db.$transaction(async tx => {
    const refs: LineageRef[] = [...(promptLineage?.refs ?? [])];
    if (source.kind === "prior_question") {
      // An old answer can lack verifiable inputs. Its owner's independent
      // question can still start a separate conversation, with its own pin.
      const parent = await tx.socratesMessage.findFirst({
        where: { id: source.messageId, sessionId: source.sessionId, role: "user",
          session: { projectId, userId: actorUserId } },
        select: { id: true, content: true, answerPayloadJson: true, responseStatus: true }
      });
      // An edited draft can differ from the question that seeded it. Bind the
      // displayed original to the same database snapshot used to seal it.
      if (!parent || parent.responseStatus === "failed" || parent.answerPayloadJson !== null || !parent.content.trim() ||
          createHash("sha256").update(parent.content.trim()).digest("hex") !== source.questionDigest) {
        throw unavailableEvidence();
      }
      refs.push({ kind: "socrates_message", id: parent.id });
    } else if (source.kind === "suggestion") {
      const parent = await tx.socratesMessage.findFirst({
        where: { id: source.messageId, role: "assistant", responseStatus: "completed",
          session: { projectId, userId: actorUserId } },
        select: { id: true }
      });
      if (!parent) throw unavailableEvidence();
      refs.push({ kind: "socrates_message", id: parent.id });
    } else {
      const { versionId, documentId, parseRevision, anchorId, quote } = source;
      const version = await tx.documentVersion.findFirst({
        where: { id: versionId, documentId, projectId, parseRevision, status: { in: ["ready", "partial"] },
          document: { projectId, currentVersionId: versionId, archivedAt: null } },
        select: { document: { select: { title: true } } }
      });
      if (!version || version.document.title.slice(0, 240) !== source.title) throw unavailableEvidence();
      refs.push({ kind: "document_identity", id: documentId },
        { kind: "document_version", id: versionId, revision: parseRevision });
      if (quote !== undefined) {
        const section = await tx.documentSection.findUnique({
          where: { documentVersionId_parseRevision_anchorId: {
            documentVersionId: versionId, parseRevision, anchorId: anchorId!
          } },
          select: { id: true, projectId: true, normalizedText: true }
        });
        if (!section || section.projectId !== projectId || !section.normalizedText.trim().includes(quote)) {
          throw unavailableEvidence();
        }
        refs.push({ kind: "document_passage", id: section.id, revision: parseRevision });
      }
    }
    return sealLineage(tx, projectId, actorUserId, refs);
  }, { isolationLevel: "RepeatableRead" });
}
