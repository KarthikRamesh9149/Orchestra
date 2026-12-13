import { workerErrorCode } from "../../lib/jobs/worker-errors.js";
import { withAiDispatch } from "../../lib/ai/dispatch.js";
import { withCommittedWorkerRead } from "../../lib/jobs/committed-read.js";
import { canReadCommunicationMessage, readableCommunicationSelect } from "../../lib/retrieval/source-access.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { AppEnv } from "../../config/env.js";
import { AppError } from "../../app/errors.js";
import type { EmbeddingProvider } from "../../lib/ai/provider.js";
import { buildMessageContextualContent, buildMessageLexicalContent } from "../../lib/communications/message-contextualize.js";
import { stableBodyHash } from "../../lib/communications/idempotency.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import { JobNames, type JobDispatcher } from "../../lib/jobs/types.js";
import { chunkText } from "../../lib/retrieval/chunking.js";
import { AuditService } from "../audit/service.js";

type Db = Prisma.TransactionClient;
type IndexJob = { messageId: string; sourceBodyHash?: string; idempotencyKey?: string };
const skip = (skippedReason: string) => ({ indexed: false, chunkCount: 0, skippedReason });

function loadSource(db: Db, id: string) {
  return db.communicationMessage.findUnique({
    where: { id },
    include: {
      thread: true,
      connector: readableCommunicationSelect.connector,
      attachments: { select: { filename: true, projectId: true, connectorId: true, provider: true }, orderBy: { id: "asc" } },
      project: { select: { orgId: true, status: true } }
    }
  });
}

type Source = NonNullable<Awaited<ReturnType<typeof loadSource>>>;

function eligible(message: Source) {
  return message.project.status === "active" && canReadCommunicationMessage(message) &&
    message.attachments.every(row => row.projectId === message.projectId && row.connectorId === message.connectorId &&
      row.provider === message.provider) &&
    message.bodyHash === stableBodyHash(message.bodyText, message.bodyHtml);
}

// Seal everything sent to the embedding provider, including attribution,
// attachment names and Fireflies segments that can change without a body edit.
function signature(message: Source) {
  return lineageDigest({
    ...buildProviderChunkMetadata(message), orgId: message.project.orgId, projectId: message.projectId, bodyHash: message.bodyHash,
    senderLabel: message.senderLabel, senderEmail: message.senderEmail,
    subject: message.thread.subject, participants: message.thread.participantsJson,
    filenames: message.attachments.map(row => row.filename),
    segments: message.provider === "fireflies_ai" ? extractFirefliesSegments(message.rawMetadataJson) : [],
    metadata: extractSafeProviderEvidenceMetadata(message.rawMetadataJson)
  });
}

function stillCurrent(db: Db, id: string, original: string) {
  return withCommittedWorkerRead(db, async fresh => {
    const row = await loadSource(fresh, id);
    return !!row && eligible(row) && signature(row) === original;
  });
}

