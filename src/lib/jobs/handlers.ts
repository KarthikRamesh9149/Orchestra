import type { AppContext } from "../../types/index.js";
import { AppError } from "../../app/errors.js";
import type { NormalizedCommunicationBatch } from "../communications/provider-normalized-types.js";
import type { JobHandler, WorkerJobDescriptor } from "./queue.js";
import { sourceRefreshRequest } from "./source-refresh.js";
import { jobKeys } from "./keys.js";
import { JobNames, type BrainRefresh, type JobName } from "./types.js";
import { z, type ZodTypeAny } from "zod";

type HandlerContext = Pick<AppContext, "services">;

const uuidSchema = z.string().guid();
const providerRefSchema = z.string().min(1);
const optionalIdempotencySchema = z.object({
  idempotencyKey: z.string().min(1).optional()
});

const documentVersionPayloadSchema = z.object({
  documentVersionId: uuidSchema,
  parseRevision: z.number().int().nonnegative()
});

export function sharedDocumentJob(job: WorkerJobDescriptor) {
  const { name } = job;
  if (name !== JobNames.parseDocument && name !== JobNames.chunkDocument && name !== JobNames.embedDocumentChunks) {
    if (/^(parse|chunk|embed)\|/.test(job.id ?? "")) {
      throw new AppError(409, "Document job identity mismatch", "job_payload_invalid");
    }
    return;
  }
  const payload = parseJobPayload(name, documentVersionPayloadSchema.strict(), job.data);
  const key = name === JobNames.parseDocument ? jobKeys.parseDocument :
    name === JobNames.chunkDocument ? jobKeys.chunkDocument : jobKeys.embedDocumentChunks;
  return { name, payload, idempotencyKey: key(payload.documentVersionId, payload.parseRevision) };
}

const projectPayloadSchema = z.object({
  projectId: uuidSchema
});

const liveDocPayloadSchema = projectPayloadSchema.extend({
  actorUserId: uuidSchema.optional().nullable(),
  proposalId: uuidSchema.optional().nullable(),
  reason: z.string().min(1).optional().nullable()
});

const acceptedChangePayloadSchema = z.object({
  projectId: uuidSchema,
  proposalId: uuidSchema
});

const decisionLiveDocPayloadSchema = acceptedChangePayloadSchema.extend({
  actorUserId: uuidSchema,
  reason: z.literal("accepted_change_applied")
}).strict();

// The Redis id is untrusted. Rebuild the canonical key from the exact typed
// payload and the pinned Brain version, then check it against the SQL ledger.
export function sharedDecisionProjection(job: WorkerJobDescriptor) {
  const id = job.id ?? "";
  const reservedApply = id.startsWith("apply-change|");
  const reservedLiveDoc = id.startsWith("live-doc|") && id.endsWith("|accepted_change_applied");
  if (job.name === JobNames.applyAcceptedChange) {
    const payload = parseJobPayload(job.name, acceptedChangePayloadSchema.strict(), job.data);
    return { name: job.name, payload, idempotencyKey: jobKeys.applyAcceptedChange(payload.proposalId) } as const;
  }
  if (job.name === JobNames.generateLiveDoc) {
    const body = parseJobPayload(job.name, liveDocPayloadSchema, job.data);
    if (reservedLiveDoc || body.proposalId != null || body.reason === "accepted_change_applied") {
      const payload = parseJobPayload(job.name, decisionLiveDocPayloadSchema, job.data);
      const versionId = parseJobPayload(job.name, uuidSchema, id.split("|")[2]);
      return {
        name: job.name, payload, versionId,
        idempotencyKey: jobKeys.generateLiveDoc(payload.projectId, `${versionId}:${payload.proposalId}:accepted_change_applied`)
      } as const;
    }
  }
  if (reservedApply || reservedLiveDoc) {
    throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
  }
}

