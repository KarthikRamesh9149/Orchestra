import { sourceRefreshSignature } from "./source-refresh-signature.js";
import { withAiDispatch } from "../../lib/ai/dispatch.js";
import { createHash, randomUUID } from "node:crypto";
import { originalSource, readVerifiedOriginal, verifiedDelivery } from "../../lib/storage/verified-original.js";
import { Prisma } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import type { Document, DocumentVersion, DocumentVisibility, JobRun, PrismaClient, ProjectRole } from "@prisma/client";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { lockUploadAuthority } from "./upload-authority.js";
import { assertReadableVersion, filterLinked, readableVersions } from "./access.js";
import { authorizeLineage, sealLineage, sealProjectLineage, unavailableEvidence, type Lineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import type { EmbeddingProvider } from "../../lib/ai/provider.js";
import type { TranscriptionProvider } from "../../lib/ai/provider.js";
import { isMvpBetaMode } from "../../lib/beta/policy.js";
import { invalidateProjectAggregateCaches } from "../../lib/dashboard/aggregate-cache.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import { isWorkerFacade, withCommittedWorkerRead } from "../../lib/jobs/committed-read.js";
import { PostgresJobDispatcher } from "../../lib/jobs/postgres.js";
import { transactionClient } from "../../lib/jobs/postgres-worker.js";
import { checkBrainReceipt, issueBrainRefresh, issueSourceRefresh, refreshUnavailable, sourceRefreshRequest, stageBrainRefresh } from "../../lib/jobs/source-refresh.js";
import { workerErrorCode } from "../../lib/jobs/worker-errors.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import type { DocumentDelivery, JobDispatcher } from "../../lib/jobs/types.js";
import { JobNames } from "../../lib/jobs/types.js";
import { parseDocumentBuffer } from "../../lib/parsers/index.js";
import { assertDocumentBufferSafe, MAX_PDF_PAGES } from "../../lib/parsers/file-safety.js";
import { parseTextDocument } from "../../lib/parsers/text.js";
import type { TelemetryService } from "../../lib/observability/telemetry.js";
import { chunkText } from "../../lib/retrieval/chunking.js";
import { drainSparseChunkIndex } from "../../lib/retrieval/sparse/ingestion.js";
import type { StorageDriver } from "../../lib/storage/types.js";
import { toAnchorId } from "../../lib/utils/anchors.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";

type UploadRevision = { documentId: string; documentVersionId: string; status: string; parseRevision: number };
const dispatchFailure = "Document processing could not be queued";

// Drive identities are project-scoped. Notion resources also belong to their
// connector. Two resources may have the same title and identical bytes.
export async function connectorDocumentId(db: Prisma.TransactionClient,
  binding: { id: string; documentId: string | null; documentVersionId: string | null } | null,
  projectId: string, provider: "google_drive" | "notion", resourceId: string, connectorId?: string) {
  // Preserve existing links only when the original document belongs to this
  // source alone. Older title-based imports could share a version or history.
  if (binding?.documentId && binding.documentVersionId) {
    const onlyBinding = { some: { id: binding.id }, none: { id: { not: binding.id } } };
    const prior = await db.document.findFirst({
      where: {
        id: binding.documentId, projectId, currentVersionId: binding.documentVersionId, archivedAt: null,
        kind: "reference", visibility: "internal",
        versions: { some: { id: binding.documentVersionId, sourceLabel: provider },
          none: { OR: [{ sourceLabel: null }, { sourceLabel: { not: provider } }] } },
        driveFiles: provider === "google_drive" ? onlyBinding : { none: {} },
        notionResources: provider === "notion" ? onlyBinding : { none: {} }
      },
      select: { id: true }
    });
    if (prior) return prior.id;
  }
  const hex = createHash("sha256").update(JSON.stringify(["connector-document-v1", projectId, provider, connectorId, resourceId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type UploadInput = {
  projectId: string;
  actorUserId: string;
  kind: "prd" | "srs" | "meeting_note" | "call_note" | "reference" | "internal_note" | "other";
  title: string;
  visibility: "internal" | "shared_with_client";
  sourceLabel?: string;
  /** Internal only. Never deserialize a client-supplied manifest. */
  lineage?: Lineage;
  makePrimaryLiveDoc?: boolean;
  fileName: string;
  contentType: string;
  buffer: Buffer;
  operationId?: string;
  /** Internal connector identity only; never accepted by public upload routes. */
  sourceDocumentId?: string;
  /** Trusted connector code. Bind the exact version before its parse job is visible. */
  bindSource?: (tx: Prisma.TransactionClient, version: UploadRevision) => Promise<void>;
};

const documentUploadAllowedExtensions = new Set([".pdf", ".docx", ".txt", ".md", ".markdown", ".csv", ".xlsx"]);
const documentUploadMimeByExtension = new Map<string, string[]>([
  [".pdf", ["application/pdf"]],
  [".docx", ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]],
  [".txt", ["text/plain"]],
  [".md", ["text/markdown", "text/plain"]],
  [".markdown", ["text/markdown", "text/plain"]],
  [".csv", ["text/csv", "application/csv", "application/vnd.ms-excel", "text/plain"]],
  [".xlsx", ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]
]);
const documentUploadAllowedMimes = new Set([...documentUploadMimeByExtension.values()].flat());
const audioUploadMimePattern = /^audio\//i;
const audioUploadExtensionPattern = /\.(mp3|wav|m4a|aac|flac|ogg|webm)$/i;
const binarySniffBytes = 4096;

type JobPayload = {
  documentVersionId: string;
  parseRevision: number;
};

const documentStages = [
  [JobNames.parseDocument, jobKeys.parseDocument],
  [JobNames.chunkDocument, jobKeys.chunkDocument],
  [JobNames.embedDocumentChunks, jobKeys.embedDocumentChunks]
] as const;
type DocumentStage = typeof documentStages[number];
type ProcessingVersion = DocumentVersion & { document: Document };
type EmbeddingInput = { id: string; chunkIndex: number; content: string; contextualContent: string | null };

type PaginationInput = {
  page?: number;
  pageSize?: number;
};

export function buildDocumentStorageKey(projectId: string, documentVersionId: string, checksumSha256: string, fileName: string) {
  return `${projectId}/documents/${documentVersionId}/${checksumSha256}${safeFileExtension(fileName)}`;
}

function safeFileExtension(fileName: string) {
  const baseName = fileName.split(/[\\/]/).pop() ?? "";
  const match = baseName.match(/\.([a-zA-Z0-9]{1,12})$/);
  return match ? `.${match[1].toLowerCase()}` : "";
}

function normalizeUploadContentType(value: string) {
  return (value || "application/octet-stream").split(";")[0].trim().toLowerCase();
}

function normalizedUploadExtension(fileName: string) {
  const match = (fileName.split(/[\\/]/).pop() ?? "").toLowerCase().match(/\.([a-z0-9]{1,12})$/);
  return match ? `.${match[1]}` : "";
}

function extensionForMimeType(mimeType: string) {
  if (mimeType === "application/pdf") return ".pdf";
  if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return ".docx";
  if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return ".xlsx";
  if (mimeType === "text/csv" || mimeType === "application/csv") return ".csv";
  if (mimeType === "text/markdown") return ".md";
  if (mimeType === "text/plain") return ".txt";
  return "";
}

function isLikelyUtf8Text(buffer: Buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, binarySniffBytes));
  if (sample.length === 0) return true;
  if (sample.includes(0)) return false;
  const decoded = sample.toString("utf8");
  if (decoded.includes("\uFFFD")) return false;
  const controlChars = [...decoded].filter((char) => {
    const code = char.charCodeAt(0);
    return code < 32 && ![9, 10, 13].includes(code);
  });
  return controlChars.length / Math.max(decoded.length, 1) < 0.05;
}

function validateDocumentUploadFile(input: Pick<UploadInput, "fileName" | "contentType" | "buffer">) {
  const extension = normalizedUploadExtension(input.fileName);
  const contentType = normalizeUploadContentType(input.contentType);

  if (audioUploadMimePattern.test(contentType) || audioUploadExtensionPattern.test(input.fileName)) {
    throw new AppError(422, "Audio document uploads are disabled in the MVP document upload path", "audio_document_upload_disabled_in_mvp");
  }

  if (!documentUploadAllowedExtensions.has(extension)) {
    if (documentUploadAllowedMimes.has(contentType)) {
      throw new AppError(422, "Document MIME type does not match filename extension", "document_file_type_mismatch");
    }
    throw new AppError(422, "Unsupported document file type", "unsupported_document_file_type");
  }

  if (contentType === "application/octet-stream") {
    if ((extension === ".txt" || extension === ".md" || extension === ".markdown" || extension === ".csv") && isLikelyUtf8Text(input.buffer)) {
      return {
        contentType: extension === ".csv" ? "text/csv" : extension === ".txt" ? "text/plain" : "text/markdown"
      };
    }
    throw new AppError(422, "Unsupported document file type", "unsupported_document_file_type");
  }

  const allowedMimes = documentUploadMimeByExtension.get(extension) ?? [];
  if (!allowedMimes.includes(contentType)) {
    throw new AppError(422, "Document MIME type does not match filename extension", "document_file_type_mismatch");
  }
  const normalizedContentType = extension === ".csv" ? "text/csv" : contentType;
  assertDocumentBufferSafe(normalizedContentType, input.buffer, input.fileName);

  return { contentType: normalizedContentType };
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
    || Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "P2002");
}

type ViewerAction = "open_document" | "open_anchor" | "search_document" | "open_provenance" | "open_message_evidence";

type ViewerPayloadOptions = PaginationInput & {
  versionId?: string;
  anchorId?: string;
  sectionId?: string;
  chunkId?: string;
  highlightCitationId?: string;
};

type AnchorOptions = {
  versionId?: string;
  highlightCitationId?: string;
};

type DocumentSearchOptions = {
  q: string;
  versionId?: string;
  limit?: number;
};

type MessageRef =
  | {
      type: "message";
      id: string;
      senderLabel: string | null;
      sentAt: string | null;
      threadId: string | null;
    }
  | {
      type: "thread";
      id: string;
      subject: string | null;
      lastMessageAt: string | null;
    };

type ViewerChangeMarker = {
  changeProposalId: string | null;
  proposalType: string;
  status: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  title: string;
  summary: string;
  decisionRecordId: string | null;
  linkedBrainNodeIds: string[];
  linkedThreadIds: string[];
  linkedMessageRefs: MessageRef[];
};

type SectionReadModel = {
  sectionId: string;
  anchorId: string;
  citationLabel: string;
  pageNumber: number | null;
  headingPath: string[];
  orderIndex: number;
  text: string;
  changeMarkers: ViewerChangeMarker[];
  linkedDecisionIds: string[];
  linkedMessageRefs: MessageRef[];
  hasCurrentTruthOverlay: boolean;
  currentTruthSummary: string[] | null;
};

type ViewerOpenTarget = ReturnType<DocumentService["buildDocumentSectionOpenTarget"]>;

type DriveSourceReadModel = {
  provider: "google_drive";
  label: "Google Drive";
  fileId: string;
  fileName: string;
  mimeType: string;
  webViewLink: string | null;
  iconLink: string | null;
  ownersSummary: string | null;
  lastModifyingUserSummary: string | null;
  createdTime: string | null;
  modifiedTime: string | null;
  sharedDrive: boolean;
  indexStatus: string;
  openTarget: {
    targetType: string;
    targetRef: Record<string, unknown>;
  };
};

type NotionSourceReadModel = {
  provider: "notion";
  label: "Notion";
  resourceId: string;
  notionResourceId: string;
  resourceType: string;
  title: string;
  url: string | null;
  selectedResourceId: string | null;
  selectedResourceLabel: string | null;
  lastEditedAt: string | null;
  indexStatus: string;
  openTarget: {
    targetType: string;
    targetRef: Record<string, unknown>;
  };
};

type HighlightReadModel = {
  citationId?: string;
  citationType?: string;
  refId: string;
  sectionId: string;
  anchorId: string;
  pageNumber: number | null;
  chunkId: string | null;
  citationLabel: string;
  openTarget: ViewerOpenTarget;
};

type TargetSection = {
  source: "anchor" | "section" | "chunk" | "citation";
  section: {
    id: string;
    anchorId: string;
    pageNumber: number | null;
    headingPath: string[];
    orderIndex: number;
    normalizedText: string;
  };
  chunkId?: string | null;
  citationId?: string;
  citationType?: string;
};

type SectionOverlayBundle = {
  markersBySection: Record<string, ViewerChangeMarker[]>;
  decisionIdsBySection: Record<string, string[]>;
  messageRefsBySection: Record<string, MessageRef[]>;
  truthSummariesBySection: Record<string, string[]>;
};

// Do not forward raw parser failure messages, paths or imported JSON.
function publicParseWarning(value: Prisma.JsonValue | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      value.code !== "document_pdf_pages_without_text" || !Array.isArray(value.pagesWithoutText) ||
      !value.pagesWithoutText.length || value.pagesWithoutText.length > MAX_PDF_PAGES) return {};
  const pages = value.pagesWithoutText.filter((page): page is number =>
    typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= MAX_PDF_PAGES);
  if (pages.length !== value.pagesWithoutText.length) return {};
  return { parseWarning: { code: value.code, pagesWithoutText: pages } };
}

function ensureNonEmptySections(
  sections: Array<{ title: string; headingPath: string[]; pageNumber: number | null; text: string; metadataJson?: Record<string, unknown> }>
) {
  return sections
    .map((section) => ({
      ...section,
      text: section.text.trim()
    }))
    .filter((section) => section.text.length > 0);
}