export class MessageIndexingService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly embeddingProvider: EmbeddingProvider,
    private readonly auditService: AuditService,
    private readonly jobs: JobDispatcher,
    private readonly env?: Pick<AppEnv, "BETA_COMMUNICATION_CHANGE_DETECTION_ENABLED" | "BETA_COMMUNICATION_AUTO_CLASSIFY_ENABLED">
  ) {}

  async runIndexJob(input: IndexJob) {
    if (input.idempotencyKey) {
      await this.prisma.jobRun.upsert({
        where: { idempotencyKey: input.idempotencyKey },
        update: {
          jobType: "index_communication_message",
          status: "running",
          startedAt: new Date(),
          finishedAt: null,
          lastError: null,
          attemptCount: { increment: 1 }
        },
        create: {
          jobType: "index_communication_message",
          status: "running",
          idempotencyKey: input.idempotencyKey,
          startedAt: new Date(),
          attemptCount: 1
        }
      });
    }

    try {
      const result = await this.indexCommunicationMessage(input.messageId, input);
      if (input.idempotencyKey) {
        await this.prisma.jobRun.update({
          where: { idempotencyKey: input.idempotencyKey },
          data: {
            status: "completed",
            finishedAt: new Date(),
            lastError: null
          }
        });
      }
      return result;
    } catch (error) {
      if (input.idempotencyKey) {
        await this.prisma.jobRun.update({
          where: { idempotencyKey: input.idempotencyKey },
          data: {
            status: "failed",
            finishedAt: new Date(),
            lastError: workerErrorCode(error)
          }
        });
      }
      throw error;
    }
  }

  async indexCommunicationMessage(messageId: string, job?: IndexJob) {
    const message = await loadSource(this.prisma, messageId);
    if (!message) return skip("source_unavailable");
    if (message.isDeletedByProvider) {
      // A delayed cleanup must never delete a newer, restored version.
      await this.prisma.communicationMessageChunk.deleteMany({
        where: { messageId, message: { isDeletedByProvider: true } }
      });
      return skip("provider_deleted");
    }
    if (!eligible(message)) return skip("source_unavailable");
    const expectedBodyHash = message.bodyHash;
    if (job && ((!job.idempotencyKey && !job.sourceBodyHash) ||
      (job.idempotencyKey && job.idempotencyKey !== jobKeys.indexCommunicationMessage(messageId, expectedBodyHash)) ||
      (job.sourceBodyHash && job.sourceBodyHash !== expectedBodyHash))) return skip("source_changed");
    const contentSignature = signature(message);
    const existingChunks = await this.prisma.communicationMessageChunk.findMany({
      where: { messageId },
      orderBy: { chunkIndex: "asc" }
    });

    const firefliesSegments = message.provider === "fireflies_ai" ? extractFirefliesSegments(message.rawMetadataJson) : [];
    const attachmentNames = message.attachments
      .map((attachment) => attachment.filename)
      .filter((value): value is string => Boolean(value && value.trim().length > 0));
    const lexicalContent = buildMessageLexicalContent({
      bodyText: message.bodyText,
      senderLabel: message.senderLabel,
      senderEmail: message.senderEmail,
      subject: message.thread.subject,
      attachmentNames
    });
    const chunks =
      firefliesSegments.length > 0
        ? firefliesSegments.map((segment, index) => ({
            chunkIndex: index,
            content: segment.text,
            tokenCount: Math.max(1, Math.ceil(segment.text.length / 4)),
            metadata: {
              ...buildProviderChunkMetadata(message),
              ...extractSafeProviderEvidenceMetadata(message.rawMetadataJson),
              ...segment,
              timestampLabel: formatFirefliesTimestampRange(segment.startMs, segment.endMs),
              contentSignature
            }
          }))
        : chunkText({
            content: message.bodyText,
            documentTitle: message.thread.subject ?? `Thread ${message.threadId}`,
            kind: "communication_message",
            headingPath: [message.senderLabel],
            pageNumber: null,
            chunkSize: 220,
            overlapSize: 40
          }).map((chunk) => ({
            ...chunk,
            metadata: {
              ...buildProviderChunkMetadata(message),
              ...extractSafeProviderEvidenceMetadata(message.rawMetadataJson),
              senderLabel: message.senderLabel,
              senderEmail: message.senderEmail,
              subject: message.thread.subject,
              contentSignature
            }
          }));

    if (existingChunks.length && existingChunks.length === chunks.length && existingChunks.every((row, index) => {
      const metadata = row.metadataJson as {sourceBodyHash?: unknown; contentSignature?: unknown; semanticIndexed?: unknown} | null;
      return row.chunkIndex === index && row.content === chunks[index]?.content &&
        metadata?.sourceBodyHash === expectedBodyHash && metadata.contentSignature === contentSignature &&
        (this.embeddingProvider.unavailable || metadata.semanticIndexed === true);
    })) return { indexed: false, chunkCount: existingChunks.length };

    // Keep the complete previous index intact if a provider fails. Do not hold
    // source locks during an external request or publish an incomplete batch.
    const prepared: Array<{chunk: typeof chunks[number]; chunkContext: string; embedding?: number[]}> = [];
    for (const chunk of chunks) {
      const firefliesMetadata = "metadata" in chunk ? (chunk.metadata as Record<string, unknown>) : null;
      const chunkContext =
        message.provider === "fireflies_ai" && firefliesMetadata
          ? buildFirefliesChunkContext({
              meetingTitle: String(firefliesMetadata.meetingTitle ?? message.thread.subject ?? "Fireflies meeting"),
              speakerName: typeof firefliesMetadata.speakerName === "string" ? firefliesMetadata.speakerName : null,
              timestampLabel: String(firefliesMetadata.timestampLabel ?? ""),
              text: chunk.content
            })
          : buildMessageContextualContent({
              provider: message.provider,
              senderLabel: message.senderLabel,
              senderEmail: message.senderEmail,
              sentAt: message.sentAt,
              bodyText: chunk.content,
              thread: message.thread,
              attachmentNames
            });
      // Local lexical evidence must survive deliberately unavailable semantic
      // indexing. Never substitute mock vectors or claim semantic completion.
      let embedding: number[] | undefined;
      if (!this.embeddingProvider.unavailable) {
        if (!await stillCurrent(this.prisma, messageId, contentSignature)) return skip("source_changed");
        try {
          embedding = await withAiDispatch(async () => {
            if (!await stillCurrent(this.prisma, messageId, contentSignature)) {
              throw new AppError(409, "The message changed before indexing.", "source_access_changed");
            }
          }, () =>
            this.embeddingProvider.embedText(chunkContext));
        } catch (error) {
          if (error instanceof AppError && error.code === "source_access_changed") return skip("source_changed");
          if (!(error instanceof AppError) || !['ai_request_budget_exceeded', 'embedding_not_configured'].includes(error.code)) throw error;
        }
      }
      prepared.push({chunk, chunkContext, embedding});
    }

    if (!await stillCurrent(this.prisma, messageId, contentSignature)) return skip("source_changed");
    const published = await this.prisma.$transaction(async tx => {
      // Lock in ingestion order only for the publication step. Connector and
      // thread changes must complete before this check or wait until commit.
      await tx.$queryRaw`SELECT id FROM projects WHERE id=${message.projectId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM communication_connectors WHERE id=${message.connectorId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM communication_threads WHERE id=${message.threadId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM communication_messages WHERE id=${message.id}::uuid FOR UPDATE`;
      if (!await stillCurrent(tx, messageId, contentSignature)) return false;
      await tx.communicationMessageChunk.deleteMany({ where: { messageId } });
      for (const {chunk, chunkContext, embedding} of prepared) {
        const created = await tx.communicationMessageChunk.create({
          data: {
            messageId, threadId: message.threadId, projectId: message.projectId,
            connectorId: message.connectorId, provider: message.provider,
            chunkIndex: chunk.chunkIndex, content: chunk.content, contextualContent: chunkContext,
            lexicalContent, tokenCount: chunk.tokenCount,
            metadataJson: { ...chunk.metadata, sourceBodyHash: expectedBodyHash, semanticIndexed: !!embedding }
          }
        });
        if (embedding) await tx.$executeRawUnsafe(
          "UPDATE communication_message_chunks SET embedding = CAST($1 AS extensions.vector) WHERE id = CAST($2 AS uuid)",
          `[${embedding.join(",")}]`, created.id
        );
      }
      return true;
    }, { timeout: 30000 });
    if (!published) return skip("source_changed");
    const indexedCount = prepared.length;

    await this.auditService.record({
      orgId: message.project.orgId,
      projectId: message.projectId,
      eventType: "communication_message_indexed",
      entityType: "communication_message",
      entityId: message.id,
      payload: {
        connectorId: message.connectorId,
        provider: message.provider,
        chunkCount: indexedCount
      }
    });

    if (this.shouldAutoClassifyMessages()) {
      const classifyKey = jobKeys.classifyMessageInsight(message.id, expectedBodyHash);
      await this.prisma.jobRun.upsert({
        where: { idempotencyKey: classifyKey },
        update: {
          jobType: JobNames.classifyMessageInsight,
          status: "pending",
          payloadJson: { projectId: message.projectId, messageId: message.id, idempotencyKey: classifyKey }
        },
        create: {
          jobType: JobNames.classifyMessageInsight,
          status: "pending",
          idempotencyKey: classifyKey,
          payloadJson: { projectId: message.projectId, messageId: message.id, idempotencyKey: classifyKey }
        }
      });
      await this.jobs.enqueue(
        JobNames.classifyMessageInsight,
        { projectId: message.projectId, messageId: message.id, idempotencyKey: classifyKey },
        classifyKey
      );
    }

    return { indexed: true, chunkCount: indexedCount };
  }

  private shouldAutoClassifyMessages() {
    return this.env?.BETA_COMMUNICATION_CHANGE_DETECTION_ENABLED !== false &&
      this.env?.BETA_COMMUNICATION_AUTO_CLASSIFY_ENABLED !== false;
  }
}