// The producer signature reflects the source set at enqueue time, which
// need not equal the set available after a delay or redelivery.
export function sharedSourceRefresh(job: WorkerJobDescriptor): BrainRefresh | undefined {
  const id = job.id ?? "";
  if (job.name === JobNames.generateSourcePackage) {
    const { projectId } = parseJobPayload(job.name, projectPayloadSchema.strict(), job.data);
    const signature = parseJobPayload(job.name, z.string().regex(/^[0-9a-f]{16}$/), id.split("|")[2]);
    return sourceRefreshRequest(projectId, signature);
  }
  const part = id.split("|")[2];
  if (job.name === JobNames.generateClarifiedBrief || job.name === JobNames.generateBrainGraph ||
      job.name === JobNames.generateProductBrain) {
    const payload = parseJobPayload(job.name, projectPayloadSchema.strict(), job.data);
    const token = parseJobPayload(job.name, job.name === JobNames.generateProductBrain
      ? z.string().regex(/^[0-9a-f]{16}$/) : uuidSchema, part);
    const key = job.name === JobNames.generateClarifiedBrief ? jobKeys.generateClarifiedBrief
      : job.name === JobNames.generateBrainGraph ? jobKeys.generateBrainGraph : jobKeys.generateProductBrain;
    return { name: job.name, payload, idempotencyKey: key(payload.projectId, token) };
  }
  if (job.name === JobNames.generateLiveDoc) {
    const payload = parseJobPayload(job.name, projectPayloadSchema.extend({
      actorUserId: uuidSchema.nullable(), reason: z.literal("product_brain_accepted")
    }).strict(), job.data);
    const version = parseJobPayload(job.name, uuidSchema, part);
    return { name: job.name, payload,
      idempotencyKey: jobKeys.generateLiveDoc(payload.projectId, version + ":product_brain_accepted") };
  }
  if (/^(?:source-package|clarified-brief|brain-graph|product-brain|live-doc)\|/.test(id)) {
    throw new AppError(409, "Source refresh identity mismatch", "source_refresh_mismatch");
  }
}

const deepResearchPayloadSchema = z.object({
  projectId: uuidSchema,
  runId: uuidSchema,
  actorUserId: uuidSchema.optional().nullable()
});

const socratesSuggestionPayloadSchema = z.object({
  projectId: uuidSchema,
  sessionId: uuidSchema
});

const dashboardPayloadSchema = optionalIdempotencySchema
  .extend({
    scope: z.enum(["general", "project"]),
    orgId: uuidSchema,
    projectId: uuidSchema.optional().nullable(),
    reason: z.string().min(1).optional()
  })
  .superRefine((value, context) => {
    if (value.scope === "project" && !value.projectId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["projectId"],
        message: "Project dashboard refresh requires projectId"
      });
    }
    if (value.scope === "general" && value.projectId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["projectId"],
        message: "General dashboard refresh must not include projectId"
      });
    }
  });

export function sharedDashboardJob(job: WorkerJobDescriptor) {
  const mismatch = () => new AppError(409, "Dashboard refresh identity mismatch", "job_payload_invalid");
  if (job.name !== JobNames.refreshDashboardSnapshot) {
    if (job.id?.startsWith("dashboard|")) throw mismatch();
    return;
  }
  const payload = parseJobPayload(job.name, dashboardPayloadSchema.strict(), job.data);
  const { idempotencyKey, reason, scope, projectId, orgId } = payload;
  if (!idempotencyKey || !reason) throw mismatch();
  const prefix = jobKeys.refreshDashboardSnapshot(scope, projectId ?? orgId, reason + ":");
  if (!idempotencyKey.startsWith(prefix) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::g\d{8})?$/u.test(idempotencyKey.slice(prefix.length))) throw mismatch();
  return { idempotencyKey, payload };
}

const connectorSyncPayloadSchema = optionalIdempotencySchema.extend({
  connectorId: uuidSchema,
  projectId: uuidSchema,
  syncType: z.enum(["manual", "webhook", "backfill", "incremental"]),
  syncRunId: uuidSchema,
  webhookPayload: z.record(z.string(), z.unknown()).optional()
});

const normalizedParticipantPayloadSchema = z.object({
  label: z.string().min(1),
  externalRef: z.string().optional().nullable(),
  email: z.string().optional().nullable()
});