function uniqueStrings(values: Array<string | null | undefined>) {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

function buildExcerpt(text: string, query: string) {
  const trimmedText = text.trim();
  const trimmedQuery = query.trim().toLowerCase();
  const lower = trimmedText.toLowerCase();
  const matchIndex = lower.indexOf(trimmedQuery);

  if (matchIndex === -1) {
    return trimmedText.slice(0, 220);
  }

  const start = Math.max(matchIndex - 80, 0);
  const end = Math.min(matchIndex + query.length + 120, trimmedText.length);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < trimmedText.length ? "..." : "";
  return `${prefix}${trimmedText.slice(start, end)}${suffix}`;
}

function computeSearchScore(sectionText: string, query: string, headingPath: string[]) {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedText = sectionText.toLowerCase();
  const firstMatchIndex = normalizedText.indexOf(normalizedQuery);
  const occurrenceBoost = firstMatchIndex === -1 ? 0 : 1 / (firstMatchIndex + 1);
  const headingBoost = headingPath.some((value) => value.toLowerCase().includes(normalizedQuery)) ? 1 : 0;
  return headingBoost + occurrenceBoost;
}

export class DocumentService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageDriver,
    private readonly jobs: JobDispatcher,
    private readonly embeddings: EmbeddingProvider,
    private readonly transcriptionProvider: TranscriptionProvider,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly telemetry: TelemetryService,
    private readonly env?: AppEnv
  ) {}

  async getUploadOperation(projectId: string, actorUserId: string, operationId: string) {
    await this.projectService.ensureProjectMemberCanUploadContext(projectId, actorUserId);
    let version = await this.prisma.documentVersion.findFirst({
      where: { id: operationId, projectId, uploadedBy: actorUserId, document: { projectId, archivedAt: null } },
      select: {
        id: true,
        documentId: true, sourceLabel: true, lineageJson: true,
        status: true,
        parseRevision: true
      }
    });
    if (!version) {
      const audit = await this.prisma.auditEvent.findFirst({
        where: {
          projectId,
          actorUserId,
          eventType: { in: ["document_uploaded", "document_upload_deduplicated"] },
          payloadJson: { path: ["operationId"], equals: operationId }
        },
        orderBy: { createdAt: "desc" },
        select: { entityType: true, entityId: true, payloadJson: true }
      });
      const payload = audit?.payloadJson && typeof audit.payloadJson === "object" && !Array.isArray(audit.payloadJson)
        ? audit.payloadJson as { versionId?: unknown }
        : null;
      const versionId = audit?.entityType === "document_version"
        ? audit.entityId
        : typeof payload?.versionId === "string" ? payload.versionId : null;
      if (versionId) {
        version = await this.prisma.documentVersion.findFirst({
          where: { id: versionId, projectId, document: { projectId, archivedAt: null } },
          select: { id: true, documentId: true, sourceLabel: true, lineageJson: true, status: true, parseRevision: true }
        });
      }
    }
    if (!version) return null;
    await assertReadableVersion(this.prisma, projectId, actorUserId, version);
    const identity = currentAuthenticatedRequest();
    if (identity) await this.prisma.$transaction(tx =>
      lockUploadAuthority(tx, this.env, projectId, identity.orgId, actorUserId));
    return {
      documentId: version.documentId,
      documentVersionId: version.id,
      status: version.status,
      parseRevision: version.parseRevision,
      operationId
    };
  }

  async uploadFile(input: UploadInput) {
    const validatedFile = validateDocumentUploadFile(input);
    await this.projectService.ensureProjectMemberCanUploadContext(input.projectId, input.actorUserId);

    const managed = input.sourceLabel === "google_drive" || input.sourceLabel === "notion";
    if (managed !== Boolean(input.bindSource) || (managed && !input.sourceDocumentId)) throw unavailableEvidence();
    if ((input.sourceLabel === "generated_by_socrates") !== Boolean(input.lineage)) throw unavailableEvidence();
    if (input.lineage && !input.lineage.refs.some(ref => ref.kind === "project" && ref.id === input.projectId && ref.hash)) {
      throw unavailableEvidence();
    }
    const checksumSha256 = createHash("sha256").update(input.buffer).digest("hex");
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: input.projectId }
    });

    const existingOperation = input.operationId
      ? await this.prisma.documentVersion.findUnique({
          where: { id: input.operationId },
          include: { document: { select: { id: true, projectId: true, kind: true, title: true, visibility: true, currentVersionId: true, archivedAt: true } } }
        })
      : null;
    if (existingOperation) {
      return this.reconcileUploadOperation(existingOperation, input, project, checksumSha256, validatedFile.contentType);
    }

    const existingDocument = await this.prisma.document.findFirst({
      where: {
        projectId: input.projectId,
        kind: input.kind,
        ...(input.sourceDocumentId ? { id: input.sourceDocumentId } : {
          title: input.title,
          versions: { none: { sourceLabel: { in: ["google_drive", "notion"] } } },
          driveFiles: { none: {} }, notionResources: { none: {} }
        }),
        visibility: input.visibility,
        archivedAt: null
      },
      include: {
        versions: {
          where: {
            checksumSha256
          },
          orderBy: {
            createdAt: "desc"
          },
          take: 1
        }
      }
    });

    const duplicateVersion = existingDocument?.versions[0];
    if (duplicateVersion && input.bindSource) {
      return this.reconcileUploadOperation({ ...duplicateVersion, document: existingDocument }, input, project, checksumSha256, validatedFile.contentType);
    }
    if (duplicateVersion && (!input.sourceDocumentId || duplicateVersion.id === existingDocument?.currentVersionId)) {
      await assertReadableVersion(this.prisma, input.projectId, input.actorUserId, duplicateVersion);
      if (input.lineage && (duplicateVersion.lineageJson == null || lineageDigest(duplicateVersion.lineageJson) !== lineageDigest({ __lineage: input.lineage }))) {
        throw unavailableEvidence();
      }
      const recovered = await this.recoverUpload(input, project, checksumSha256, { ...duplicateVersion, document: existingDocument });
      return {
        documentId: existingDocument.id,
        documentVersionId: duplicateVersion.id,
        status: recovered.status,
        parseRevision: recovered.parseRevision,
        deduplicated: true,
        operationId: input.operationId
      };
    }

    // The browser keeps this UUID after an ambiguous timeout. Persisting it as
    // the version id lets a later reconciliation identify the exact mutation
    // without a second schema or a blind replay.
    const documentVersionId = input.operationId ?? randomUUID();
    // The operation id claims the database version. Each physical write has a
    // separate object key, so a losing request can only clean up its own bytes.
    const storageAttemptId = randomUUID();
    const fileKey = buildDocumentStorageKey(input.projectId, storageAttemptId, checksumSha256, input.fileName);
    try {
      await this.storage.putObject({
        key: fileKey,
        body: input.buffer,
        contentType: validatedFile.contentType
      });
    } catch (error) {
      // A failed acknowledgement can follow a successful private write.
      await this.discardStagedUpload(fileKey);
      throw error;
    }

    let created: UploadRevision;
    let commitPossible = false;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const lineageJson = input.lineage ? { __lineage: await sealLineage(tx, input.projectId, input.actorUserId, input.lineage.refs) } : undefined;
        if (lineageJson) await sealProjectLineage(tx, input.projectId, lineageJson.__lineage.refs);
        const document = existingDocument ?? await tx.document.create({
          data: {
            ...(input.sourceDocumentId ? { id: input.sourceDocumentId } : {}),
            projectId: input.projectId,
            kind: input.kind,
            title: input.title,
            uploadedBy: input.actorUserId,
            visibility: input.visibility
          }
        });
        const version = await tx.documentVersion.create({
          data: {
            id: documentVersionId,
            documentId: document.id,
            projectId: input.projectId,
            fileKey,
            checksumSha256,
            mimeType: validatedFile.contentType,
            fileSize: BigInt(input.buffer.length),
            status: "pending",
            sourceLabel: input.sourceLabel,
            lineageJson,
            uploadedBy: input.actorUserId,
            parseRevision: 1
          }
        });
        await tx.document.update({
          where: { id: document.id, projectId: input.projectId, archivedAt: null,
            ...(input.bindSource ? { currentVersionId: document.currentVersionId } : {}) },
          data: { currentVersionId: version.id, ...(input.bindSource ? { title: input.title } : {}) }
        });
        const revision = { documentId: document.id, documentVersionId: version.id, status: version.status, parseRevision: version.parseRevision };
        if (input.bindSource) {
          await input.bindSource(tx, revision);
          await assertReadableVersion(tx, input.projectId, input.actorUserId, version);
        }
        await this.stageDocumentJob(tx, revision);
        await this.publishUpload(tx, input, project, revision);
        commitPossible = true;
        return revision;
      });
    } catch (error) {
      if (input.operationId && isUniqueConstraintError(error)) {
        let claimed: any = null;
        try {
          claimed = await this.prisma.documentVersion.findUnique({
            where: { id: input.operationId },
            include: { document: { select: { id: true, projectId: true, kind: true, title: true, visibility: true, currentVersionId: true, archivedAt: true } } }
          });
        } finally {
          await this.discardStagedUpload(fileKey);
        }
        if (claimed) return this.reconcileUploadOperation(claimed, input, project, checksumSha256, validatedFile.contentType);
        throw new AppError(409, "Upload operation conflicts with a different or incomplete upload", "document_upload_operation_conflict");
      }
      // A failed callback cannot have committed this attempt. In particular,
      // a revoked request need not be able to query the document again.
      if (!commitPossible) {
        await this.discardStagedUpload(fileKey);
        throw error;
      }
      // A separate read can see no row while COMMIT is still in flight.
      // Only a committed winner with a different key rules this attempt out.
      // Retain unresolved attempts for reconciliation after writes have stopped.
      const claimed = await this.prisma.documentVersion.findUnique({
        where: { id: documentVersionId }, select: { fileKey: true }
      }).catch(() => undefined);
      if (claimed?.fileKey && claimed.fileKey !== fileKey) {
        await this.discardStagedUpload(fileKey);
      }
      throw error;
    }

    await this.dispatchDocumentJob(created);

    await this.enqueueDashboardRefresh(input.projectId, "document_uploaded");
    return { ...created, operationId: input.operationId };
  }

  private async discardStagedUpload(key: string) {
    // The random attempt key is private to this request. Deleting it is
    // idempotent even if the first acknowledgement was lost.
    try {
      await this.storage.deleteObject(key);
    } catch {
      try {
        await this.storage.deleteObject(key);
      } catch {
        throw new AppError(503, "Could not confirm staged file cleanup", "document_upload_cleanup_failed");
      }
    }
  }

  private async reconcileUploadOperation(
    version: any,
    input: UploadInput,
    project: { id: string; orgId: string },
    checksumSha256: string,
    contentType: string
  ) {
    const matchingInput = version.projectId === input.projectId
      && (!input.sourceDocumentId || version.documentId === input.sourceDocumentId)
      && version.document?.projectId === input.projectId
      && version.document?.kind === input.kind
      && (input.sourceDocumentId ? version.document?.id === input.sourceDocumentId : version.document?.title === input.title)
      && version.document?.visibility === input.visibility
      && version.checksumSha256 === checksumSha256
      && version.mimeType === contentType
      && BigInt(version.fileSize) === BigInt(input.buffer.length)
      && (version.sourceLabel ?? undefined) === input.sourceLabel
      && version.uploadedBy === input.actorUserId;
    if (!matchingInput) {
      throw new AppError(409, "Upload operation conflicts with a different upload", "document_upload_operation_conflict");
    }

    if (version.document.archivedAt || (input.lineage && (version.lineageJson == null ||
        lineageDigest(version.lineageJson) !== lineageDigest({ __lineage: input.lineage })))) throw unavailableEvidence();
    if (!input.bindSource) await assertReadableVersion(this.prisma, input.projectId, input.actorUserId, version);
    const recovered = await this.recoverUpload(input, project, checksumSha256, version);
    return {
      documentId: version.documentId,
      documentVersionId: version.id,
      status: recovered.status,
      parseRevision: recovered.parseRevision,
      deduplicated: true,
      operationId: input.operationId
    };
  }

  // The durable job and its ledger share the version and source transaction.
  // Hosted dispatch is keyed and happens only after this transaction commits.
  private async stageDocumentJob(tx: Prisma.TransactionClient, { documentVersionId, parseRevision }: JobPayload,
    [name, makeKey]: DocumentStage = documentStages[0]) {
    const payload = { documentVersionId, parseRevision };
    const idempotencyKey = makeKey(documentVersionId, parseRevision);
    const receipt = await tx.jobRun.upsert({
      where: { idempotencyKey }, update: this.jobs.enqueueSourceRefresh ? { idempotencyKey } : {},
      create: { idempotencyKey, jobType: name, status: "pending", payloadJson: payload }
    });
    if (this.jobs instanceof PostgresJobDispatcher) {
      await new PostgresJobDispatcher(transactionClient(tx)).enqueue(name, payload, idempotencyKey);
    }
    return receipt;
  }

  private async sendDocumentJob(name: DocumentStage[0], payload: JobPayload, idempotencyKey: string, receiptId?: string) {
    const enqueue = this.jobs.enqueueDocumentStage?.bind(this.jobs);
    if (!enqueue) return this.jobs.enqueue(name, payload, idempotencyKey);
    // Re-adding a retained failed BullMQ ID is a successful no-op. Only a
    // fresh, authorised upload or a durable parent handoff may revive it,
    // and only when no SQL handler has claimed this exact delivery.
    await this.checkJobRevision(payload.documentVersionId, payload.parseRevision);
    const row = await this.prisma.jobRun.findUnique({ where: { idempotencyKey } });
    if (!row || row.jobType !== name || row.idempotencyKey !== idempotencyKey ||
        (receiptId !== undefined && row.id !== receiptId)) throw unavailableEvidence();
    if (row.status === "completed") {
      if (name === JobNames.embedDocumentChunks) this.embeddingHandoff(row, payload);
      else this.childReceiptId(row, payload);
      return;
    }
    if (!isDeepStrictEqual(row.payloadJson, payload)) throw unavailableEvidence();
    if (row.status === "running" && row.attemptCount > 0) return;
    if (row.status !== "pending" || row.attemptCount !== 0) throw unavailableEvidence();
    // Do not let an earlier pending read rearm a handler failure after a
    // concurrent sender's worker has spent its attempts. PostgreSQL checks
    // the predicate again after any row lock wait. Hold the reservation
    // through the bounded broker operation. A claimant waits on the same row.
    await this.prisma.$transaction(async tx => {
      const reserve = async () => {
        const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM job_runs WHERE id = ${row.id}::uuid AND idempotency_key = ${idempotencyKey}
            AND job_type = ${name} AND payload_json = ${JSON.stringify(payload)}::jsonb
            AND status = 'pending' AND attempt_count = 0 AND started_at IS NULL
            AND finished_at IS NULL AND last_error IS NULL FOR NO KEY UPDATE`;
        if (!locked) throw unavailableEvidence();
        const version = await tx.documentVersion.findUnique({
          where: { id: payload.documentVersionId, parseRevision: payload.parseRevision,
            document: { currentVersionId: payload.documentVersionId, archivedAt: null, project: { status: "active" } } },
          include: { document: true }
        });
        if (!version || version.document.projectId !== version.projectId) throw unavailableEvidence();
        await assertReadableVersion(tx, version.projectId, null, version);
      };
      await reserve();
      // Reconfirm the transaction and current source after any Redis wait,
      // immediately before adding a missing job or retrying a retained one.
      await enqueue({ name, payload, idempotencyKey }, reserve);
    }, { isolationLevel: "ReadCommitted", timeout: 60_000 });
  }

  private async dispatchDocumentJob({ documentVersionId, parseRevision }: JobPayload,
    [name, makeKey]: DocumentStage = documentStages[0]) {
    if (this.jobs instanceof PostgresJobDispatcher) return;
    const idempotencyKey = makeKey(documentVersionId, parseRevision);
    try {
      await this.sendDocumentJob(name, { documentVersionId, parseRevision }, idempotencyKey);
    } catch (error) {
      if (error instanceof AppError &&
          (error.code === "document_dispatch_failed" || error.code === "source_access_changed")) throw error;
      // Do not overwrite a worker that already started after an ambiguous acknowledgement.
      await this.prisma.$transaction(async tx => {
        const failed = await tx.jobRun.updateMany({
          where: { idempotencyKey, jobType: name, status: "pending", attemptCount: 0,
            payloadJson: { equals: { documentVersionId, parseRevision } } },
          data: { status: "failed", lastError: dispatchFailure, finishedAt: new Date() }
        });
        if (failed.count) await tx.documentVersion.updateMany({
          where: { id: documentVersionId, parseRevision, status: { in: ["pending", "processing"] } }, data: { status: "failed" }
        });
      });
      throw new AppError(503, "Your file was stored. Retry this upload to start processing.", "document_dispatch_failed");
    }
  }

  // An upload replay may repair a dropped dispatch at any stage. Never
  // restart running or completed work, or retry a handler failure as delivery.
  private async pendingHostedStage(tx: Prisma.TransactionClient, revision: UploadRevision) {
    const { documentVersionId, parseRevision } = revision;
    const payload = { documentVersionId, parseRevision };
    let nextReceipt: string | undefined;
    for (const stage of documentStages) {
      const [name, makeKey] = stage;
      const idempotencyKey = makeKey(documentVersionId, parseRevision);
      const ledger = await tx.jobRun.findUnique({ where: { idempotencyKey } });
      if ((nextReceipt && nextReceipt !== ledger?.id) || (ledger && ledger.jobType !== name)) throw unavailableEvidence();
      if (ledger?.status === "completed") {
        nextReceipt = this.childReceiptId(ledger, payload);
        continue;
      }
      if (ledger && !isDeepStrictEqual(ledger.payloadJson, payload)) throw unavailableEvidence();
      const status = name === JobNames.parseDocument ? "pending" : "processing";
      if (revision.status === status && (!ledger || (ledger.status === "pending" && ledger.attemptCount === 0))) return stage;
      if (revision.status === status && ledger?.status === "failed" && ledger.attemptCount > 0 && ledger.finishedAt) {
        // A withdrawn source cannot be rewritten during the final failed
        // delivery. An authorized upload can reconcile its visible state
        // once the source returns, without retrying or resetting the worker.
        // Lock the version before its receipt, as publication does. A new
        // owner or revision makes the entire upload transaction roll back.
        const changed = await tx.documentVersion.updateMany({
          where: { id: documentVersionId, documentId: revision.documentId, parseRevision, status,
            document: { archivedAt: null, currentVersionId: documentVersionId } },
          data: { status: "failed" }
        });
        if (changed.count !== 1) throw unavailableEvidence();
        const [failed] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM job_runs WHERE id = ${ledger.id}::uuid AND idempotency_key = ${idempotencyKey}
            AND job_type = ${name} AND payload_json = ${JSON.stringify(payload)}::jsonb
            AND status = 'failed' AND attempt_count = ${ledger.attemptCount} AND finished_at IS NOT NULL
          FOR NO KEY UPDATE`;
        if (!failed) throw unavailableEvidence();
        revision.status = "failed";
        return null;
      }
      if (revision.status !== "failed" || ledger?.status !== "failed" || ledger.attemptCount !== 0 ||
          ledger.lastError !== dispatchFailure) return null;
      await tx.jobRun.update({ where: { idempotencyKey, status: "failed", attemptCount: 0 },
        data: { status: "pending", lastError: null, startedAt: null, finishedAt: null } });
      await tx.documentVersion.update({ where: { id: documentVersionId, parseRevision, status: "failed" }, data: { status } });
      revision.status = status;
      return stage;
    }
    return null;
  }

  // Only a newly authorized connector import may resume an interrupted
  // desktop stage. Never reset a deliberate cancellation or a finished stage.
  private async retryDesktopStage(tx: Prisma.TransactionClient, documentVersionId: string, parseRevision: number) {
    const payload = { documentVersionId, parseRevision };
    for (const [name, key] of documentStages) {
      const idempotencyKey = key(documentVersionId, parseRevision);
      const job = await tx.desktopJob.findUnique({
        where: { name_idempotencyKey: { name, idempotencyKey } }, include: { cancellation: true }
      });
      if (!job || job.cancellation || !isDeepStrictEqual(job.payload, payload)) return false;
      if (job.status === "completed") continue;
      if (job.status !== "failed") return false;
      const ledger = await tx.jobRun.findUnique({ where: { idempotencyKey } });
      if (!ledger || ledger.status !== "failed" || ledger.jobType !== name || !isDeepStrictEqual(ledger.payloadJson, payload)) return false;
      if (!await new PostgresJobDispatcher(transactionClient(tx)).retryFailed(job.id)) return false;
      await tx.jobRun.update({ where: { idempotencyKey, status: "failed" },
        data: { status: "pending", lastError: null, startedAt: null, finishedAt: null } });
      return true;
    }
    return false;
  }

  // An earlier process may have died between committing a hosted upload and
  // publishing to the queue. Recover only the current, authorized revision.
  private async recoverUpload(input: UploadInput, project: { id: string; orgId: string }, checksum: string, version: {
    id: string; status: string; parseRevision: number; document: { id: string; currentVersionId: string | null }
  }) {
    const current = version.document.currentVersionId === version.id;
    const result = await this.prisma.$transaction(async tx => {
      if (input.bindSource) {
        // A freshly downloaded file may revert to earlier bytes. The checksum
        // constraint requires reusing that version, with a new parse revision.
        if (!current && input.operationId === version.id) throw unavailableEvidence();
        await tx.document.update({
          where: { id: version.document.id, projectId: input.projectId, archivedAt: null,
            currentVersionId: version.document.currentVersionId },
          data: { title: input.title, currentVersionId: version.id }
        });
      }
      const where = { id: version.id, projectId: input.projectId, documentId: version.document.id,
        parseRevision: version.parseRevision, document: { archivedAt: null,
          currentVersionId: input.bindSource ? version.id : version.document.currentVersionId } };
      const saved = await tx.documentVersion.findUniqueOrThrow({ where });
      const revision = { documentId: saved.documentId, documentVersionId: saved.id, status: saved.status, parseRevision: saved.parseRevision };
      let dispatch: DocumentStage | null = null;
      if (!current && !input.bindSource) {
        // An ordinary duplicate of a historical version must never restart its jobs.
        await assertReadableVersion(tx, input.projectId, input.actorUserId, saved);
        await this.publishUpload(tx, input, project, revision, checksum);
        return { revision, dispatch: null };
      }
      if (!current) {
        await tx.documentVersion.update({ where, data: {
          status: "pending", parseRevision: { increment: 1 }, parseConfidence: null, parseWarningJson: Prisma.DbNull, processedAt: null
        } });
        revision.status = "pending";
        revision.parseRevision++;
        dispatch = documentStages[0];
      } else if (!(this.jobs instanceof PostgresJobDispatcher)) {
        if (["pending", "processing", "failed"].includes(saved.status)) dispatch = await this.pendingHostedStage(tx, revision);
      } else if (saved.status === "failed") {
        if (input.bindSource && await this.retryDesktopStage(tx, saved.id, saved.parseRevision)) revision.status = "pending";
      } else if (saved.status === "pending") {
        const name = JobNames.parseDocument;
        const idempotencyKey = jobKeys.parseDocument(saved.id, saved.parseRevision);
        const payload = { documentVersionId: saved.id, parseRevision: saved.parseRevision };
        const job = await tx.desktopJob.findUnique({ where: { name_idempotencyKey: { name, idempotencyKey } } });
        if (job && !isDeepStrictEqual(job.payload, payload)) throw unavailableEvidence();
        if (!job) {
          const ledger = await tx.jobRun.findUnique({ where: { idempotencyKey } });
          if (ledger && (ledger.jobType !== name || !isDeepStrictEqual(ledger.payloadJson, payload))) throw unavailableEvidence();
          if (!ledger || (ledger.status === "pending" && ledger.attemptCount === 0)) dispatch = documentStages[0];
        }
      }
      if (input.bindSource) await input.bindSource(tx, revision);
      await assertReadableVersion(tx, input.projectId, input.actorUserId, saved);
      if (dispatch) await this.stageDocumentJob(tx, revision, dispatch);
      await this.publishUpload(tx, input, project, revision, checksum);
      return { revision, dispatch };
    });
    if (result.dispatch) await this.dispatchDocumentJob(result.revision, result.dispatch);
    return result.revision;
  }

  // Commit the version, retry state, audit and primary-source selection as
  // one change. Only the hosted queue dispatch must run after commit.
  private async publishUpload(tx: Prisma.TransactionClient, input: UploadInput,
    project: { id: string; orgId: string }, revision: UploadRevision, duplicateChecksum?: string) {
    const { documentId, documentVersionId, parseRevision } = revision;
    await this.auditService.recordWithClient(tx, {
      orgId: project.orgId,
      projectId: input.projectId,
      actorUserId: input.actorUserId,
      eventType: duplicateChecksum ? "document_upload_deduplicated" : "document_uploaded",
      entityType: duplicateChecksum ? "document_version" : "document",
      entityId: duplicateChecksum ? documentVersionId : documentId,
      payload: {
        ...(duplicateChecksum ? { documentId, checksumSha256: duplicateChecksum } : { versionId: documentVersionId, parseRevision }),
        title: input.title,
        operationId: input.operationId
      }
    });
    await this.maybeSetPrimaryLiveDocSource(tx, {
      project,
      actorUserId: input.actorUserId,
      documentId,
      documentVersionId,
      kind: input.kind,
      sourceLabel: input.sourceLabel,
      force: input.makePrimaryLiveDoc ?? false
    });
    // Last awaited operation. Any authority lost during storage, a competing
    // operation or source binding rolls back every staged effect.
    await lockUploadAuthority(tx, this.env, input.projectId, project.orgId, input.actorUserId);
  }

  private async maybeSetPrimaryLiveDocSource(tx: Prisma.TransactionClient, input: {
    project: { id: string; orgId: string };
    actorUserId: string;
    documentId: string;
    documentVersionId: string;
    kind: UploadInput["kind"];
    sourceLabel?: string;
    force: boolean;
  }) {
    if (input.kind !== "prd" && input.kind !== "srs") {
      if (input.force) {
        throw new AppError(422, "Only PRD or SRS documents can be the primary Live Doc source", "invalid_live_doc_source_kind");
      }
      return null;
    }

    const existing = await tx.projectLiveDocSource.findUnique({
      where: { projectId: input.project.id }
    });
    if (existing && !input.force) {
      return existing;
    }

    const sourceKind = `${input.sourceLabel === "generated_by_socrates" ? "generated" : "uploaded"}_${input.kind}` as const;
    const source = await tx.projectLiveDocSource.upsert({
      where: { projectId: input.project.id },
      create: {
        orgId: input.project.orgId,
        projectId: input.project.id,
        documentId: input.documentId,
        documentVersionId: input.documentVersionId,
        sourceKind,
        setByUserId: input.actorUserId
      },
      update: {
        documentId: input.documentId,
        documentVersionId: input.documentVersionId,
        sourceKind,
        setByUserId: input.actorUserId
      }
    });

    await this.auditService.recordWithClient(tx, {
      orgId: input.project.orgId,
      projectId: input.project.id,
      actorUserId: input.actorUserId,
      eventType: "live_doc_primary_source_set",
      entityType: "document",
      entityId: input.documentId,
      payload: {
        documentId: input.documentId,
        documentVersionId: input.documentVersionId,
        sourceKind,
        force: input.force
      }
    });

    return source;
  }

  async listDocuments(projectId: string, actorUserId: string, opts: PaginationInput = {}) {
    return this.deliverMetadata(projectId, actorUserId, (db, role) =>
      this.documentPage(db, projectId, actorUserId, role, opts));
  }

  // A late page can invalidate a previously counted document. Recompute the
  // entire projection from one fresh snapshot after the first page scan and
  // connector reads, then check the live session outside that snapshot.
  private async deliverMetadata<T>(projectId: string, actorUserId: string,
    project: (db: Prisma.TransactionClient, role: ProjectRole) => Promise<T>) {
    const { projectRole } = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const initial = await project(this.prisma, projectRole);
    const fresh = await this.prisma.$transaction(tx => project(tx, projectRole), {
      isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 30_000
    });
    if (!isDeepStrictEqual(initial, fresh)) throw unavailableEvidence();
    await this.recheckViewerActor(projectId, actorUserId, projectRole);
    return fresh;
  }

  private async documentPage(db: Prisma.TransactionClient, projectId: string, actorUserId: string,
    role: ProjectRole, opts: PaginationInput) {
    const pageSize = Math.min(opts.pageSize ?? 25, 200);
    const page = Math.max(opts.page ?? 1, 1);
    // A role cache cannot establish that a provider, root, revision or
    // generated source is still authorised. Page only after filtering, so
    // counts and titles cannot disclose withheld documents.
    const skip = (page - 1) * pageSize;
    const where = { projectId, archivedAt: null, ...(this.clientDocumentFilter(role) ?? {}) };
    const batch = (offset: number) => db.document.findMany({
      where, select: { id: true, projectId: true, title: true, kind: true, visibility: true,
        currentVersionId: true, createdAt: true, updatedAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: offset, take: 256
    });
    const documents: Awaited<ReturnType<typeof batch>> = [];
    let totalCount = 0;
    const currentVersions: Awaited<ReturnType<DocumentService["loadCurrentVersions"]>> = new Map();
    for (let offset = 0; ; offset += 256) {
      const rows = await batch(offset);
      const versions = await this.loadCurrentVersions(db, rows, projectId, actorUserId);
      for (const document of rows) {
        const version = versions.get(document.currentVersionId ?? "");
        if (!version || version.documentId !== document.id) continue;
        totalCount++;
        if (totalCount <= skip || documents.length === pageSize) continue;
        documents.push(document);
        currentVersions.set(version.id, version);
      }
      if (rows.length < 256) break;
    }
    const driveSources = await this.loadDriveSourcesForDocuments(db, projectId, documents, currentVersions);
    const notionSources = await this.loadNotionSourcesForDocuments(db, projectId, documents, currentVersions);

    const payload = {
      items: documents.map((document) =>
        this.toDocumentListItem(
          document,
          currentVersions.get(document.currentVersionId ?? ""),
          driveSources.get(document.id),
          notionSources.get(document.id)
        )
      ),
      meta: {
        page,
        pageSize,
        totalCount,
        totalPages: Math.ceil(totalCount / pageSize),
        hasMore: skip + documents.length < totalCount
      }
    };
    return payload;
  }

  async getDocument(projectId: string, documentId: string, actorUserId: string) {
    return this.deliverMetadata(projectId, actorUserId, (db, role) =>
      this.documentDetail(db, projectId, documentId, actorUserId, role));
  }

  private async documentDetail(db: Prisma.TransactionClient, projectId: string, documentId: string,
    actorUserId: string, role: ProjectRole) {
    const document = await db.document.findFirstOrThrow({
      where: {
        id: documentId,
        projectId,
        archivedAt: null,
        ...(this.clientDocumentFilter(role) ?? {})
      }
    });

    const versions = await readableVersions(db, projectId, actorUserId, await db.documentVersion.findMany({
      where: {
        documentId: document.id,
        projectId
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }]
    }));

    const currentVersion = versions.find((version) => version.id === document.currentVersionId) ?? null;
    if (!currentVersion) throw unavailableEvidence();
    const driveSource = await this.loadDriveSourceForDocument(projectId, document.id, currentVersion.id, db);
    const notionSource = await this.loadNotionSourceForDocument(projectId, document.id, currentVersion.id, db);

    return {
      id: document.id,
      projectId: document.projectId,
      title: document.title,
      kind: document.kind,
      visibility: document.visibility,
      createdAt: document.createdAt.toISOString(),
      updatedAt: document.updatedAt.toISOString(),
      parseStatus: currentVersion?.status ?? null,
      currentVersion: currentVersion ? this.toVersionSummary(currentVersion, true) : null,
      versions: versions.map((version) => this.toVersionSummary(version, version.id === document.currentVersionId)),
      sourceProvider: driveSource ? "google_drive" : notionSource ? "notion" : currentVersion?.sourceLabel ?? "upload",
      sourceLabel: driveSource ? "Google Drive" : notionSource ? "Notion" : currentVersion?.sourceLabel ?? "Upload",
      source: driveSource ?? notionSource
    };
  }

  async archiveDocument(projectId: string, documentId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectMemberCanUploadContext(projectId, actorUserId);
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, projectId, archivedAt: null },
      select: { id: true, title: true, project: { select: { orgId: true } } }
    });
    if (!document) {
      throw new AppError(404, "Document not found", "document_not_found");
    }

    const archivedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.document.updateMany({
        where: { id: documentId, projectId, archivedAt: null },
        data: { archivedAt }
      });
      if (updated.count !== 1) {
        throw new AppError(409, "Document was already removed", "document_already_archived");
      }
      await this.auditService.recordWithClient(tx, {
        orgId: document.project.orgId,
        projectId,
        actorUserId,
        eventType: "memory_document_archived",
        entityType: "document",
        entityId: document.id,
        payload: { title: document.title, archivedAt: archivedAt.toISOString(), projectRole: member.projectRole }
      });
      // Lock the grant last, as for upload. Never hold it while waiting for
      // the document row, and roll the audit back with the archive on loss.
      await lockUploadAuthority(tx, this.env, projectId, document.project.orgId, actorUserId);
    });
    invalidateProjectAggregateCaches(projectId);

    return { documentId: document.id, archivedAt: archivedAt.toISOString() };
  }

  async getViewerPayload(
    projectId: string,
    documentId: string,
    actorUserId: string,
    opts: ViewerPayloadOptions = {}
  ) {
    const startedAt = process.hrtime.bigint();
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const document = await this.ensureAccessibleDocument(projectId, documentId, member.projectRole);

    const resolvedVersion = await this.resolveDocumentVersion(
      projectId,
      actorUserId,
      document,
      opts.versionId,
      true
    );
    const preResolvedHighlight = opts.highlightCitationId
      ? await this.resolveHighlightCandidate(projectId, document.id, opts.highlightCitationId, member.projectRole, actorUserId)
      : null;

    const explicitTarget = await this.resolveExplicitTarget(projectId, document.id, resolvedVersion.id, opts);
    const highlight = await this.resolveHighlightForVersion(
      projectId,
      document.id,
      resolvedVersion.id,
      opts.highlightCitationId,
      member.projectRole,
      actorUserId,
      preResolvedHighlight
    );
    const effectiveTarget = explicitTarget ?? highlight;

    const pageSize = Math.min(opts.pageSize ?? 200, 200);
    const totalCount = await this.prisma.documentSection.count({
      where: {
        projectId,
        documentVersionId: resolvedVersion.id,
        parseRevision: resolvedVersion.parseRevision
      }
    });
    const totalPages = Math.max(Math.ceil(totalCount / pageSize), 1);
    const selectedPage = effectiveTarget != null
      ? Math.floor(effectiveTarget.section.orderIndex / pageSize) + 1
      : Math.min(Math.max(opts.page ?? 1, 1), totalPages);
    const skip = (selectedPage - 1) * pageSize;

    const sections = await this.prisma.documentSection.findMany({
      where: {
        projectId,
        documentVersionId: resolvedVersion.id,
        parseRevision: resolvedVersion.parseRevision
      },
      orderBy: {
        orderIndex: "asc"
      },
      skip,
      take: pageSize
    });

    const dependencies: LineageRef[] = [];
    const sectionPayloads = await this.buildSectionPayloads(
      projectId,
      document,
      resolvedVersion,
      sections,
      member.projectRole,
      actorUserId,
      dependencies
    );

    const driveSource = await this.loadDriveSourceForDocument(projectId, document.id, resolvedVersion.id);

    const payload = {
      document: this.toDocumentIdentity(document),
      version: this.toVersionSummary(resolvedVersion, resolvedVersion.id === document.currentVersionId),
      source: driveSource,
      viewerState: effectiveTarget
        ? {
            documentId: document.id,
            documentVersionId: resolvedVersion.id,
            pageNumber: effectiveTarget.section.pageNumber,
            anchorId: effectiveTarget.section.anchorId
          }
        : null,
      selected: effectiveTarget
        ? {
            source: effectiveTarget.source,
            documentId: document.id,
            documentVersionId: resolvedVersion.id,
            sectionId: effectiveTarget.section.id,
            anchorId: effectiveTarget.section.anchorId,
            pageNumber: effectiveTarget.section.pageNumber,
            chunkId: effectiveTarget.chunkId ?? null
          }
        : null,
      highlight:
        highlight != null
          ? this.toHighlight(
              document.id,
              document.title,
              resolvedVersion.id,
              highlight.section,
              highlight.citationId,
              highlight.citationType,
              highlight.chunkId
            )
          : null,
      sections: sectionPayloads,
      meta: {
        page: selectedPage,
        pageSize,
        totalCount,
        totalPages,
        hasMore: skip + sections.length < totalCount
      }
    };

    await this.recordViewerAction(projectId, actorUserId, "open_document", {
      documentId: document.id,
      versionId: resolvedVersion.id,
      projectRole: member.projectRole,
      page: payload.meta.page,
      pageSize,
      targetSource: effectiveTarget?.source ?? null,
      selectedAnchorId: payload.selected?.anchorId ?? null,
      highlightedCitationId: payload.highlight?.citationId ?? null
    }, dependencies);
    // A still-authorized binding may have replaced private owner or link metadata.
    if (driveSource && !isDeepStrictEqual(driveSource,
      await this.loadDriveSourceForDocument(projectId, document.id, resolvedVersion.id))) throw unavailableEvidence();
    await this.recheckViewerDocument(projectId, actorUserId, member.projectRole, document, resolvedVersion, opts.versionId, highlight);
    this.observeViewerActionDuration(startedAt, "open_document", member.projectRole);

    return payload;
  }

  async getOriginalFile(projectId: string, documentId: string, actorUserId: string, signal?: AbortSignal) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const document = await this.ensureAccessibleDocument(projectId, documentId, member.projectRole);
    // Native originals were validated and stored before parsing. A failed
    // optional model call must not make the user's source bytes inaccessible.
    const requireParsed = this.env?.RUNTIME_PROFILE !== "desktop-local";
    const version = await this.resolveDocumentVersion(projectId, actorUserId, document, undefined, requireParsed);
    const source = originalSource(version);
    const verified = await verifiedDelivery(this.storage, source, () =>
      this.recheckViewerDocument(projectId, actorUserId, member.projectRole, document, version,
        undefined, null, requireParsed), signal);
    return {
      ...verified,
      versionId: version.id,
      checksumSha256: source.checksumSha256,
      grantBinding: createHash("sha256").update(JSON.stringify([projectId, actorUserId, member.id, member.projectRole, member.updatedAt])).digest("hex"),
      contentType: version.mimeType,
      fileName: `${document.title}${extensionForMimeType(version.mimeType)}`
    };
  }

  async getAnchor(
    projectId: string,
    documentId: string,
    anchorId: string,
    actorUserId: string,
    opts: AnchorOptions = {}
  ) {
    const startedAt = process.hrtime.bigint();
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const document = await this.ensureAccessibleDocument(projectId, documentId, member.projectRole);
    const version = await this.resolveDocumentVersion(projectId, actorUserId, document, opts.versionId, true);
    const section = await this.loadSectionByAnchor(projectId, version.id, version.parseRevision, anchorId);
    const dependencies: LineageRef[] = [];
    const [sectionPayload] = await this.buildSectionPayloads(projectId, document, version, [section], member.projectRole, actorUserId, dependencies);
    const highlight = await this.resolveHighlightForVersion(
      projectId,
      document.id,
      version.id,
      opts.highlightCitationId,
      member.projectRole,
      actorUserId
    );

    const payload = {
      document: this.toDocumentIdentity(document),
      version: this.toVersionSummary(version, version.id === document.currentVersionId),
      viewerState: {
        documentId: document.id,
        documentVersionId: version.id,
        pageNumber: section.pageNumber,
        anchorId: section.anchorId
      },
      selected: {
        source: "anchor" as const,
        documentId: document.id,
        documentVersionId: version.id,
        sectionId: section.id,
        anchorId: section.anchorId,
        pageNumber: section.pageNumber,
        chunkId: null
      },
      highlight:
        highlight != null
          ? this.toHighlight(
              document.id,
              document.title,
              version.id,
              highlight.section,
              highlight.citationId,
              highlight.citationType,
              highlight.chunkId
            )
          : null,
      section: sectionPayload
    };

    await this.recordViewerAction(projectId, actorUserId, "open_anchor", {
      documentId: document.id,
      versionId: version.id,
      projectRole: member.projectRole,
      anchorId: section.anchorId,
      highlightedCitationId: payload.highlight?.citationId ?? null
    }, dependencies);
    await this.recheckViewerDocument(projectId, actorUserId, member.projectRole, document, version, opts.versionId, highlight);
    this.observeViewerActionDuration(startedAt, "open_anchor", member.projectRole);

    return payload;
  }

  async searchDocument(
    projectId: string,
    documentId: string,
    actorUserId: string,
    opts: DocumentSearchOptions
  ) {
    const startedAt = process.hrtime.bigint();
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const document = await this.ensureAccessibleDocument(projectId, documentId, member.projectRole);
    const version = await this.resolveDocumentVersion(projectId, actorUserId, document, opts.versionId, true);
    const limit = Math.min(opts.limit ?? 20, 50);

    const sections = await this.prisma.documentSection.findMany({
      where: {
        projectId,
        documentVersionId: version.id,
        parseRevision: version.parseRevision,
        normalizedText: {
          contains: opts.q,
          mode: "insensitive"
        }
      },
      orderBy: {
        orderIndex: "asc"
      },
      take: 250
    });

    const items = sections
      .map((section) => ({
        sectionId: section.id,
        anchorId: section.anchorId,
        citationLabel: this.buildCitationLabel(document.title, section.headingPath, section.pageNumber, section.anchorId),
        pageNumber: section.pageNumber,
        headingPath: section.headingPath,
        orderIndex: section.orderIndex,
        snippet: buildExcerpt(section.normalizedText, opts.q),
        score: computeSearchScore(section.normalizedText, opts.q, section.headingPath),
        openTarget: this.buildDocumentSectionOpenTarget(document.id, version.id, section.anchorId, section.pageNumber)
      }))
      .sort((left, right) => right.score - left.score || left.orderIndex - right.orderIndex)
      .slice(0, limit);

    const payload = {
      items,
      meta: {
        query: opts.q,
        count: items.length,
        versionId: version.id,
        limited: sections.length > limit
      }
    };

    await this.recordViewerAction(projectId, actorUserId, "search_document", {
      documentId: document.id,
      versionId: version.id,
      projectRole: member.projectRole,
      limit,
      resultCount: items.length
    });
    await this.recheckViewerDocument(projectId, actorUserId, member.projectRole, document, version, opts.versionId, null);
    this.observeViewerActionDuration(startedAt, "search_document", member.projectRole);

    return payload;
  }

  async getAnchorProvenance(
    projectId: string,
    documentId: string,
    anchorId: string,
    actorUserId: string,
    opts: AnchorOptions = {}
  ) {
    const startedAt = process.hrtime.bigint();
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const document = await this.ensureAccessibleDocument(projectId, documentId, member.projectRole);
    const version = await this.resolveDocumentVersion(projectId, actorUserId, document, opts.versionId, true);
    const section = await this.loadSectionByAnchor(projectId, version.id, version.parseRevision, anchorId);
    const dependencies: LineageRef[] = [];
    const [selectedSection] = await this.buildSectionPayloads(projectId, document, version, [section], member.projectRole, actorUserId, dependencies);
    const supportingSectionsRaw = await this.prisma.documentSection.findMany({
      where: {
        projectId,
        documentVersionId: version.id,
        parseRevision: version.parseRevision,
        orderIndex: {
          gte: Math.max(section.orderIndex - 1, 0),
          lte: section.orderIndex + 1
        },
        id: {
          not: section.id
        }
      },
      orderBy: {
        orderIndex: "asc"
      }
    });
    const supportingSections = await this.buildSectionPayloads(
      projectId,
      document,
      version,
      supportingSectionsRaw,
      member.projectRole,
      actorUserId,
      dependencies
    );
    const chunks = await this.prisma.documentChunk.findMany({
      where: {
        projectId,
        documentVersionId: version.id,
        parseRevision: version.parseRevision,
        sectionId: section.id
      },
      orderBy: {
        chunkIndex: "asc"
      }
    });

    const currentGraph = await this.prisma.artifactVersion.findFirst({
        where: {
        projectId,
        artifactType: "brain_graph",
        status: "accepted"
      },
      orderBy: [{ acceptedAt: "desc" }, { createdAt: "desc" }]
    });

    const brainLinks = currentGraph
      ? await this.prisma.brainSectionLink.findMany({
          where: {
            projectId,
            artifactVersionId: currentGraph.id,
            documentSectionId: section.id
          },
          include: {
            brainNode: true
          }
        })
      : [];

    const visibleBrainLinks = await filterLinked(this.prisma, projectId, actorUserId,
      member.projectRole === "client" ? await this.filterClientSafeBrainLinks(projectId, brainLinks) : brainLinks,
      link => [{ kind: "brain_node", id: link.brainNodeId }]);
    const nodeIds = visibleBrainLinks.map((link) => link.brainNodeId);
    const rawEdges =
      nodeIds.length > 0 && currentGraph
        ? await this.prisma.brainEdge.findMany({
            where: {
              projectId,
              artifactVersionId: currentGraph.id,
              OR: [{ fromNodeId: { in: nodeIds } }, { toNodeId: { in: nodeIds } }]
            }
          })
        : [];

    const edges = await filterLinked(this.prisma, projectId, actorUserId, rawEdges,
      edge => [edge.fromNodeId, edge.toNodeId].map(id => ({ kind: "brain_node", id })));
    for (const id of [...nodeIds, ...edges.flatMap(edge => [edge.fromNodeId, edge.toNodeId])]) {
      dependencies.push({ kind: "brain_node", id });
    }
    const rawLinks = await this.prisma.specChangeLink.findMany({
      where: {
        projectId,
        linkType: "document_section",
        linkRefId: section.id,
        proposal: {
          status: "accepted"
        }
      },
      include: {
        proposal: {
          include: {
            decisionRecord: true
          }
        }
      }
    });

    const acceptedLinks = await this.visibleChanges(projectId, actorUserId, rawLinks, dependencies);
    const proposalIds = acceptedLinks.map((link) => link.specChangeProposalId);
    const relatedLinks = proposalIds.length
      ? await this.prisma.specChangeLink.findMany({
          where: {
            projectId,
            specChangeProposalId: {
              in: proposalIds
            },
            linkType: {
              in: ["message", "thread", "brain_node"]
            }
          }
        })
      : [];
    const relatedMessageRefs = member.projectRole === "client" ? [] : await this.loadRelatedMessageRefs(projectId, relatedLinks);

    const linkedDecisions =
      member.projectRole === "client"
        ? []
        : uniqueStrings(acceptedLinks.map((link) => link.proposal.decisionRecordId))
            .map((decisionId) => {
              const proposal = acceptedLinks.find((item) => item.proposal.decisionRecordId === decisionId)?.proposal;
              return proposal?.decisionRecord
                ? {
                    id: proposal.decisionRecord.id,
                    title: proposal.decisionRecord.title,
                    statement: proposal.decisionRecord.statement,
                    status: proposal.decisionRecord.status,
                    openTarget: this.buildDecisionOpenTarget(proposal.decisionRecord.id)
                  }
                : null;
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);

    const linkedChanges = acceptedLinks.map((link) => {
      const proposalLinks = relatedLinks.filter((candidate) => candidate.specChangeProposalId === link.specChangeProposalId);
      const linkedBrainNodeIds = proposalLinks
        .filter((candidate) => candidate.linkType === "brain_node")
        .map((candidate) => candidate.linkRefId);
      const linkedThreadIds = proposalLinks
        .filter((candidate) => candidate.linkType === "thread")
        .map((candidate) => candidate.linkRefId);
      const linkedMessageRefs = relatedMessageRefs.filter((candidate) =>
        candidate.type === "thread"
          ? linkedThreadIds.includes(candidate.id)
          : proposalLinks.some((proposalLink) => proposalLink.linkType === "message" && proposalLink.linkRefId === candidate.id)
      );

      return {
        proposalId: member.projectRole === "client" ? null : link.proposal.id,
        proposalType: link.proposal.proposalType,
        status: link.proposal.status,
        title: link.proposal.title,
        summary: link.proposal.summary,
        acceptedAt: link.proposal.acceptedAt?.toISOString() ?? null,
        acceptedBy: member.projectRole === "client" ? null : link.proposal.acceptedBy,
        linkedBrainNodeIds: member.projectRole === "client" ? [] : linkedBrainNodeIds,
        linkedThreadIds: member.projectRole === "client" ? [] : linkedThreadIds,
        linkedMessageRefs: member.projectRole === "client" ? [] : linkedMessageRefs,
        openTarget: member.projectRole === "client" ? null : this.buildChangeProposalOpenTarget(link.proposal.id)
      };
    });

    const linkedBrainNodes = visibleBrainLinks.map((link) => ({
      nodeId: link.brainNode.id,
      title: link.brainNode.title,
      nodeType: link.brainNode.nodeType,
      status: link.brainNode.status,
      relationship: link.relationship,
      openTarget: this.buildBrainNodeOpenTarget(link.brainNode.id, currentGraph?.id),
      graphRelationships: edges
        .filter((edge) => edge.fromNodeId === link.brainNodeId || edge.toNodeId === link.brainNodeId)
        .map((edge) => ({
          edgeType: edge.edgeType,
          fromNodeId: edge.fromNodeId,
          toNodeId: edge.toNodeId
        }))
    }));

    const payload = {
      document: this.toDocumentIdentity(document),
      version: this.toVersionSummary(version, version.id === document.currentVersionId),
      selectedSection,
      supportingSections,
      supportingEvidence: chunks.map((chunk) => ({
        chunkId: chunk.id,
        chunkIndex: chunk.chunkIndex,
        pageNumber: chunk.pageNumber,
        tokenCount: chunk.tokenCount,
        excerpt: chunk.content.slice(0, 220)
      })),
      linkedBrainNodes,
      linkedChanges,
      linkedDecisions,
      linkedMessageRefs: member.projectRole === "client" ? [] : relatedMessageRefs,
      currentTruth: {
        differsFromSource: selectedSection.hasCurrentTruthOverlay,
        summaries: selectedSection.currentTruthSummary ?? []
      },
      openTargets: {
        selectedSection: this.buildDocumentSectionOpenTarget(document.id, version.id, section.anchorId, section.pageNumber),
        supportingSections: supportingSections.map((candidate) =>
          this.buildDocumentSectionOpenTarget(document.id, version.id, candidate.anchorId, candidate.pageNumber)
        )
      }
    };

    await this.recordViewerAction(projectId, actorUserId, "open_provenance", {
      documentId: document.id,
      versionId: version.id,
      projectRole: member.projectRole,
      anchorId: section.anchorId,
      supportingSectionCount: supportingSections.length,
      linkedChangeCount: linkedChanges.length,
      linkedMessageCount: payload.linkedMessageRefs.length
    }, dependencies);
    await this.recheckViewerDocument(projectId, actorUserId, member.projectRole, document, version, opts.versionId, null);
    this.observeViewerActionDuration(startedAt, "open_provenance", member.projectRole);

    return payload;
  }

  async getMessageEvidence(projectId: string, messageId: string, actorUserId: string) {
    const startedAt = process.hrtime.bigint();
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    if (member.projectRole === "client") {
      throw new AppError(403, "Client access is not allowed for message evidence", "client_message_access_forbidden");
    }

    const message = await this.prisma.communicationMessage.findFirstOrThrow({
      where: {
        id: messageId,
        projectId
      },
      include: {
        thread: true
      }
    });

    const messagePins = await sealLineage(this.prisma, projectId, actorUserId, [
      { kind: "message", id: message.id, hash: message.bodyHash }, { kind: "thread", id: message.threadId }
    ]);
    const rawProposals = await this.prisma.specChangeLink.findMany({
      where: {
        projectId,
        OR: [
          { linkType: "message", linkRefId: message.id },
          ...(message.threadId ? [{ linkType: "thread" as const, linkRefId: message.threadId }] : [])
        ]
      },
      include: {
        proposal: {
          include: {
            decisionRecord: true
          }
        }
      }
    });

    const dependencies: LineageRef[] = [];
    const proposalLinks = await this.visibleChanges(projectId, actorUserId, rawProposals, dependencies);
    const proposalIds = uniqueStrings(proposalLinks.map((link) => link.specChangeProposalId));
    const sectionLinks = proposalIds.length
      ? await this.prisma.specChangeLink.findMany({
          where: {
            projectId,
            specChangeProposalId: {
              in: proposalIds
            },
            linkType: "document_section"
          }
        })
      : [];
    const sections = sectionLinks.length
      ? await this.prisma.documentSection.findMany({
          where: {
            projectId,
            id: {
              in: sectionLinks.map((link) => link.linkRefId)
            }
          },
          include: {
            documentVersion: {
              include: {
                document: true
              }
            }
          },
          orderBy: {
            orderIndex: "asc"
          }
        })
      : [];
    const linkedSections = await filterLinked(this.prisma, projectId, actorUserId, sections,
      row => [{ kind: "document_section", id: row.id }]);
    for (const row of linkedSections) dependencies.push({ kind: "document_section", id: row.id,
      hash: row.documentVersionId, revision: row.parseRevision });
    const sectionsById = new Map(linkedSections.map((section) => [section.id, section]));

    const linkedDocuments = sectionLinks
      .map((link) => {
        const section = sectionsById.get(link.linkRefId);
        if (!section) {
          return null;
        }

        return {
          sectionId: section.id,
          anchorId: section.anchorId,
          pageNumber: section.pageNumber,
          headingPath: section.headingPath,
          documentId: section.documentVersion.documentId,
          documentTitle: section.documentVersion.document.title,
          openTarget: this.buildDocumentSectionOpenTarget(
            section.documentVersion.documentId,
            section.documentVersionId,
            section.anchorId,
            section.pageNumber
          )
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .filter(
        (item, index, collection) =>
          collection.findIndex((candidate) => candidate.sectionId === item.sectionId) === index
      );

    const uniqueProposalLinks = proposalLinks.filter(
      (link, index, collection) =>
        collection.findIndex((candidate) => candidate.specChangeProposalId === link.specChangeProposalId) === index
    );

    const linkedDecisions = uniqueStrings(uniqueProposalLinks.map((link) => link.proposal.decisionRecordId))
      .map((decisionId) => {
        const proposal = uniqueProposalLinks.find((link) => link.proposal.decisionRecordId === decisionId)?.proposal;
        return proposal?.decisionRecord
          ? {
              id: proposal.decisionRecord.id,
              title: proposal.decisionRecord.title,
              statement: proposal.decisionRecord.statement,
              status: proposal.decisionRecord.status,
              openTarget: this.buildDecisionOpenTarget(proposal.decisionRecord.id)
            }
          : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const payload = {
      message: {
        id: message.id,
        threadId: message.threadId,
        senderLabel: message.senderLabel,
        sentAt: message.sentAt.toISOString(),
        bodyText: message.bodyText,
        messageType: message.messageType,
        replyToMessageId: message.replyToMessageId
      },
      thread: {
        id: message.thread.id,
        subject: message.thread.subject,
        participants: message.thread.participantsJson,
        startedAt: message.thread.startedAt?.toISOString() ?? null,
        lastMessageAt: message.thread.lastMessageAt?.toISOString() ?? null
      },
      linkedDocuments,
      linkedChanges: uniqueProposalLinks.map((link) => ({
        proposalId: link.proposal.id,
        title: link.proposal.title,
        summary: link.proposal.summary,
        proposalType: link.proposal.proposalType,
        status: link.proposal.status,
        openTarget: this.buildChangeProposalOpenTarget(link.proposal.id)
      })),
      linkedDecisions,
      openTargets: {
        thread: this.buildThreadOpenTarget(message.threadId),
        documents: linkedDocuments.map((documentLink) => documentLink.openTarget)
      }
    };

    await this.recordViewerAction(projectId, actorUserId, "open_message_evidence", {
      messageId: message.id,
      threadId: message.threadId,
      projectRole: member.projectRole,
      linkedDocumentCount: linkedDocuments.length,
      linkedChangeCount: uniqueProposalLinks.length
    }, dependencies);
    if (!(await authorizeLineage(this.prisma, projectId, actorUserId, [messagePins.refs]))[0]) throw unavailableEvidence();
    await this.recheckViewerActor(projectId, actorUserId, member.projectRole);
    this.observeViewerActionDuration(startedAt, "open_message_evidence", member.projectRole);

    return payload;
  }

  async reprocess(projectId: string, documentId: string, actorUserId: string) {
    await this.projectService.ensureProjectMemberCanUploadContext(projectId, actorUserId);
    const document = await this.prisma.document.findFirstOrThrow({
      where: {
        id: documentId,
        projectId, archivedAt: null
      },
      include: {
        project: true
      }
    });

    if (!document.currentVersionId) {
      throw new AppError(400, "Document has no current version", "missing_current_version");
    }

    const version = await this.prisma.documentVersion.findUniqueOrThrow({
      where: {
        id: document.currentVersionId, documentId, projectId
      }
    });

    await assertReadableVersion(this.prisma, projectId, actorUserId, version);
    const nextParseRevision = version.parseRevision + 1;
    const revision = { documentId, documentVersionId: version.id, parseRevision: nextParseRevision, status: "pending" };
    await this.prisma.$transaction(async tx => {
      await tx.documentVersion.update({
        where: { id: version.id, projectId, documentId, parseRevision: version.parseRevision,
          document: { archivedAt: null, currentVersionId: version.id } },
        data: {
          status: "pending", parseRevision: nextParseRevision, parseConfidence: null,
          parseWarningJson: Prisma.DbNull, processedAt: null
        }
      });
      await assertReadableVersion(tx, projectId, actorUserId, version);
      await this.stageDocumentJob(tx, revision);
      await this.auditService.recordWithClient(tx, {
        orgId: document.project.orgId,
        projectId,
        actorUserId,
        eventType: "document_reprocessed",
        entityType: "document_version",
        entityId: version.id,
        payload: { parseRevision: nextParseRevision }
      });
      await lockUploadAuthority(tx, this.env, projectId, document.project.orgId, actorUserId);
    });
    await this.dispatchDocumentJob(revision);

    await this.enqueueDashboardRefresh(projectId, "document_reprocessed");

    return {
      ok: true,
      documentVersionId: version.id,
      parseRevision: nextParseRevision
    };
  }

  async processDocumentVersion(documentVersionId: string, parseRevision?: number, delivery?: DocumentDelivery) {
    const version = await this.prisma.documentVersion.findUniqueOrThrow({
      where: { id: documentVersionId },
      include: {
        document: true
      }
    });

    const targetParseRevision = parseRevision ?? version.parseRevision;
    const parseKey = jobKeys.parseDocument(documentVersionId, targetParseRevision);

    if (version.parseRevision !== targetParseRevision) {
      if (this.jobs.enqueueSourceRefresh) throw unavailableEvidence();
      await this.finishJob(JobNames.parseDocument, parseKey);
      return { skipped: true, reason: "stale_parse_revision" as const };
    }

    if (version.document.archivedAt || version.document.projectId !== version.projectId ||
        version.document.currentVersionId !== documentVersionId) throw unavailableEvidence();
    await assertReadableVersion(this.prisma, version.projectId, null, version);
    const payload = { documentVersionId, parseRevision: targetParseRevision };
    const claim = this.jobs.enqueueSourceRefresh ? await this.claimDocumentJob(JobNames.parseDocument, parseKey, payload, delivery) : null;
    if (claim?.status === "completed") {
      await this.deliverDocumentChild(payload, claim, documentStages[1]);
      return { skipped: false };
    }
    if (!claim) {
      await this.startJob(JobNames.parseDocument, parseKey, payload);
      await this.prisma.documentVersion.update({
        where: { id: documentVersionId, parseRevision: targetParseRevision,
          document: { currentVersionId: documentVersionId, archivedAt: null } },
        data: { status: "processing" }
      });
    }

    const checkDispatch = () => this.checkJobRevision(documentVersionId, targetParseRevision, claim, version);
    try {
      await checkDispatch();
      // A valid storage key and current metadata do not authenticate the
      // bytes returned by storage. Check the entire file before a parser
      // (including audio transcription) can consume or disclose any of it.
      const buffer = await readVerifiedOriginal(this.storage, originalSource(version), checkDispatch);
      const parsed = await withAiDispatch(checkDispatch, () =>
        this.parseVersionContent(version.mimeType, buffer, version.document.title));
      await checkDispatch();
      const sections = ensureNonEmptySections(parsed.sections);

      if (sections.length === 0) {
        throw new AppError(422, "Parser returned no usable sections", "empty_parse_result");
      }

      await this.publishDocumentStage(version, payload, claim, documentStages[0], documentStages[1], async db => {
        await db.documentChunk.deleteMany({
          where: {
            documentVersionId,
            parseRevision: targetParseRevision
          }
        });
        await db.documentSection.deleteMany({
          where: {
            documentVersionId,
            parseRevision: targetParseRevision
          }
        });

        for (const [index, section] of sections.entries()) {
          await db.documentSection.create({
            data: {
              documentVersionId,
              projectId: version.projectId,
              parseRevision: targetParseRevision,
              sectionKey: `${targetParseRevision}-${index + 1}`,
              headingPath: section.headingPath,
              pageNumber: section.pageNumber,
              pageStart: section.pageNumber,
              pageEnd: section.pageNumber,
              anchorId: toAnchorId(section.title, index),
              anchorText: section.title,
              normalizedText: section.text,
              orderIndex: index,
              metadataJson: { title: section.title, ...(section.metadataJson ?? {}) }
            }
          });
        }

        await db.documentVersion.updateMany({
          where: {
            id: documentVersionId,
            parseRevision: targetParseRevision
          },
          data: {
            status: "processing",
            parseConfidence: parsed.warning ? null : "0.900",
            parseWarningJson: parsed.warning ?? Prisma.DbNull,
            processedAt: new Date()
          }
        });
      });
      await this.enqueueDashboardRefresh(version.projectId, "document_parsed");
      return { skipped: false };
    } catch (error) {
      // The local worker rolls back its transaction and reconciles the exact
      // failed job separately. A stale snapshot must not rewrite the revision.
      if (isWorkerFacade(this.prisma) || (error instanceof AppError && error.code === "document_dispatch_failed")) throw error;
      if (claim) {
        await this.failDocumentAttempt(version, claim, payload, error, delivery);
        throw error;
      }
      await this.prisma.documentVersion.updateMany({
        where: {
          id: documentVersionId,
          parseRevision: targetParseRevision
        },
        data: {
          status: "failed",
          parseWarningJson: { code: workerErrorCode(error) }
        }
      });
      await this.failJob(JobNames.parseDocument, parseKey, error);
      await this.enqueueDashboardRefresh(version.projectId, "document_parse_failed");
      throw error;
    }
  }

  async chunkDocumentVersion(documentVersionId: string, parseRevision?: number, delivery?: DocumentDelivery) {
    const version = await this.prisma.documentVersion.findUniqueOrThrow({
      where: { id: documentVersionId },
      include: {
        document: true
      }
    });

    const targetParseRevision = parseRevision ?? version.parseRevision;
    const chunkKey = jobKeys.chunkDocument(documentVersionId, targetParseRevision);

    if (version.parseRevision !== targetParseRevision) {
      if (this.jobs.enqueueSourceRefresh) throw unavailableEvidence();
      await this.finishJob(JobNames.chunkDocument, chunkKey);
      return { skipped: true, reason: "stale_parse_revision" as const };
    }

    if (version.document.archivedAt || version.document.projectId !== version.projectId ||
        version.document.currentVersionId !== documentVersionId) throw unavailableEvidence();
    await assertReadableVersion(this.prisma, version.projectId, null, version);
    const payload = { documentVersionId, parseRevision: targetParseRevision };
    const claim = this.jobs.enqueueSourceRefresh ? await this.claimDocumentJob(JobNames.chunkDocument, chunkKey, payload, delivery) : null;
    if (claim?.status === "completed") {
      await this.deliverDocumentChild(payload, claim, documentStages[2]);
      return { skipped: false };
    }
    if (!claim) {
      await this.startJob(JobNames.chunkDocument, chunkKey, payload);
    }

    try {
      await this.publishDocumentStage(version, payload, claim, documentStages[1], documentStages[2], async db => {
        const sections = await db.documentSection.findMany({
          where: {
            documentVersionId,
            parseRevision: targetParseRevision
          },
          orderBy: {
            orderIndex: "asc"
          }
        });

        if (sections.length === 0) {
          throw new AppError(422, "No parsed sections available to chunk", "missing_sections_for_chunking");
        }

        await db.documentChunk.deleteMany({
          where: {
            documentVersionId,
            parseRevision: targetParseRevision
          }
        });

        let globalChunkIndex = 0;
        // Keep the section coordinates and monotonically increasing document
        // index, but submit bounded sets of chunks to PostgreSQL. Row triggers
        // still maintain the search vector and queue the sparse index.
        let pending: Prisma.DocumentChunkCreateManyInput[] = [];
        const flushChunks = async () => {
          if (!pending.length) return;
          if (!claim) await this.checkJobRevision(documentVersionId, targetParseRevision);
          const inserted = await db.documentChunk.createMany({ data: pending });
          if (inserted.count !== pending.length) throw new Error("Incomplete document chunk batch");
          pending = [];
        };
        for (const section of sections) {
          const chunks = chunkText({
            content: section.normalizedText,
            documentTitle: version.document.title,
            kind: version.document.kind,
            headingPath: section.headingPath,
            pageNumber: section.pageNumber
          });

          for (const chunk of chunks) {
            pending.push({
              documentVersionId,
              sectionId: section.id,
              projectId: version.projectId,
              parseRevision: targetParseRevision,
              chunkIndex: globalChunkIndex,
              content: chunk.content,
              contextualContent: chunk.contextualContent,
              lexicalContent: chunk.contextualContent,
              tokenCount: chunk.tokenCount,
              pageNumber: section.pageNumber,
              metadataJson: {
                headingPath: section.headingPath,
                anchorId: section.anchorId,
                sectionChunkIndex: chunk.chunkIndex,
                charStart: chunk.charStart,
                charEnd: chunk.charEnd
              }
            });
            globalChunkIndex += 1;
            if (pending.length === 32) await flushChunks();
          }
        }
        await flushChunks();

        if (!claim) await this.checkJobRevision(documentVersionId, targetParseRevision);
        await drainSparseChunkIndex(db, {
          projectId: version.projectId, documentVersionId, parseRevision: targetParseRevision
        });
        // A retained chunk job may have been explicitly retried after its
        // final failed attempt. Restore processing in this same publication
        // transaction. Preserve the parser's own confidence and warnings.
        if (claim && version.status === "failed") {
          const resumed = await db.documentVersion.updateMany({
            where: { id: documentVersionId, projectId: version.projectId,
              parseRevision: targetParseRevision, status: "failed" },
            data: { status: "processing" }
          });
          if (resumed.count !== 1) throw unavailableEvidence();
        }
      });
      return { skipped: false };
    } catch (error) {
      if (isWorkerFacade(this.prisma) || (error instanceof AppError && error.code === "document_dispatch_failed")) throw error;
      if (claim) {
        await this.failDocumentAttempt(version, claim, payload, error, delivery);
        throw error;
      }
      await this.failJob(JobNames.chunkDocument, chunkKey, error);
      throw error;
    }
  }

  async embedDocumentChunks(documentVersionId: string, parseRevision?: number, delivery?: DocumentDelivery) {
    const version = await this.prisma.documentVersion.findUniqueOrThrow({
      where: { id: documentVersionId }, include: { document: true }
    });

    const targetParseRevision = parseRevision ?? version.parseRevision;
    const embedKey = jobKeys.embedDocumentChunks(documentVersionId, targetParseRevision);

    // Shared queues dispatch outside PostgreSQL. Desktop effects and its
    // durable queue already commit in the same worker transaction.
    const shared = Boolean(this.jobs.enqueueSourceRefresh);
    if (version.parseRevision !== targetParseRevision) {
      if (shared) throw unavailableEvidence();
      await this.finishJob(JobNames.embedDocumentChunks, embedKey);
      return { skipped: true, reason: "stale_parse_revision" as const };
    }

    if (version.document.archivedAt || version.document.projectId !== version.projectId ||
        version.document.currentVersionId !== documentVersionId) throw unavailableEvidence();
    await assertReadableVersion(this.prisma, version.projectId, null, version);
    const payload = { documentVersionId, parseRevision: targetParseRevision };
    const claim = shared ? await this.claimDocumentJob(JobNames.embedDocumentChunks, embedKey, payload, delivery) : null;
    if (claim?.status === "completed") {
      if (!["ready", "partial"].includes(version.status)) throw unavailableEvidence();
      await this.deliverEmbeddingRefresh(version.projectId, payload, claim);
      return { skipped: false };
    }
    if (!claim) await this.startJob(JobNames.embedDocumentChunks, embedKey, payload);
    let committed = false;
    try {
      const chunks = await this.prisma.documentChunk.findMany({
        where: {
          documentVersionId,
          parseRevision: targetParseRevision
        },
        orderBy: {
          chunkIndex: "asc"
        }
      });

      if (chunks.length === 0) {
        throw new AppError(422, "No chunks available to embed", "missing_chunks_for_embedding");
      }

      let lexicalOnly = Boolean(this.embeddings.unavailable);
      for (const chunk of chunks) {
        if (lexicalOnly) break;
        const checkDispatch = () => this.checkJobRevision(documentVersionId, targetParseRevision, claim, version, chunk);
        await checkDispatch();
        let embedding: number[];
        try {
          embedding = await withAiDispatch(checkDispatch, () =>
            this.embeddings.embedText(chunk.contextualContent ?? chunk.content));
        } catch (error) {
          // Commit already parsed lexical evidence rather than rolling it back
          // with the desktop worker's effect transaction. Never invent vectors.
          if (this.env?.RUNTIME_PROFILE !== 'desktop-local' || !(error instanceof AppError) ||
              !['ai_request_budget_exceeded','embedding_not_configured','ai_provider_failed','ai_revoked','ai_busy'].includes(error.code)) throw error;
          lexicalOnly = true;
          break;
        }
        const vectorLiteral = `[${embedding.join(",")}]`;
        if (claim) {
          await this.prisma.$transaction(async tx => {
            await this.lockDocumentAttempt(tx, claim, payload, version);
            const written = await tx.$executeRaw`
              UPDATE document_chunks SET embedding = CAST(${vectorLiteral} AS extensions.vector)
              WHERE id = ${chunk.id}::uuid AND document_version_id = ${documentVersionId}::uuid
                AND project_id = ${version.projectId}::uuid AND parse_revision = ${targetParseRevision}
                AND chunk_index = ${chunk.chunkIndex} AND content = ${chunk.content}
                AND contextual_content IS NOT DISTINCT FROM ${chunk.contextualContent}`;
            if (written !== 1) throw unavailableEvidence();
          });
          continue;
        }
        await checkDispatch();
        await this.prisma.$executeRawUnsafe(
          "UPDATE document_chunks SET embedding = CAST($1 AS extensions.vector) WHERE id = CAST($2 AS uuid)",
          vectorLiteral,
          chunk.id
        );
      }

      await this.checkJobRevision(documentVersionId, targetParseRevision);
      if (claim) {
        const receipt = await this.prisma.$transaction(async tx => {
          // Serialize the short publication with other source changes, without
          // keeping any lock open across embedding or Redis calls.
          const [active] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM projects WHERE id = ${version.projectId}::uuid AND status = 'active' FOR NO KEY UPDATE`;
          if (!active) throw unavailableEvidence();
          await this.lockDocumentAttempt(tx, claim, payload, version);
          const currentChunks = await tx.$queryRaw<EmbeddingInput[]>`
            SELECT id, chunk_index AS "chunkIndex", content, contextual_content AS "contextualContent"
            FROM document_chunks WHERE project_id = ${version.projectId}::uuid
              AND document_version_id = ${documentVersionId}::uuid AND parse_revision = ${targetParseRevision}
            ORDER BY chunk_index FOR SHARE`;
          if (!isDeepStrictEqual(currentChunks, chunks.map(({ id, chunkIndex, content, contextualContent }) =>
            ({ id, chunkIndex, content, contextualContent })))) throw unavailableEvidence();
          await this.markEmbedded(tx, version, lexicalOnly, true);
          const current = await tx.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId } });
          await assertReadableVersion(tx, version.projectId, null, current);
          const hostedBeta = this.isMvpBetaMode() && this.env?.RUNTIME_PROFILE !== "desktop-local";
          const signature = hostedBeta ? null : await sourceRefreshSignature(tx, version.projectId);
          const source = signature && await stageBrainRefresh(tx, sourceRefreshRequest(version.projectId, signature));
          // This temporary pointer distinguishes an interrupted handoff from
          // a duplicate delivery of work which has already been acknowledged.
          const payloadJson = source ? { ...payload, handoff: { signature, receiptId: source.id } } : payload;
          const completed = await tx.jobRun.updateMany({
            where: this.documentClaimWhere(claim, payload),
            data: { status: "completed", payloadJson, finishedAt: new Date(), lastError: null }
          });
          if (completed.count !== 1) throw unavailableEvidence();
          return { ...claim, status: "completed" as const, payloadJson };
        });
        committed = true;
        await this.deliverEmbeddingRefresh(version.projectId, payload, receipt);
        return { skipped: false };
      }
      await this.markEmbedded(this.prisma, version, lexicalOnly, false);
      await this.finishJob(JobNames.embedDocumentChunks, embedKey);
      // Desktop owns a durable offline projection worker. The hosted beta
      // shortcut must not leave newly uploaded local sources out of its Brain.
      if (this.isMvpBetaMode() && this.env?.RUNTIME_PROFILE !== "desktop-local") {
        await this.enqueueDashboardRefresh(version.projectId, "document_ready");
        return { skipped: false };
      }

      const sourceSignature = await sourceRefreshSignature(this.prisma, version.projectId);
      await this.checkJobRevision(documentVersionId, targetParseRevision);
      await issueSourceRefresh(this.prisma, this.jobs, version.projectId, sourceSignature);
      await this.enqueueDashboardRefresh(version.projectId, "document_ready");
      return { skipped: false };
    } catch (error) {
      // The local worker rolls back its transaction and reconciles the exact
      // failed job separately. A stale snapshot must not rewrite the revision.
      if (committed || isWorkerFacade(this.prisma)) throw error;
      if (claim) {
        await this.failDocumentAttempt(version, claim, payload, error, delivery);
        throw error;
      }
      await this.prisma.documentVersion.updateMany({
        where: {
          id: documentVersionId,
          parseRevision: targetParseRevision
        },
        data: { status: error instanceof AppError && error.code === "source_access_changed" ? "failed" : "partial" }
      });
      await this.failJob(JobNames.embedDocumentChunks, embedKey, error);
      await this.enqueueDashboardRefresh(version.projectId, "document_partial");
      throw error;
    }
  }

  private async markEmbedded(db: Prisma.TransactionClient, version: DocumentVersion, lexicalOnly: boolean, shared: boolean) {
    const { id: documentVersionId, parseRevision: targetParseRevision } = version;
    const published = await db.documentVersion.updateMany({
      where: {
        id: documentVersionId,
        parseRevision: targetParseRevision,
        ...(shared ? { document: { projectId: version.projectId, currentVersionId: documentVersionId, archivedAt: null } } : {})
      },
      data: { status: lexicalOnly ? "partial" : "ready" }
    });

    if (shared && published.count !== 1) throw unavailableEvidence();

    // Invalidate stale Socrates suggestions immediately. The brain pipeline
    // that follows may fail partway through; waiting until it completes
    // (createAcceptedArtifact) would leave clients on stale answers.
    await db.socratesSuggestion.deleteMany({
      where: { session: { projectId: version.projectId } }
    });
    if ((version.sourceLabel === "google_drive" || this.env?.RUNTIME_PROFILE === 'desktop-local') && db.projectDriveFile) {
      await db.projectDriveFile.updateMany({
        where: { documentVersionId, projectId: version.projectId,
          ...(this.env?.RUNTIME_PROFILE === 'desktop-local' ? { metadataJson: { path: ['desktop'], equals: true } } : {}),
          documentVersion: { parseRevision: targetParseRevision } },
        data: lexicalOnly
          ? { indexStatus: 'failed', lastIndexedAt: null, lastError: 'Semantic indexing is unavailable; parsed text remains readable.' }
          : { indexStatus: 'indexed', lastIndexedAt: new Date(), lastError: null }
      });
    }

    if (version.sourceLabel === "notion") {
      await db.projectNotionResource.updateMany({
        where: { documentVersionId, projectId: version.projectId, documentVersion: { parseRevision: targetParseRevision },
          indexStatus: { in: ["pending", "parsing", "partial", "ready", "indexed"] } },
        data: { indexStatus: lexicalOnly ? "partial" : "ready", lastIndexedAt: new Date(), lastError: null }
      });
    }
  }

  private async publishDocumentStage(version: ProcessingVersion, payload: JobPayload, claim: JobRun | null,
    [name, makeKey]: DocumentStage, child: DocumentStage, write: (db: PrismaClient) => Promise<void>) {
    const { documentVersionId, parseRevision } = payload;
    if (!claim) {
      // The desktop worker owns the surrounding effect transaction.
      await write(this.prisma);
      await this.checkJobRevision(documentVersionId, parseRevision);
      await this.finishJob(name, makeKey(documentVersionId, parseRevision));
      await this.stageDocumentJob(this.prisma, payload, child);
      await this.dispatchDocumentJob(payload, child);
      return;
    }

    const receipt = await this.prisma.$transaction(async tx => {
      await this.lockDocumentAttempt(tx, claim, payload, version);
      const next = await this.stageDocumentJob(tx, payload, child);
      if (next.jobType !== child[0] || next.status !== "pending" || next.attemptCount !== 0 ||
          !isDeepStrictEqual(next.payloadJson, payload)) throw unavailableEvidence();
      await write(transactionClient(tx));
      await assertReadableVersion(tx, version.projectId, null, version);
      // Publish IDs, the first delivery of the child and the completed
      // attempt together. Keep the pointer until the transport acknowledges.
      const payloadJson = { ...payload, handoff: { receiptId: next.id } };
      const completed = await tx.jobRun.updateMany({
        where: this.documentClaimWhere(claim, payload),
        data: { status: "completed", payloadJson, finishedAt: new Date(), lastError: null }
      });
      if (completed.count !== 1) throw unavailableEvidence();
      return { ...claim, status: "completed" as const, payloadJson };
    }, { maxWait: 10_000, timeout: 120_000 });
    await this.deliverDocumentChild(payload, receipt, child);
  }

  private childReceiptId(receipt: JobRun, payload: JobPayload) {
    if (isDeepStrictEqual(receipt.payloadJson, payload)) return;
    const id = (receipt.payloadJson as { handoff?: { receiptId?: unknown } } | null)?.handoff?.receiptId;
    if (typeof id !== "string" || !id ||
        !isDeepStrictEqual(receipt.payloadJson, { ...payload, handoff: { receiptId: id } })) throw unavailableEvidence();
    return id;
  }

  private async deliverDocumentChild(payload: JobPayload, receipt: JobRun, [name, makeKey]: DocumentStage) {
    const id = this.childReceiptId(receipt, payload);
    if (!id) return;
    const key = makeKey(payload.documentVersionId, payload.parseRevision);
    const next = await this.prisma.jobRun.findUnique({ where: { idempotencyKey: key } });
    if (!next || next.id !== id || next.idempotencyKey !== key || next.jobType !== name ||
        next.status === "dead" || next.status === "failed") {
      throw unavailableEvidence();
    }
    if (next.status === "completed") {
      if (name === JobNames.embedDocumentChunks) this.embeddingHandoff(next, payload);
      else this.childReceiptId(next, payload);
    } else if (!isDeepStrictEqual(next.payloadJson, payload)) throw unavailableEvidence();
    if (next.status === "pending") {
      if (next.attemptCount !== 0) throw unavailableEvidence();
      await this.checkJobRevision(payload.documentVersionId, payload.parseRevision);
      try {
        await this.sendDocumentJob(name, payload, key, id);
      } catch {
        // The published parent and pending child are still recoverable,
        // including an ambiguous acknowledgement followed by redelivery.
        throw new AppError(503, "Could not dispatch document processing.", "document_dispatch_failed");
      }
    }
    await this.prisma.jobRun.updateMany({
      where: { id: receipt.id, jobType: receipt.jobType, idempotencyKey: receipt.idempotencyKey, status: "completed",
        attemptCount: receipt.attemptCount, payloadJson: { equals: receipt.payloadJson as Prisma.InputJsonValue } },
      data: { payloadJson: payload }
    });
  }

  private async failDocumentAttempt(version: ProcessingVersion, claim: JobRun, payload: JobPayload,
    error: unknown, delivery?: DocumentDelivery) {
    const retry = delivery?.anotherAttempt;
    const code = workerErrorCode(error);
    const failed = await this.prisma.$transaction(async tx => {
      // Keep the same lock order and identity checks as the success path.
      // A changed or withdrawn input can retire this attempt in the ledger,
      // but it cannot rewrite the document now occupying the same revision.
      let current = true;
      try {
        await this.lockDocumentAttempt(tx, claim, payload, version);
      } catch (cause) {
        if (!(cause instanceof AppError) || cause.code !== "source_access_changed") throw cause;
        current = false;
      }
      const owned = await tx.jobRun.updateMany({
        where: this.documentClaimWhere(claim, payload),
        data: { status: retry ? "pending" : "failed", finishedAt: retry ? null : new Date(), lastError: code }
      });
      if (!current || owned.count !== 1 || retry) return false;
      const embedding = claim.jobType === JobNames.embedDocumentChunks;
      const changed = await tx.documentVersion.updateMany({
        where: { id: version.id, projectId: version.projectId, parseRevision: payload.parseRevision,
          status: { in: ["pending", "processing", "failed"] },
          document: { currentVersionId: version.id, archivedAt: null } },
        data: {
          status: embedding && code !== "source_access_changed" ? "partial" : "failed",
          ...(claim.jobType === JobNames.parseDocument ? { parseWarningJson: { code } } : {})
        }
      });
      return changed.count === 1;
    });
    if (failed) await this.enqueueDashboardRefresh(version.projectId,
      claim.jobType === JobNames.parseDocument ? "document_parse_failed" :
        claim.jobType === JobNames.chunkDocument ? "document_chunk_failed" : "document_partial");
  }

  private checkDocumentInput(expected: ProcessingVersion, current: ProcessingVersion) {
    if (current.projectId !== expected.projectId || current.documentId !== expected.documentId ||
        current.fileKey !== expected.fileKey || current.checksumSha256 !== expected.checksumSha256 ||
        current.fileSize !== expected.fileSize || current.mimeType !== expected.mimeType ||
        current.document.title !== expected.document.title ||
        current.document.kind !== expected.document.kind || current.sourceLabel !== expected.sourceLabel ||
        !isDeepStrictEqual(current.lineageJson, expected.lineageJson)) throw unavailableEvidence();
  }

  private async lockDocumentAttempt(tx: Prisma.TransactionClient, claim: JobRun, payload: JobPayload, version: ProcessingVersion) {
    // Acquire both locks again after external work. A replacement may have
    // claimed this attempt or changed the file while the provider was busy.
    const [input] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT v.id FROM document_versions v JOIN documents d ON d.id = v.document_id AND d.project_id = v.project_id
        JOIN projects p ON p.id = v.project_id
      WHERE v.id = ${payload.documentVersionId}::uuid AND v.parse_revision = ${payload.parseRevision}
        AND d.current_version_id = v.id AND d.archived_at IS NULL AND p.status = 'active'
      FOR SHARE OF p, d FOR NO KEY UPDATE OF v`;
    if (!input) throw unavailableEvidence();
    const [owner] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM job_runs WHERE id = ${claim.id}::uuid AND idempotency_key = ${claim.idempotencyKey}
        AND job_type = ${claim.jobType} AND payload_json = ${JSON.stringify(payload)}::jsonb
        AND status = 'running' AND attempt_count = ${claim.attemptCount} FOR NO KEY UPDATE`;
    if (!owner) throw unavailableEvidence();
    const current = await tx.documentVersion.findUniqueOrThrow({ where: { id: version.id }, include: { document: true } });
    this.checkDocumentInput(version, current);
    await assertReadableVersion(tx, current.projectId, null, current);
  }

  private documentClaimWhere(claim: JobRun, payload: JobPayload) {
    return { id: claim.id, idempotencyKey: claim.idempotencyKey, jobType: claim.jobType,
      status: "running" as const, attemptCount: claim.attemptCount, payloadJson: { equals: payload } };
  }

  private async claimDocumentJob(jobType: DocumentStage[0], idempotencyKey: string, payload: JobPayload,
    delivery?: DocumentDelivery) {
    // A shared broker delivery cannot mint a replacement for a missing
    // receipt. Direct in-process producers still stage their own initial row.
    const row = delivery || this.jobs.enqueueDocumentStage
      ? await this.prisma.jobRun.findUnique({ where: { idempotencyKey } })
      : await this.prisma.jobRun.upsert({
        where: { idempotencyKey }, update: { idempotencyKey },
        create: { jobType, idempotencyKey, status: "pending", payloadJson: payload }
      });
    if (!row || row.jobType !== jobType || row.idempotencyKey !== idempotencyKey || row.status === "dead" ||
        (row.status === "failed" && !delivery) || (delivery && (row.id !== delivery.id ||
          row.status !== delivery.status || row.attemptCount !== delivery.attemptCount))) throw unavailableEvidence();
    if (row.status === "completed") return row;
    if (!isDeepStrictEqual(row.payloadJson, payload)) throw unavailableEvidence();
    const claimed = await this.prisma.jobRun.updateMany({
      where: { id: row.id, idempotencyKey, jobType, status: row.status, attemptCount: row.attemptCount, payloadJson: { equals: payload } },
      data: { status: "running", startedAt: new Date(), attemptCount: { increment: 1 }, finishedAt: null, lastError: null }
    });
    if (claimed.count !== 1) throw unavailableEvidence();
    return { ...row, status: "running" as const, attemptCount: row.attemptCount + 1 };
  }

  private async checkEmbeddingSource(projectId: string, payload: JobPayload, signature: string) {
    if (await sourceRefreshSignature(this.prisma, projectId) !== signature) throw unavailableEvidence();
    const current = await this.prisma.documentVersion.findFirst({
      where: {
        projectId, id: payload.documentVersionId, parseRevision: payload.parseRevision,
        status: { in: ["ready", "partial"] },
        document: { projectId, currentVersionId: payload.documentVersionId, archivedAt: null, project: { status: "active" } }
      }
    });
    if (!current) throw unavailableEvidence();
    await assertReadableVersion(this.prisma, projectId, null, current);
  }

  private embeddingHandoff(receipt: JobRun, payload: JobPayload) {
    if (isDeepStrictEqual(receipt.payloadJson, payload)) return;
    const handoff = (receipt.payloadJson as { handoff?: { signature?: unknown; receiptId?: unknown } } | null)?.handoff;
    if (typeof handoff?.signature !== "string" || typeof handoff.receiptId !== "string" ||
        !isDeepStrictEqual(receipt.payloadJson, { ...payload, handoff: { signature: handoff.signature, receiptId: handoff.receiptId } })) {
      throw unavailableEvidence();
    }
    return { signature: handoff.signature, receiptId: handoff.receiptId };
  }

  private async deliverEmbeddingRefresh(projectId: string, payload: JobPayload, receipt: JobRun) {
    const handoff = this.embeddingHandoff(receipt, payload);
    if (!handoff) return;
    const { signature } = handoff;
    const request = sourceRefreshRequest(projectId, signature);
    const source = await this.prisma.jobRun.findUnique({ where: { idempotencyKey: request.idempotencyKey } });
    if (!source || source.id !== handoff.receiptId) throw refreshUnavailable();
    checkBrainReceipt(source, request);
    // Only recover a transport failure which has never been claimed. A
    // failed handler needs its own authorized retry, never a producer reset.
    if (source.status === "failed") {
      await this.checkEmbeddingSource(projectId, payload, signature);
      const reset = await this.prisma.jobRun.updateMany({
        where: { id: source.id, jobType: request.name, idempotencyKey: request.idempotencyKey,
          payloadJson: { equals: request.payload }, status: "failed", lastError: "dispatch_failed", attemptCount: 0 },
        data: { status: "pending", finishedAt: null, startedAt: null, lastError: null }
      });
      if (reset.count !== 1) throw refreshUnavailable();
    }
    if (source.status === "pending" || source.status === "failed") {
      // Issuance can wait on the SQL ledger. Recheck the staged identity and
      // current authority inside the send boundary, after that wait.
      await issueBrainRefresh(this.prisma, {
        enqueue: (name, data, key) => this.jobs.enqueue(name, data, key),
        enqueueSourceRefresh: async next => {
          const live = await this.prisma.jobRun.findUnique({ where: { idempotencyKey: request.idempotencyKey } });
          if (live?.id !== source.id) throw refreshUnavailable();
          checkBrainReceipt(live, next);
          if (live.status === "running" || live.status === "completed") return "scheduled";
          if (live.status !== "pending") throw refreshUnavailable();
          await this.checkEmbeddingSource(projectId, payload, signature);
          return this.jobs.enqueueSourceRefresh!(next, false);
        }
      }, request);
    }
    await this.enqueueDashboardRefresh(projectId, "document_ready");
    await this.prisma.jobRun.updateMany({
      where: { id: receipt.id, idempotencyKey: receipt.idempotencyKey, jobType: JobNames.embedDocumentChunks,
        status: "completed", attemptCount: receipt.attemptCount, payloadJson: { equals: receipt.payloadJson as Prisma.InputJsonValue } },
      data: { payloadJson: payload }
    });
  }

  // An embedding or transcription may finish after a removal, reparse or
  // scope change. Re-read the committed pointer before publishing its output.
  private async checkJobRevision(id: string, revision: number, claim?: JobRun | null, expected?: ProcessingVersion,
    chunk?: EmbeddingInput) {
    await withCommittedWorkerRead(this.prisma, async fresh => {
      const version = await fresh.documentVersion.findUniqueOrThrow({
        where: { id }, include: { document: true }
      });
      if (version.parseRevision !== revision || version.document.archivedAt ||
          version.document.projectId !== version.projectId || version.document.currentVersionId !== id) throw unavailableEvidence();
      await assertReadableVersion(fresh, version.projectId, null, version);
      // Ordinary uploaded files have no derived inputs. Always test the
      // owning project on the fresh worker connection before dispatch.
      if (!await fresh.project.findUnique({
        where: { id: version.projectId, status: "active" }, select: { id: true }
      })) throw unavailableEvidence();
      if (!expected) return;
      this.checkDocumentInput(expected, version);
      if (!claim) return;
      if (chunk && !await fresh.documentChunk.findFirst({
        where: { id: chunk.id, projectId: version.projectId, documentVersionId: id, parseRevision: revision,
          chunkIndex: chunk.chunkIndex, content: chunk.content, contextualContent: chunk.contextualContent },
        select: { id: true }
      })) throw unavailableEvidence();
      if (!await fresh.jobRun.findFirst({
        where: this.documentClaimWhere(claim, { documentVersionId: id, parseRevision: revision }), select: { id: true }
      })) throw unavailableEvidence();
    });
  }

  private async enqueueDashboardRefresh(projectId: string, reason: string) {
    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, reason, {
      skip: this.isMvpBetaMode()
    });
  }

  private isMvpBetaMode() {
    return this.env ? isMvpBetaMode(this.env) : false;
  }

  private async startJob(jobType: string, idempotencyKey: string, payload?: unknown) {
    await this.prisma.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "running",
        payloadJson: payload as object | undefined,
        startedAt: new Date(),
        finishedAt: null,
        lastError: null,
        attemptCount: {
          increment: 1
        }
      },
      create: {
        jobType,
        status: "running",
        idempotencyKey,
        payloadJson: payload as object | undefined,
        startedAt: new Date(),
        attemptCount: 1
      }
    });
  }

  private async finishJob(jobType: string, idempotencyKey: string) {
    await this.prisma.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "completed",
        finishedAt: new Date(),
        lastError: null
      },
      create: {
        jobType,
        status: "completed",
        idempotencyKey,
        finishedAt: new Date()
      }
    });
  }

  private async failJob(jobType: string, idempotencyKey: string, error: unknown) {
    await this.prisma.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "failed",
        finishedAt: new Date(),
        lastError: workerErrorCode(error)
      },
      create: {
        jobType,
        status: "failed",
        idempotencyKey,
        finishedAt: new Date(),
        lastError: workerErrorCode(error)
      }
    });
  }

  private async ensureAccessibleDocument(projectId: string, documentId: string, projectRole: string) {
    return this.prisma.document.findFirstOrThrow({
      where: {
        id: documentId,
        projectId,
        archivedAt: null,
        ...(this.clientDocumentFilter(projectRole) ?? {})
      }
    });
  }

  private async loadCurrentVersions(db: Prisma.TransactionClient, documents: Array<{ currentVersionId: string | null }>, projectId: string, actorUserId: string) {
    const versionIds = uniqueStrings(documents.map((document) => document.currentVersionId));
    if (versionIds.length === 0) {
      return new Map<string, Awaited<ReturnType<typeof db.documentVersion.findMany>>[number]>();
    }

    const versions = await db.documentVersion.findMany({
      where: {
        projectId,
        id: {
          in: versionIds
        }
      },
      select: {
        id: true, documentId: true, lineageJson: true,
        status: true,
        mimeType: true,
        parseRevision: true,
        parseConfidence: true,
        parseWarningJson: true,
        sourceLabel: true,
        createdAt: true,
        processedAt: true
      }
    });

    const visible = await readableVersions(db, projectId, actorUserId, versions);
    return new Map(visible.map((version) => [version.id, version]));
  }

  private async loadDriveSourcesForDocuments(
    db: Prisma.TransactionClient, projectId: string,
    documents: Array<{ id: string; currentVersionId: string | null }>,
    currentVersions: Map<string, { id: string }>
  ) {
    const documentIds = uniqueStrings(documents.map((document) => document.id));
    const versionIds = uniqueStrings(
      documents.map((document) => currentVersions.get(document.currentVersionId ?? "")?.id ?? document.currentVersionId)
    );
    if ((documentIds.length === 0 && versionIds.length === 0) || !db.projectDriveFile) {
      return new Map<string, DriveSourceReadModel>();
    }

    const files = await db.projectDriveFile.findMany({
      where: {
        projectId,
        documentId: { in: documentIds },
        documentVersionId: { in: versionIds }
      },
      select: {
        id: true,
        projectId: true,
        documentId: true,
        documentVersionId: true,
        driveFileId: true,
        name: true,
        mimeType: true,
        webViewLink: true,
        iconLink: true,
        ownersSummary: true,
        lastModifyingUserSummary: true,
        createdTime: true,
        modifiedTime: true,
        sharedDrive: true,
        indexStatus: true
      },
      orderBy: [{ lastIndexedAt: "desc" }, { modifiedTime: "desc" }, { updatedAt: "desc" }]
    });
    const byDocumentId = new Map<string, DriveSourceReadModel>();
    for (const file of files) {
      const documentId = file.documentId;
      if (!documentId || byDocumentId.has(documentId) || !documents.some(row => row.id === documentId && row.currentVersionId === file.documentVersionId)) continue;
      byDocumentId.set(documentId, this.toDriveSourceReadModel(file));
    }
    return byDocumentId;
  }

  private async loadDriveSourceForDocument(projectId: string, documentId: string, documentVersionId: string | null,
    db: Prisma.TransactionClient = this.prisma) {
    if (!db.projectDriveFile) {
      return null;
    }
    const file = await db.projectDriveFile.findFirst({
      where: {
        projectId,
        documentId,
        documentVersionId
      },
      orderBy: [{ lastIndexedAt: "desc" }, { modifiedTime: "desc" }, { updatedAt: "desc" }]
    });
    return file ? this.toDriveSourceReadModel(file) : null;
  }

  private async loadNotionSourcesForDocuments(
    db: Prisma.TransactionClient, projectId: string,
    documents: Array<{ id: string; currentVersionId: string | null }>,
    currentVersions: Map<string, { id: string }>
  ) {
    const documentIds = uniqueStrings(documents.map((document) => document.id));
    const versionIds = uniqueStrings(
      documents.map((document) => currentVersions.get(document.currentVersionId ?? "")?.id ?? document.currentVersionId)
    );
    if (documentIds.length === 0 && versionIds.length === 0) {
      return new Map<string, NotionSourceReadModel>();
    }

    const resources = await db.projectNotionResource.findMany({
      where: {
        projectId,
        documentId: { in: documentIds },
        documentVersionId: { in: versionIds }
      },
      select: {
        id: true,
        projectId: true,
        documentId: true,
        documentVersionId: true,
        notionResourceId: true,
        resourceType: true,
        title: true,
        url: true,
        selectedResourceId: true,
        selectedResourceLabel: true,
        lastEditedAt: true,
        indexStatus: true
      },
      orderBy: [{ lastIndexedAt: "desc" }, { lastEditedAt: "desc" }, { updatedAt: "desc" }]
    });
    const byDocumentId = new Map<string, NotionSourceReadModel>();
    for (const resource of resources) {
      const documentId = resource.documentId;
      if (!documentId || byDocumentId.has(documentId) || !documents.some(row => row.id === documentId && row.currentVersionId === resource.documentVersionId)) continue;
      byDocumentId.set(documentId, this.toNotionSourceReadModel(resource));
    }
    return byDocumentId;
  }

  private async loadNotionSourceForDocument(projectId: string, documentId: string, documentVersionId: string | null,
    db: Prisma.TransactionClient = this.prisma) {
    const resource = await db.projectNotionResource.findFirst({
      where: {
        projectId,
        documentId,
        documentVersionId
      },
      orderBy: [{ lastIndexedAt: "desc" }, { lastEditedAt: "desc" }, { updatedAt: "desc" }]
    });
    return resource ? this.toNotionSourceReadModel(resource) : null;
  }

  private toDriveSourceReadModel(file: {
    id: string;
    projectId: string;
    documentId: string | null;
    documentVersionId: string | null;
    driveFileId: string;
    name: string;
    mimeType: string;
    webViewLink: string | null;
    iconLink: string | null;
    ownersSummary: string | null;
    lastModifyingUserSummary: string | null;
    createdTime: Date | null;
    modifiedTime: Date | null;
    sharedDrive: boolean;
    indexStatus: string;
  }): DriveSourceReadModel {
    return {
      provider: "google_drive",
      label: "Google Drive",
      fileId: file.id,
      fileName: file.name,
      mimeType: file.mimeType,
      webViewLink: file.webViewLink,
      iconLink: file.iconLink,
      ownersSummary: file.ownersSummary,
      lastModifyingUserSummary: file.lastModifyingUserSummary,
      createdTime: file.createdTime?.toISOString() ?? null,
      modifiedTime: file.modifiedTime?.toISOString() ?? null,
      sharedDrive: file.sharedDrive,
      indexStatus: file.indexStatus,
      openTarget: file.documentId
        ? {
            targetType: "document",
            targetRef: {
              projectId: file.projectId,
              documentId: file.documentId,
              documentVersionId: file.documentVersionId,
              driveFileId: file.id
            }
          }
        : {
            targetType: "google_drive_file",
            targetRef: {
              projectId: file.projectId,
              driveFileId: file.id,
              driveProviderFileId: file.driveFileId
            }
          }
    };
  }

  private toNotionSourceReadModel(resource: {
    id: string;
    projectId: string;
    documentId: string | null;
    documentVersionId: string | null;
    notionResourceId: string;
    resourceType: string;
    title: string;
    url: string | null;
    selectedResourceId: string | null;
    selectedResourceLabel: string | null;
    lastEditedAt: Date | null;
    indexStatus: string;
  }): NotionSourceReadModel {
    return {
      provider: "notion",
      label: "Notion",
      resourceId: resource.id,
      notionResourceId: resource.notionResourceId,
      resourceType: resource.resourceType,
      title: resource.title,
      url: resource.url,
      selectedResourceId: resource.selectedResourceId,
      selectedResourceLabel: resource.selectedResourceLabel,
      lastEditedAt: resource.lastEditedAt?.toISOString() ?? null,
      indexStatus: resource.indexStatus,
      openTarget: resource.documentId
        ? {
            targetType: "document",
            targetRef: {
              projectId: resource.projectId,
              documentId: resource.documentId,
              documentVersionId: resource.documentVersionId,
              notionResourceId: resource.id
            }
          }
        : {
            targetType: "notion_resource",
            targetRef: {
              projectId: resource.projectId,
              notionResourceId: resource.id
            }
          }
    };
  }

  private async resolveDocumentVersion(
    projectId: string,
    actorUserId: string,
    document: { id: string; currentVersionId: string | null },
    versionId?: string,
    requireParsed = false
  ) {
    const resolvedVersionId = versionId ?? document.currentVersionId;
    if (!resolvedVersionId) {
      throw new AppError(400, "Document has no current version", "missing_current_version");
    }

    const version = await this.prisma.documentVersion.findFirstOrThrow({
      where: {
        id: resolvedVersionId,
        documentId: document.id,
        projectId
      }
    });

    await assertReadableVersion(this.prisma, projectId, actorUserId, version);
    if (!requireParsed) {
      return version;
    }

    if (version.status === "ready" || version.status === "partial") {
      return version;
    }

    throw new AppError(
      409,
      versionId
        ? "Requested document version is not ready for parsed viewing yet"
        : "Current document version is not ready for parsed viewing yet",
      "document_version_not_viewable"
    );
  }

  // A projection can contain role-specific fields. Read the grant directly so
  // the final check cannot reuse a concurrent request's earlier access lookup.
  private async recheckViewerActor(projectId: string, actorUserId: string, projectRole: ProjectRole) {
    const auth = currentAuthenticatedRequest();
    if (auth && auth.userId !== actorUserId) throw unavailableEvidence();
    const grant = await this.prisma.projectMember.findFirst({
      where: {
        projectId, userId: actorUserId, projectRole, isActive: true,
        project: { status: { not: "archived" }, orgId: auth?.orgId, organization: { memberships: { some: {
          id: auth?.organizationMembershipId, userId: actorUserId, isActive: true,
          workspaceRoleDefault: { not: "client" }
        } } } },
        user: {
          isActive: true,
          ...(auth?.sessionId ? { refreshTokens: { some: {
            sessionId: auth.sessionId, orgId: auth.orgId, userId: actorUserId, revokedAt: null,
            replacedAt: null, reuseDetectedAt: null, expiresAt: { gt: new Date() }
          } } } : {})
        }
      },
      select: { projectRole: true }
    });
    if (grant?.projectRole !== projectRole ||
        (auth?.accessExpiresAt !== undefined && !(auth.accessExpiresAt * 1000 > Date.now()))) throw unavailableEvidence();
  }

  private async recheckViewerDocument(
    projectId: string, actorUserId: string, role: ProjectRole, document: Document, version: DocumentVersion,
    requestedVersion: string | undefined, highlight: TargetSection | null, requireParsed = true
  ) {
    if (highlight) {
      const current = await this.resolveHighlightForVersion(projectId, document.id, version.id,
        highlight.citationId, role, actorUserId);
      if (!isDeepStrictEqual(current, highlight)) throw unavailableEvidence();
    }
    const fresh = await this.ensureAccessibleDocument(projectId, document.id, role);
    if (fresh.archivedAt || fresh.visibility !== document.visibility || fresh.title !== document.title ||
        (!requestedVersion && fresh.currentVersionId !== version.id)) throw unavailableEvidence();
    // Preserve explicit historical reads and the desktop original-file exception.
    // Always re-run source binding and derived lineage checks on the fresh row.
    const current = await this.resolveDocumentVersion(projectId, actorUserId, fresh, requestedVersion, requireParsed);
    if (current.id !== version.id || current.parseRevision !== version.parseRevision ||
        current.fileKey !== version.fileKey || current.checksumSha256 !== version.checksumSha256 ||
        current.sourceLabel !== version.sourceLabel || current.mimeType !== version.mimeType ||
        current.fileSize !== version.fileSize || !isDeepStrictEqual(current.lineageJson, version.lineageJson)) {
      throw unavailableEvidence();
    }
    await this.recheckViewerActor(projectId, actorUserId, role);
  }

  private async lookupProjectOrgId(projectId: string) {
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { orgId: true }
    });

    return project.orgId;
  }

  private async recordViewerAction(
    projectId: string,
    actorUserId: string,
    action: ViewerAction,
    payload: Record<string, unknown>,
    dependencies: LineageRef[] = []
  ) {
    // Pin accepted changes and linked evidence before the potentially slow
    // audit. Re-reading an ID alone could authorize a different dependency set.
    const pins = dependencies.length ? await sealProjectLineage(this.prisma, projectId, dependencies) : null;
    try {
      const orgId = await this.lookupProjectOrgId(projectId);
      await this.auditService.record({
        orgId,
        projectId,
        actorUserId,
        eventType: action,
        entityType: "viewer",
        entityId: null,
        payload
      });
    } catch {
      this.telemetry.increment("orchestra_viewer_audit_failures_total", {
        action
      });
    }
    if (pins && !(await filterLinked(this.prisma, projectId, actorUserId, [pins.refs], refs => refs)).length) {
      throw unavailableEvidence();
    }
  }

  private observeViewerActionDuration(startedAt: bigint, action: ViewerAction, projectRole: string) {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    this.telemetry.increment("orchestra_viewer_requests_total", {
      action,
      project_role: projectRole
    });
    this.telemetry.observeDuration("orchestra_viewer_request_duration_ms", durationMs, {
      action,
      project_role: projectRole
    });
  }

  private async loadSectionById(projectId: string, versionId: string, parseRevision: number, sectionId: string) {
    return this.prisma.documentSection.findFirstOrThrow({
      where: {
        id: sectionId,
        projectId,
        documentVersionId: versionId,
        parseRevision
      }
    });
  }

  private async loadSectionByAnchor(projectId: string, versionId: string, parseRevision: number, anchorId: string) {
    return this.prisma.documentSection.findFirstOrThrow({
      where: {
        projectId,
        documentVersionId: versionId,
        parseRevision,
        anchorId
      }
    });
  }

  private async resolveExplicitTarget(
    projectId: string,
    _documentId: string,
    versionId: string,
    opts: ViewerPayloadOptions
  ): Promise<TargetSection | null> {
    const version = await this.prisma.documentVersion.findFirstOrThrow({
      where: {
        id: versionId,
        projectId
      }
    });

    if (opts.chunkId) {
      const chunk = await this.prisma.documentChunk.findFirstOrThrow({
        where: {
          id: opts.chunkId,
          projectId,
          documentVersionId: versionId,
          parseRevision: version.parseRevision
        }
      });
      if (!chunk.sectionId) {
        throw new AppError(409, "Chunk is not attached to a parsed section", "chunk_missing_section");
      }
      const section = await this.loadSectionById(projectId, versionId, version.parseRevision, chunk.sectionId);
      return { source: "chunk", section, chunkId: chunk.id };
    }

    if (opts.sectionId) {
      const section = await this.loadSectionById(projectId, versionId, version.parseRevision, opts.sectionId);
      return { source: "section", section };
    }

    if (opts.anchorId) {
      const section = await this.loadSectionByAnchor(projectId, versionId, version.parseRevision, opts.anchorId);
      return { source: "anchor", section };
    }

    return null;
  }

  private async resolveHighlightCandidate(
    projectId: string,
    documentId: string,
    citationId: string,
    projectRole: string,
    actorUserId: string
  ) {
    const ensureCurrentViewableCitationVersion = (input: {
      version: { id: string; status: string; parseRevision: number; document: { currentVersionId: string | null } };
      parseRevision: number;
    }) => {
      const isParsed = input.version.status === "ready" || input.version.status === "partial";
      const isCurrent = input.version.document.currentVersionId === input.version.id;
      const parseRevisionMatches = input.parseRevision === input.version.parseRevision;
      if (!isParsed || !isCurrent || !parseRevisionMatches) {
        throw new AppError(
          409,
          "Highlighted citation is not on the current parsed document version",
          "stale_viewer_highlight"
        );
      }
    };

    const citation = await this.prisma.socratesCitation.findFirstOrThrow({
      where: {
        id: citationId,
        projectId,
        assistantMessage: { session: { projectId, userId: actorUserId } }
      }
    });

    if (citation.citationType !== "document_section" && citation.citationType !== "document_chunk") {
      throw new AppError(422, "Citation cannot be highlighted inside the document viewer", "invalid_viewer_highlight");
    }

    if (citation.citationType === "document_section") {
      const section = await this.prisma.documentSection.findFirstOrThrow({
        where: {
          id: citation.refId,
          projectId
        },
        include: {
          documentVersion: {
            include: {
              document: true
            }
          }
        }
      });

      if (section.documentVersion.documentId !== documentId) {
        throw new AppError(409, "Citation does not belong to the requested document", "citation_document_mismatch");
      }

      if (projectRole === "client" && section.documentVersion.document.visibility === "internal") {
        throw new AppError(403, "Client access is not allowed for internal citations", "client_highlight_forbidden");
      }

      ensureCurrentViewableCitationVersion({
        version: section.documentVersion,
        parseRevision: section.parseRevision
      });

      return {
        messageId: citation.assistantMessageId,
        citationId: citation.id,
        citationType: citation.citationType,
        versionId: section.documentVersionId,
        section,
        chunkId: null
      };
    }

    const chunk = await this.prisma.documentChunk.findFirstOrThrow({
      where: {
        id: citation.refId,
        projectId
      },
      include: {
        documentVersion: {
          include: {
            document: true
          }
        }
      }
    });

    if (chunk.documentVersion.documentId !== documentId) {
      throw new AppError(409, "Citation does not belong to the requested document", "citation_document_mismatch");
    }

    if (projectRole === "client" && chunk.documentVersion.document.visibility === "internal") {
      throw new AppError(403, "Client access is not allowed for internal citations", "client_highlight_forbidden");
    }

    ensureCurrentViewableCitationVersion({
      version: chunk.documentVersion,
      parseRevision: chunk.parseRevision
    });

    if (!chunk.sectionId) {
      throw new AppError(409, "Citation chunk is missing its parent section", "citation_chunk_missing_section");
    }

    const section = await this.prisma.documentSection.findFirstOrThrow({
      where: {
        id: chunk.sectionId,
        projectId,
        documentVersionId: chunk.documentVersionId,
        parseRevision: chunk.parseRevision
      }
    });

    return {
      messageId: citation.assistantMessageId,
      citationId: citation.id,
      citationType: citation.citationType,
      versionId: chunk.documentVersionId,
      section,
      chunkId: chunk.id
    };
  }

  private async resolveHighlightForVersion(
    projectId: string,
    documentId: string,
    versionId: string,
    highlightCitationId: string | undefined,
    projectRole: string,
    actorUserId: string,
    preResolved?: Awaited<ReturnType<DocumentService["resolveHighlightCandidate"]>> | null
  ): Promise<TargetSection | null> {
    if (!highlightCitationId) {
      return null;
    }

    const candidate =
      preResolved ?? (await this.resolveHighlightCandidate(projectId, documentId, highlightCitationId, projectRole, actorUserId));

    if (!(await authorizeLineage(this.prisma, projectId, actorUserId,
      [[{ kind: "socrates_message", id: candidate.messageId }]]))[0]) throw unavailableEvidence();
    if (candidate.versionId !== versionId) {
      throw new AppError(
        409,
        "Highlighted citation belongs to a different document version than the requested viewer state",
        "citation_version_mismatch"
      );
    }

    return {
      source: "citation",
      section: candidate.section,
      chunkId: candidate.chunkId,
      citationId: candidate.citationId,
      citationType: candidate.citationType
    };
  }

  private async buildSectionPayloads(
    projectId: string,
    document: { id: string; title: string },
    version: { id: string; parseRevision: number },
    sections: Array<{
      id: string;
      anchorId: string;
      pageNumber: number | null;
      headingPath: string[];
      normalizedText: string;
      orderIndex: number;
    }>,
    projectRole: string,
    actorUserId: string,
    dependencies: LineageRef[]
  ) {
    if (sections.length === 0) {
      return [] satisfies SectionReadModel[];
    }

    const overlays = await this.loadSectionOverlays(projectId, sections.map((section) => section.id), projectRole, actorUserId, dependencies);

    return sections.map((section) => ({
      sectionId: section.id,
      anchorId: section.anchorId,
      citationLabel: this.buildCitationLabel(document.title, section.headingPath, section.pageNumber, section.anchorId),
      pageNumber: section.pageNumber,
      headingPath: section.headingPath,
      orderIndex: section.orderIndex,
      text: section.normalizedText,
      changeMarkers: overlays.markersBySection[section.id] ?? [],
      linkedDecisionIds: overlays.decisionIdsBySection[section.id] ?? [],
      linkedMessageRefs: overlays.messageRefsBySection[section.id] ?? [],
      hasCurrentTruthOverlay: (overlays.markersBySection[section.id] ?? []).length > 0,
      currentTruthSummary: overlays.truthSummariesBySection[section.id]?.length
        ? overlays.truthSummariesBySection[section.id]
        : null
    }));
  }

  private async visibleChanges<T extends { specChangeProposalId: string; proposal: { decisionRecordId: string | null } }>(
    projectId: string, actorUserId: string, links: T[], dependencies: LineageRef[]
  ) {
    const refs = (link: T) => [
      { kind: "change_proposal", id: link.specChangeProposalId },
      ...(link.proposal.decisionRecordId ? [{ kind: "decision_record", id: link.proposal.decisionRecordId }] : [])
    ];
    const visible = await filterLinked(this.prisma, projectId, actorUserId, links, refs);
    for (const link of visible) dependencies.push(...refs(link));
    return visible;
  }

  private async loadSectionOverlays(projectId: string, sectionIds: string[], projectRole: string, actorUserId: string, dependencies: LineageRef[]): Promise<SectionOverlayBundle> {
    if (sectionIds.length === 0) {
      return {
        markersBySection: {},
        decisionIdsBySection: {},
        messageRefsBySection: {},
        truthSummariesBySection: {}
      };
    }

    const rawLinks = await this.prisma.specChangeLink.findMany({
      where: {
        projectId,
        linkType: "document_section",
        linkRefId: {
          in: sectionIds
        },
        proposal: {
          status: "accepted"
        }
      },
      include: {
        proposal: {
          include: {
            decisionRecord: true
          }
        }
      }
    });

    const acceptedLinks = await this.visibleChanges(projectId, actorUserId, rawLinks, dependencies);
    const proposalIds = uniqueStrings(acceptedLinks.map((link) => link.specChangeProposalId));
    const relatedLinks = proposalIds.length
      ? await this.prisma.specChangeLink.findMany({
          where: {
            projectId,
            specChangeProposalId: {
              in: proposalIds
            },
            linkType: {
              in: ["message", "thread", "brain_node"]
            }
          }
        })
      : [];

    const relatedMessageRefs = projectRole === "client" ? [] : await this.loadRelatedMessageRefs(projectId, relatedLinks);
    const proposalMessageRefs = relatedLinks.reduce<Record<string, MessageRef[]>>((accumulator, link) => {
      if (projectRole === "client") {
        return accumulator;
      }

      accumulator[link.specChangeProposalId] ??= [];
      if (link.linkType === "thread") {
        const threadRef = relatedMessageRefs.find(
          (candidate) => candidate.type === "thread" && candidate.id === link.linkRefId
        );
        if (threadRef) {
          accumulator[link.specChangeProposalId].push(threadRef);
        }
      }

      if (link.linkType === "message") {
        const messageRef = relatedMessageRefs.find(
          (candidate) => candidate.type === "message" && candidate.id === link.linkRefId
        );
        if (messageRef) {
          accumulator[link.specChangeProposalId].push(messageRef);
        }
      }

      return accumulator;
    }, {});
    const proposalBrainNodeIds = relatedLinks.reduce<Record<string, string[]>>((accumulator, link) => {
      if (link.linkType !== "brain_node") {
        return accumulator;
      }

      accumulator[link.specChangeProposalId] ??= [];
      accumulator[link.specChangeProposalId].push(link.linkRefId);
      return accumulator;
    }, {});
    const proposalThreadIds = relatedLinks.reduce<Record<string, string[]>>((accumulator, link) => {
      if (link.linkType !== "thread") {
        return accumulator;
      }

      accumulator[link.specChangeProposalId] ??= [];
      accumulator[link.specChangeProposalId].push(link.linkRefId);
      return accumulator;
    }, {});

    const markersBySection = acceptedLinks.reduce<Record<string, ViewerChangeMarker[]>>((accumulator, link) => {
      const messageRefs = proposalMessageRefs[link.specChangeProposalId] ?? [];
      const marker: ViewerChangeMarker = {
        changeProposalId: projectRole === "client" ? null : link.proposal.id,
        proposalType: link.proposal.proposalType,
        status: link.proposal.status,
        acceptedAt: link.proposal.acceptedAt?.toISOString() ?? null,
        acceptedBy: projectRole === "client" ? null : link.proposal.acceptedBy,
        title: link.proposal.title,
        summary: link.proposal.summary,
        decisionRecordId: projectRole === "client" ? null : link.proposal.decisionRecordId,
        linkedBrainNodeIds: projectRole === "client" ? [] : proposalBrainNodeIds[link.specChangeProposalId] ?? [],
        linkedThreadIds: projectRole === "client" ? [] : proposalThreadIds[link.specChangeProposalId] ?? [],
        linkedMessageRefs: projectRole === "client" ? [] : messageRefs
      };
      accumulator[link.linkRefId] ??= [];
      accumulator[link.linkRefId].push(marker);
      return accumulator;
    }, {});

    const decisionIdsBySection =
      projectRole === "client"
        ? {}
        : acceptedLinks.reduce<Record<string, string[]>>((accumulator, link) => {
            if (!link.proposal.decisionRecordId) {
              return accumulator;
            }

            accumulator[link.linkRefId] ??= [];
            accumulator[link.linkRefId].push(link.proposal.decisionRecordId);
            return accumulator;
          }, {});

    const messageRefsBySection =
      projectRole === "client"
        ? {}
        : acceptedLinks.reduce<Record<string, MessageRef[]>>((accumulator, link) => {
            accumulator[link.linkRefId] ??= [];
            accumulator[link.linkRefId].push(...(proposalMessageRefs[link.specChangeProposalId] ?? []));
            return accumulator;
          }, {});

    const truthSummariesBySection = acceptedLinks.reduce<Record<string, string[]>>((accumulator, link) => {
      accumulator[link.linkRefId] ??= [];
      accumulator[link.linkRefId].push(link.proposal.summary);
      return accumulator;
    }, {});

    return {
      markersBySection: Object.fromEntries(
        Object.entries(markersBySection).map(([sectionId, markers]) => [
          sectionId,
          [...markers].sort((left, right) => {
            const leftTime = left.acceptedAt ? Date.parse(left.acceptedAt) : 0;
            const rightTime = right.acceptedAt ? Date.parse(right.acceptedAt) : 0;
            return rightTime - leftTime || left.title.localeCompare(right.title);
          })
        ])
      ),
      decisionIdsBySection: Object.fromEntries(
        Object.entries(decisionIdsBySection).map(([sectionId, decisionIds]) => [sectionId, uniqueStrings(decisionIds)])
      ),
      messageRefsBySection: Object.fromEntries(
        Object.entries(messageRefsBySection).map(([sectionId, refs]) => [
          sectionId,
          refs.filter(
            (ref, index, collection) =>
              collection.findIndex(
                (candidate) => candidate.type === ref.type && candidate.id === ref.id
              ) === index
          )
        ])
      ),
      truthSummariesBySection: Object.fromEntries(
        Object.entries(truthSummariesBySection).map(([sectionId, summaries]) => [sectionId, uniqueStrings(summaries)])
      )
    };
  }

  private async loadRelatedMessageRefs(projectId: string, relatedLinks: Array<{ linkType: string; linkRefId: string }>) {
    const messageIds = relatedLinks.filter((link) => link.linkType === "message").map((link) => link.linkRefId);
    const threadIds = relatedLinks.filter((link) => link.linkType === "thread").map((link) => link.linkRefId);

    const [messages, threads] = await Promise.all([
      messageIds.length
        ? this.prisma.communicationMessage.findMany({
            where: {
              projectId,
              isDeletedByProvider: false,
              id: {
                in: messageIds
              }
            }
          })
        : Promise.resolve([]),
      threadIds.length
        ? this.prisma.communicationThread.findMany({
            where: {
              projectId,
              id: {
                in: threadIds
              }
            }
          })
        : Promise.resolve([])
    ]);

    return [
      ...messages
        .filter((message) => !message.isDeletedByProvider)
        .map((message) => ({
          type: "message" as const,
          id: message.id,
          senderLabel: message.senderLabel,
          sentAt: message.sentAt.toISOString(),
          threadId: message.threadId
        })),
      ...threads.map((thread) => ({
        type: "thread" as const,
        id: thread.id,
        subject: thread.subject ?? null,
        lastMessageAt: thread.lastMessageAt?.toISOString() ?? null
      }))
    ];
  }

  private async filterClientSafeBrainLinks(
    projectId: string,
    links: Array<{
      brainNodeId: string;
      relationship: string;
      brainNode: {
        id: string;
        title: string;
        nodeType: string;
        status: string;
      };
    }>
  ) {
    const nodeIds = uniqueStrings(links.map((link) => link.brainNodeId));
    if (nodeIds.length === 0) {
      return [];
    }

    const graphLinks = await this.prisma.brainSectionLink.findMany({
      where: {
        projectId,
        brainNodeId: {
          in: nodeIds
        }
      },
      include: {
        documentSection: {
          include: {
            documentVersion: {
              include: {
                document: true
              }
            }
          }
        }
      }
    });

    const safeNodeIds = new Set(
      nodeIds.filter((nodeId) => {
        const nodeLinks = graphLinks.filter((link) => link.brainNodeId === nodeId);
        return (
          nodeLinks.length > 0 &&
          nodeLinks.every((link) => link.documentSection.documentVersion.document.visibility === "shared_with_client")
        );
      })
    );

    return links.filter((link) => safeNodeIds.has(link.brainNodeId));
  }

  private toDocumentListItem(
    document: {
      id: string;
      projectId: string;
      title: string;
      kind: string;
      visibility: DocumentVisibility;
      currentVersionId: string | null;
      createdAt: Date;
      updatedAt: Date;
    },
    currentVersion:
      | {
          id: string;
          status: string;
          parseRevision: number;
          parseConfidence: Prisma.Decimal | null;
          parseWarningJson?: Prisma.JsonValue;
          sourceLabel: string | null;
          createdAt: Date;
          processedAt: Date | null;
        }
      | undefined,
    driveSource?: DriveSourceReadModel,
    notionSource?: NotionSourceReadModel
  ) {
    return {
      id: document.id,
      projectId: document.projectId,
      title: document.title,
      kind: document.kind,
      visibility: document.visibility,
      createdAt: document.createdAt.toISOString(),
      updatedAt: document.updatedAt.toISOString(),
      parseStatus: currentVersion?.status ?? null,
      lastProcessedAt: currentVersion?.processedAt?.toISOString() ?? null,
      currentVersion: currentVersion ? this.toVersionSummary(currentVersion, true) : null,
      sourceProvider: driveSource ? "google_drive" : notionSource ? "notion" : currentVersion?.sourceLabel ?? "upload",
      sourceLabel: driveSource ? "Google Drive" : notionSource ? "Notion" : currentVersion?.sourceLabel ?? "Upload",
      source: driveSource ?? notionSource ?? null
    };
  }

  private toDocumentIdentity(document: {
    id: string;
    projectId: string;
    title: string;
    kind: string;
    visibility: DocumentVisibility;
    currentVersionId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: document.id,
      projectId: document.projectId,
      title: document.title,
      kind: document.kind,
      visibility: document.visibility,
      currentVersionId: document.currentVersionId,
      createdAt: document.createdAt.toISOString(),
      updatedAt: document.updatedAt.toISOString()
    };
  }

  private toVersionSummary(
    version: {
      id: string;
      status: string;
      mimeType?: string;
      parseRevision: number;
      parseConfidence: Prisma.Decimal | string | null;
      parseWarningJson?: Prisma.JsonValue;
      sourceLabel: string | null;
      createdAt: Date;
      processedAt: Date | null;
    },
    isCurrent: boolean
  ) {
    return {
      id: version.id,
      status: version.status,
      mimeType: "mimeType" in version ? version.mimeType : null,
      parseRevision: version.parseRevision,
      parseConfidence: version.parseConfidence ? Number(version.parseConfidence) : null,
      ...publicParseWarning(version.parseWarningJson),
      sourceLabel: version.sourceLabel,
      createdAt: version.createdAt.toISOString(),
      processedAt: version.processedAt?.toISOString() ?? null,
      isCurrent
    };
  }

  private buildCitationLabel(documentTitle: string, headingPath: string[], pageNumber: number | null, anchorId: string) {
    const headingLabel = headingPath.length > 0 ? headingPath.join(" > ") : anchorId;
    const pageLabel = pageNumber ? `p.${pageNumber}` : "section";
    return `${documentTitle} · ${pageLabel} · ${headingLabel}`;
  }

  private toHighlight(
    documentId: string,
    documentTitle: string,
    documentVersionId: string,
    section: {
      id: string;
      anchorId: string;
      pageNumber: number | null;
      headingPath: string[];
    },
    citationId?: string,
    citationType?: string,
    chunkId?: string | null
  ): HighlightReadModel & { openTarget: ReturnType<DocumentService["buildDocumentSectionOpenTarget"]> } {
    return {
      citationId,
      citationType,
      refId: chunkId ?? section.id,
      sectionId: section.id,
      anchorId: section.anchorId,
      pageNumber: section.pageNumber,
      chunkId: chunkId ?? null,
      citationLabel: this.buildCitationLabel(documentTitle, section.headingPath, section.pageNumber, section.anchorId),
      openTarget: this.buildDocumentSectionOpenTarget(documentId, documentVersionId, section.anchorId, section.pageNumber)
    };
  }

  private buildDocumentSectionOpenTarget(
    documentId: string,
    documentVersionId: string,
    anchorId: string,
    pageNumber: number | null
  ) {
    return {
      targetType: "document_section" as const,
      targetRef: {
        documentId,
        documentVersionId,
        anchorId,
        pageNumber: pageNumber ?? undefined
      }
    };
  }

  private buildBrainNodeOpenTarget(nodeId: string, artifactVersionId?: string) {
    return {
      targetType: "brain_node" as const,
      targetRef: {
        nodeId,
        artifactVersionId
      }
    };
  }

  private buildChangeProposalOpenTarget(proposalId: string) {
    return {
      targetType: "change_proposal" as const,
      targetRef: {
        proposalId
      }
    };
  }

  private buildDecisionOpenTarget(decisionId: string) {
    return {
      targetType: "decision_record" as const,
      targetRef: {
        decisionId
      }
    };
  }

  private buildThreadOpenTarget(threadId: string) {
    return {
      targetType: "thread" as const,
      targetRef: {
        threadId
      }
    };
  }

  private clientDocumentFilter(projectRole: string) {
    if (projectRole !== "client") {
      return null;
    }

    return {
      visibility: "shared_with_client" as DocumentVisibility
    };
  }

  private async parseVersionContent(contentType: string, buffer: Buffer, title: string) {
    const startedAt = process.hrtime.bigint();
    try {
      if (contentType.toLowerCase().startsWith("audio/")) {
        const transcript = await this.transcriptionProvider.transcribeAudio({
          fileName: title,
          contentType,
          buffer
        });

        this.telemetry.increment("orchestra_voice_transcriptions_total", {
          provider: transcript.provider
        });
        return parseTextDocument(transcript.text);
      }

      return await parseDocumentBuffer(contentType, buffer, title);
    } finally {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      this.telemetry.observeDuration("orchestra_document_parse_duration_ms", durationMs, {
        parser: contentType.toLowerCase().startsWith("audio/") ? "audio_transcription" : "document_parser"
      });
    }
  }
}