function buildProviderChunkMetadata(message: {
  id: string;
  connectorId: string;
  threadId: string;
  provider: string;
  providerMessageId?: string | null;
  providerPermalink?: string | null;
  sentAt: Date;
  rawMetadataJson?: unknown;
  isDeletedByProvider?: boolean;
}) {
  return {
    provider: message.provider,
    connectorId: message.connectorId,
    threadId: message.threadId,
    messageId: message.id,
    providerMessageId: message.providerMessageId ?? null,
    providerPermalink: message.providerPermalink ?? null,
    sourceSubType: extractSourceSubType(message.rawMetadataJson),
    sentAt: message.sentAt.toISOString(),
    unavailable: message.isDeletedByProvider ?? false
  };
}

function extractSourceSubType(rawMetadata: unknown) {
  if (!rawMetadata || typeof rawMetadata !== "object" || Array.isArray(rawMetadata)) {
    return null;
  }
  const value = (rawMetadata as Record<string, unknown>).sourceSubType;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function extractSafeProviderEvidenceMetadata(rawMetadata: unknown) {
  if (!rawMetadata || typeof rawMetadata !== "object" || Array.isArray(rawMetadata)) {
    return {};
  }
  const raw = rawMetadata as Record<string, unknown>;
  const metadata: Record<string, unknown> = {};
  for (const key of ["noteId", "segmentIndex", "startTime", "endTime", "transcriptSource", "sourceKind", "platformShape", "notTruth"]) {
    const value = raw[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
      metadata[key] = value;
    }
  }
  const speaker = raw.speaker;
  if (speaker && typeof speaker === "object" && !Array.isArray(speaker)) {
    const source = (speaker as Record<string, unknown>).source;
    const diarizationLabel = (speaker as Record<string, unknown>).diarizationLabel;
    metadata.speaker = {
      source: typeof source === "string" ? source : "unknown",
      diarizationLabel: typeof diarizationLabel === "string" ? diarizationLabel : null
    };
  }
  const folders = raw.folderMembership;
  if (Array.isArray(folders)) {
    metadata.folderIds = folders
      .map((folder) => (folder && typeof folder === "object" ? (folder as Record<string, unknown>).id : null))
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  }
  return metadata;
}

type FirefliesSegmentMetadata = {
  speakerName: string | null;
  speakerEmail: string | null;
  speakerId: string | null;
  startMs: number;
  endMs: number | null;
  text: string;
  segmentIndex: number;
  transcriptId: string;
  meetingTitle: string;
};

function extractFirefliesSegments(rawMetadata: unknown): FirefliesSegmentMetadata[] {
  if (!rawMetadata || typeof rawMetadata !== "object") return [];
  const fireflies = (rawMetadata as { fireflies?: unknown }).fireflies;
  if (!fireflies || typeof fireflies !== "object") return [];
  const segments = (fireflies as { segments?: unknown }).segments;
  if (!Array.isArray(segments)) return [];
  return segments
    .map((segment): FirefliesSegmentMetadata | null => {
      if (!segment || typeof segment !== "object") return null;
      const item = segment as Record<string, unknown>;
      if (typeof item.text !== "string" || item.text.trim().length === 0) return null;
      return {
        speakerName: typeof item.speakerName === "string" ? item.speakerName : null,
        speakerEmail: typeof item.speakerEmail === "string" ? item.speakerEmail : null,
        speakerId: typeof item.speakerId === "string" ? item.speakerId : null,
        startMs: typeof item.startMs === "number" ? item.startMs : 0,
        endMs: typeof item.endMs === "number" ? item.endMs : null,
        text: item.text,
        segmentIndex: typeof item.segmentIndex === "number" ? item.segmentIndex : 0,
        transcriptId: typeof item.transcriptId === "string" ? item.transcriptId : "",
        meetingTitle: typeof item.meetingTitle === "string" ? item.meetingTitle : "Fireflies meeting"
      };
    })
    .filter((segment): segment is FirefliesSegmentMetadata => Boolean(segment));
}

function buildFirefliesChunkContext(input: {
  meetingTitle: string;
  speakerName: string | null;
  timestampLabel: string;
  text: string;
}) {
  return [
    "Fireflies.ai meeting transcript segment",
    `Meeting: ${input.meetingTitle}`,
    `Speaker: ${input.speakerName ?? "Unknown speaker"}`,
    `Timestamp: ${input.timestampLabel}`,
    input.text
  ].join("\n");
}

function formatFirefliesTimestampRange(startMs: number, endMs: number | null) {
  return `${formatFirefliesMs(startMs)}-${formatFirefliesMs(endMs ?? startMs)}`;
}

function formatFirefliesMs(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
}