const normalizedAttachmentPayloadSchema = z.object({
  providerAttachmentId: z.string().optional().nullable(),
  filename: z.string().optional().nullable(),
  mimeType: z.string().optional().nullable(),
  fileSize: z.number().nonnegative().optional().nullable(),
  providerUrl: z.string().optional().nullable(),
  rawMetadata: z.record(z.string(), z.unknown()).optional().nullable()
});

const normalizedThreadPayloadSchema = z.object({
  providerThreadId: providerRefSchema,
  subject: z.string().optional().nullable(),
  participants: z.array(normalizedParticipantPayloadSchema),
  startedAt: z.union([z.string(), z.date()]).optional().nullable(),
  lastMessageAt: z.union([z.string(), z.date()]).optional().nullable(),
  threadUrl: z.string().optional().nullable(),
  rawMetadata: z.record(z.string(), z.unknown()).optional().nullable()
});

const normalizedMessagePayloadSchema = z.object({
  providerThreadId: providerRefSchema.optional().nullable(),
  providerMessageId: providerRefSchema,
  senderLabel: z.string().min(1),
  senderExternalRef: z.string().optional().nullable(),
  senderEmail: z.string().optional().nullable(),
  sentAt: z.union([z.string(), z.date()]),
  bodyText: z.string(),
  bodyHtml: z.string().optional().nullable(),
  messageType: z.enum(["user", "system", "bot", "file_share", "note", "other"]),
  providerPermalink: z.string().optional().nullable(),
  replyToProviderMessageId: z.string().optional().nullable(),
  rawMetadata: z.record(z.string(), z.unknown()).optional().nullable(),
  attachments: z.array(normalizedAttachmentPayloadSchema).optional()
});

const ingestBatchPayloadSchema = z.object({
  projectId: uuidSchema,
  connectorId: uuidSchema,
  provider: z.enum([
    "manual_import",
    "slack",
    "gmail",
    "outlook",
    "microsoft_teams",
    "whatsapp_business",
    "fireflies_ai",
    "clickup",
    "granola",
    "notion"
  ]),
  syncRunId: uuidSchema.optional().nullable(),
  threads: z.array(normalizedThreadPayloadSchema).min(1),
  messages: z.array(normalizedMessagePayloadSchema)
});

const messagePayloadSchema = optionalIdempotencySchema.extend({
  messageId: uuidSchema
});

const indexMessagePayloadSchema = messagePayloadSchema.extend({
  sourceBodyHash: z.string().regex(/^[0-9a-f]{64}$/).optional()
});

const projectContextPayloadSchema = optionalIdempotencySchema.extend({
  contextId: uuidSchema
});

const messageClassificationPayloadSchema = messagePayloadSchema.extend({
  projectId: uuidSchema
});

const threadClassificationPayloadSchema = optionalIdempotencySchema.extend({
  projectId: uuidSchema,
  threadId: uuidSchema
});

const proposalFromInsightPayloadSchema = z
  .object({
    projectId: uuidSchema,
    insightId: uuidSchema.optional(),
    threadInsightId: uuidSchema.optional()
  })
  .refine((value) => value.insightId != null || value.threadInsightId != null, {
    message: "Either insightId or threadInsightId is required"
  });

const calendarSyncPayloadSchema = optionalIdempotencySchema.extend({
  connectionId: uuidSchema,
  projectId: uuidSchema,
  syncType: z.enum(["backfill", "incremental", "manual"]),
  syncRunId: uuidSchema
});

const googleDriveSyncPayloadSchema = optionalIdempotencySchema.extend({
  connectionId: uuidSchema,
  projectId: uuidSchema,
  syncType: z.enum(["full", "incremental", "webhook", "manual"]),
  syncRunId: uuidSchema,
  maxFiles: z.number().int().min(1).max(500).optional(),
  forceReindex: z.boolean().optional()
});

function parseJobPayload<TSchema extends ZodTypeAny>(jobName: JobName, schema: TSchema, payload: unknown): z.infer<TSchema> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new AppError(400, `Invalid payload for job ${jobName}`, "job_payload_invalid", result.error.flatten());
  }

  return result.data;
}

