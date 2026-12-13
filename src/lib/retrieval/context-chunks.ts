import type { Prisma, ProjectContextType } from "@prisma/client";
import { chunkText, estimateTokenCount } from "./chunking.js";
import { lineageDigest } from "./lineage-digest.js";

export const contextIndexInclude = {
  linkedMember: { select: { user: { select: { displayName: true } } } },
  attachments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] }
} satisfies Prisma.ProjectContextEntryInclude;

type ContextRow = Prisma.ProjectContextEntryGetPayload<{ include: typeof contextIndexInclude }>;

// Input identity includes all rendered fields, even when an in-place edit
// leaves the timestamp or the previously stored body hash unchanged.
export function contextIndexDigest(entry: ContextRow) {
  const { id, orgId, projectId, source, type, title, body, bodyHash, participantsJson, tagsJson,
    sourceDate, linkedMemberId, importance, lineageJson, deepResearchRunId } = entry;
  const attachments = (entry.attachments ?? []).map(({ id, attachmentKind, mimeType, originalFilename,
    filename, caption, description }) => ({ id, attachmentKind, mimeType, originalFilename, filename, caption, description }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return lineageDigest({ id, orgId, projectId, source, type, title, body, bodyHash, participantsJson, tagsJson,
    sourceDate, linkedMemberId, linkedMember: entry.linkedMember?.user.displayName, importance, lineageJson,
    deepResearchRunId, attachments });
}

export function currentContextChunk(row: { contextEntryId: string; metadataJson: Prisma.JsonValue;
  chunkIndex: number; rawText: string; contextualText: string; lexicalText: string | null; contextEntry: ContextRow }) {
  const { contextEntry: entry, metadataJson } = row;
  if (entry.id !== row.contextEntryId || entry.status !== "active" || entry.deletedAt || !entry.bodyHash) return false;
  if (metadataJson && typeof metadataJson === "object" && !Array.isArray(metadataJson)) {
    if ("bodyHash" in metadataJson && metadataJson.bodyHash !== entry.bodyHash) return false;
    if ("contextDigest" in metadataJson) return metadataJson.contextDigest === contextIndexDigest(entry);
  }
  // Upgrades may have only a body hash or no pin. Reproduce their exact text
  // from the authorized current entry without embedding or changing history.
  if (!entry.body || !Number.isSafeInteger(row.chunkIndex) || row.chunkIndex < 0) return false;
  const expected = buildContextChunks(entry)[row.chunkIndex];
  return !!expected && expected.rawText === row.rawText && expected.contextualText === row.contextualText &&
    expected.lexicalText === row.lexicalText;
}

const chunkingTypes = new Set<ProjectContextType>(["chat_export", "manual_transcript", "meeting_note"]);
export const imageContextLimitation =
  "This image was not parsed as text. Socrates only has the user-provided caption/description unless vision summary is enabled.";

export function buildContextChunks(entry: ContextRow) {
  const participants = jsonStringArray(entry.participantsJson);
  const tags = jsonStringArray(entry.tagsJson);
  const linkedMember = entry.linkedMember?.user.displayName ?? null;
  const attachments = (entry.attachments ?? []).map((attachment) => ({
    attachmentId: attachment.id,
    attachmentKind: attachment.attachmentKind,
    mimeType: attachment.mimeType,
    originalFilename: attachment.originalFilename ?? attachment.filename,
    caption: attachment.caption,
    description: attachment.description
  }));
  const limitations = attachments.some((attachment) => attachment.attachmentKind === "image")
    ? [imageContextLimitation]
    : [];
  const prefixParts = [
    `Manual context: ${entry.type} / ${entry.title}`,
    participants.length ? `participants ${participants.join(", ")}` : null,
    tags.length ? `tags ${tags.join(", ")}` : null,
    entry.sourceDate ? entry.sourceDate.toISOString().slice(0, 10) : null,
    linkedMember ? `linked member ${linkedMember}` : null
  ].filter(Boolean);
  const prefix = `${prefixParts.join(" / ")} — `;
  const chunkSize = chunkingTypes.has(entry.type) ? 500 : 900;
  const chunks = chunkText({
    content: entry.body,
    documentTitle: entry.title,
    kind: entry.type,
    headingPath: [entry.type, entry.title],
    pageNumber: null,
    chunkSize,
    overlapSize: 80
  });
  const baseChunks = chunks.length
    ? chunks
    : [{ chunkIndex: 0, content: entry.body, contextualContent: entry.body, tokenCount: estimateTokenCount(entry.body) }];

  return baseChunks.map((chunk) => {
    const contextualText = `${prefix}${chunk.content}`;
    return {
      chunkIndex: chunk.chunkIndex,
      rawText: chunk.content,
      contextualText,
      lexicalText: `${entry.title}\n${entry.type}\n${participants.join(" ")}\n${tags.join(" ")}\n${linkedMember ?? ""}\n${entry.body}`,
      tokenEstimate: chunk.tokenCount,
      metadataJson: {
        contextType: entry.type,
        importance: entry.importance,
        participants,
        tags,
        sourceDate: entry.sourceDate?.toISOString() ?? null,
        linkedMemberId: entry.linkedMemberId,
        attachments,
        limitations
      }
    };
  });
}

export function jsonStringArray(value: Prisma.JsonValue) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