// Offline desktop publication uses exactly these validators and service
// calls, without constructing the AI, authentication or connector services.
export const publicationJobs = [
  JobNames.generateSourcePackage, JobNames.generateClarifiedBrief, JobNames.generateBrainGraph,
  JobNames.generateProductBrain, JobNames.generateLiveDoc
] as const;
export function createPublicationHandlers(context: {
  services: Pick<AppContext["services"], "brainService" | "liveDocService">
}): Record<typeof publicationJobs[number], JobHandler> {
  return {
    [JobNames.generateSourcePackage]: async (payload, issued) => {
      const { projectId } = parseJobPayload(JobNames.generateSourcePackage, projectPayloadSchema.strict(), payload);
      if (issued?.name === JobNames.generateSourcePackage) await context.services.brainService.generateSourcePackage(projectId, null, issued);
      else await context.services.brainService.generateSourcePackage(projectId);
    },
    [JobNames.generateClarifiedBrief]: async (payload, issued) => {
      const { projectId } = parseJobPayload(JobNames.generateClarifiedBrief, projectPayloadSchema, payload);
      if (issued) await context.services.brainService.generateClarifiedBrief(projectId, null, issued);
      else await context.services.brainService.generateClarifiedBrief(projectId);
    },
    [JobNames.generateBrainGraph]: async (payload, issued) => {
      const { projectId } = parseJobPayload(JobNames.generateBrainGraph, projectPayloadSchema, payload);
      if (issued) await context.services.brainService.generateBrainGraph(projectId, null, issued);
      else await context.services.brainService.generateBrainGraph(projectId);
    },
    [JobNames.generateProductBrain]: async (payload, issued) => {
      const { projectId } = parseJobPayload(JobNames.generateProductBrain, projectPayloadSchema, payload);
      if (issued) await context.services.brainService.generateProductBrain(projectId, null, undefined, issued);
      else await context.services.brainService.generateProductBrain(projectId);
    },
    [JobNames.generateLiveDoc]: async (payload, issued, _tx, _delivery, decision) => {
      if (decision && (decision.name !== JobNames.generateLiveDoc || issued)) {
        throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
      }
      const typed = parseJobPayload(JobNames.generateLiveDoc, liveDocPayloadSchema, payload);
      // Historical payloads may carry the approver. The shared worker uses
      // current project evidence and never impersonates that former actor.
      await context.services.liveDocService.refreshCurrentArtifact(typed.projectId, null, {
        ...(issued && { issued }),
        ...(decision && { decision }),
        proposalId: typed.proposalId ?? null,
        reason: typed.reason ?? null
      });
    },
  };
}

export function createJobHandlers(context: HandlerContext): Record<JobName, JobHandler> {
  return {
    [JobNames.parseDocument]: async (payload, _issued, _tx, delivery) => {
      const { documentVersionId, parseRevision } = parseJobPayload(
        JobNames.parseDocument,
        documentVersionPayloadSchema,
        payload
      );
      if (delivery) await context.services.documentService.processDocumentVersion(documentVersionId, parseRevision, delivery);
      else await context.services.documentService.processDocumentVersion(documentVersionId, parseRevision);
    },
    [JobNames.chunkDocument]: async (payload, _issued, _tx, delivery) => {
      const { documentVersionId, parseRevision } = parseJobPayload(
        JobNames.chunkDocument,
        documentVersionPayloadSchema,
        payload
      );
      if (delivery) await context.services.documentService.chunkDocumentVersion(documentVersionId, parseRevision, delivery);
      else await context.services.documentService.chunkDocumentVersion(documentVersionId, parseRevision);
    },
    [JobNames.embedDocumentChunks]: async (payload, _issued, _tx, delivery) => {
      const { documentVersionId, parseRevision } = parseJobPayload(
        JobNames.embedDocumentChunks,
        documentVersionPayloadSchema,
        payload
      );
      if (delivery) await context.services.documentService.embedDocumentChunks(documentVersionId, parseRevision, delivery);
      else await context.services.documentService.embedDocumentChunks(documentVersionId, parseRevision);
    },
    ...createPublicationHandlers(context),
    [JobNames.applyAcceptedChange]: async (payload, _issued, _tx, _delivery, decision) => {
      if (decision && decision.name !== JobNames.applyAcceptedChange) {
        throw new AppError(409, "Projection identity mismatch", "proposal_projection_mismatch");
      }
      const { projectId, proposalId } = parseJobPayload(
        JobNames.applyAcceptedChange,
        acceptedChangePayloadSchema,
        payload
      );
      if (decision) await context.services.changeProposalService.applyAcceptedProposal(projectId, proposalId, decision);
      else await context.services.changeProposalService.applyAcceptedProposal(projectId, proposalId);
    },
    [JobNames.precomputeSocratesSuggestions]: async (payload) => {
      const { projectId, sessionId } = parseJobPayload(
        JobNames.precomputeSocratesSuggestions,
        socratesSuggestionPayloadSchema,
        payload
      );
      await context.services.socratesService.precomputeSuggestions(projectId, sessionId);
    },
    [JobNames.refreshDashboardSnapshot]: async (payload, _issued, dashboardTx) => {
      const input = parseJobPayload(JobNames.refreshDashboardSnapshot, dashboardPayloadSchema, payload);
      if (dashboardTx) await context.services.dashboardService.publishSharedSnapshot(dashboardTx, input);
      else await context.services.dashboardService.refreshSnapshotJob(input);
    },
    [JobNames.syncCommunicationConnector]: async (payload) => {
      await context.services.communicationsService.sync.runSyncJob(
        parseJobPayload(JobNames.syncCommunicationConnector, connectorSyncPayloadSchema, payload)
      );
    },
    [JobNames.ingestCommunicationBatch]: async (payload) => {
      await context.services.communicationsService.ingestion.runIngestBatchJob(
        parseJobPayload(JobNames.ingestCommunicationBatch, ingestBatchPayloadSchema, payload) as NormalizedCommunicationBatch
      );
    },
    [JobNames.indexCommunicationMessage]: async (payload) => {
      await context.services.communicationsService.indexing.runIndexJob(
        parseJobPayload(JobNames.indexCommunicationMessage, indexMessagePayloadSchema, payload)
      );
    },
    [JobNames.indexProjectContextEntry]: async (payload) => {
      const { contextId } = parseJobPayload(JobNames.indexProjectContextEntry, projectContextPayloadSchema, payload);
      await context.services.projectContextService.indexContextEntry(contextId);
    },
    [JobNames.classifyMessageInsight]: async (payload) => {
      await context.services.communicationsService.messageInsights.runClassificationJob(
        parseJobPayload(JobNames.classifyMessageInsight, messageClassificationPayloadSchema, payload)
      );
    },
    [JobNames.classifyThreadInsight]: async (payload) => {
      await context.services.communicationsService.threadInsights.runClassificationJob(
        parseJobPayload(JobNames.classifyThreadInsight, threadClassificationPayloadSchema, payload)
      );
    },
    [JobNames.generateChangeProposalFromInsight]: async (payload) => {
      const typed = parseJobPayload(
        JobNames.generateChangeProposalFromInsight,
        proposalFromInsightPayloadSchema,
        payload
      );
      if (typed.insightId) {
        await context.services.communicationsService.messageInsights.autoCreateProposal(typed.projectId, typed.insightId);
      } else if (typed.threadInsightId) {
        await context.services.communicationsService.threadInsights.autoCreateProposal(
          typed.projectId,
          typed.threadInsightId
        );
      }
    },
    [JobNames.syncCalendarConnection]: async (payload) => {
      await context.services.calendarConnectionsService.runSyncJob(
        parseJobPayload(JobNames.syncCalendarConnection, calendarSyncPayloadSchema, payload)
      );
    },
    [JobNames.syncGoogleDriveConnection]: async (payload) => {
      await context.services.googleDriveService.runSyncJob(
        parseJobPayload(JobNames.syncGoogleDriveConnection, googleDriveSyncPayloadSchema, payload)
      );
    },
    [JobNames.deepResearchRun]: async (payload) => {
      const { projectId, runId, actorUserId } = parseJobPayload(
        JobNames.deepResearchRun,
        deepResearchPayloadSchema,
        payload
      );
      await context.services.deepResearchService.runResearchJob(projectId, runId, actorUserId ?? null);
    }
  };
}
