import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { authorizeLineage, readAnswerLineage } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import type { AuditService } from "../audit/service.js";
import type { ProjectService } from "../projects/service.js";

export type SocratesFeedbackReason = "helpful" | "incorrect" | "outdated" | "missing_evidence" | "wrong_source" | "wrong_current_truth";

type FeedbackTarget = {
  projectId: string;
  sessionId: string;
  assistantMessageId: string;
  actorUserId: string;
  actorOrgId: string;
};

function unavailable() {
  return new AppError(404, "Socrates response not found", "socrates_feedback_message_not_found");
}

async function readTarget(db: Prisma.TransactionClient, input: FeedbackTarget) {
  const message = await db.socratesMessage.findFirst({
    where: {
      id: input.assistantMessageId, sessionId: input.sessionId, role: "assistant",
      session: { projectId: input.projectId, userId: input.actorUserId }
    },
    include: {
      citations: { orderBy: [{ orderIndex: "asc" }, { id: "asc" }] },
      session: { select: { project: { select: { orgId: true } } } }
    }
  });
  if (!message || message.session.project.orgId !== input.actorOrgId ||
      message.citations.some(citation => citation.projectId !== input.projectId)) throw unavailable();
  if (message.responseStatus !== "completed") {
    throw new AppError(409, "Feedback can only be saved for a completed Socrates response", "socrates_feedback_response_incomplete");
  }
  return message;
}

// A write or audit can block after the route guard. Lock only after both
// have finished so a revocation committed during either wait wins.
async function lockFeedbackTarget(tx: Prisma.TransactionClient, input: FeedbackTarget) {
  const identity = currentAuthenticatedRequest();
  const { projectId, actorUserId, actorOrgId, sessionId, assistantMessageId } = input;
  if (identity && (identity.userId !== actorUserId || identity.orgId !== actorOrgId)) throw unavailable();
  const membershipId = identity?.organizationMembershipId ?? null;
  const [target] = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM projects p
    JOIN project_members pm ON pm.project_id = p.id
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    JOIN socrates_sessions s ON s.project_id = p.id AND s.user_id = u.id
    JOIN socrates_messages a ON a.session_id = s.id
    WHERE p.id = ${projectId}::uuid AND p.org_id = ${actorOrgId}::uuid AND p.status <> 'archived'
      AND u.id = ${actorUserId}::uuid AND u.is_active AND m.is_active AND pm.is_active
      AND pm.project_role IN ('manager', 'dev') AND m.workspace_role_default <> 'client'
      AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
      AND s.id = ${sessionId}::uuid AND a.id = ${assistantMessageId}::uuid
      AND a.role = 'assistant' AND a.response_status = 'completed'
    FOR SHARE OF p, pm, u, m, s FOR UPDATE OF a`;
  if (!target) throw unavailable();

  // The parent UPDATE lock blocks new citation foreign keys. Pin existing
  // citation rows too, before comparing the exact content copied for review.
  await tx.$queryRaw`SELECT id FROM socrates_citations WHERE assistant_message_id = ${assistantMessageId}::uuid FOR SHARE`;
  let expiresAt: Date | undefined;
  if (identity?.sessionId) {
    const [session] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT expires_at AS "expiresAt" FROM refresh_tokens
      WHERE session_id = ${identity.sessionId}::uuid AND user_id = ${actorUserId}::uuid AND org_id = ${actorOrgId}::uuid
        AND revoked_at IS NULL AND reuse_detected_at IS NULL AND replaced_at IS NULL
        AND expires_at > clock_timestamp() FOR SHARE`;
    if (!session) throw new AppError(401, "Session has been revoked", "session_revoked");
    expiresAt = session.expiresAt;
  }
  function checkExpiry() {
    if (expiresAt && !(expiresAt.getTime() > Date.now())) {
      throw new AppError(401, "Session has expired", "session_revoked");
    }
    if (identity?.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
      throw new AppError(401, "Access token has expired", "access_token_expired");
    }
  }
  checkExpiry();
  return checkExpiry;
}

export class SocratesFeedbackService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService
  ) {}

  async record(input: FeedbackTarget & {
    reason: SocratesFeedbackReason;
    correctionText?: string | null;
  }) {
    await this.projectService.ensureProjectMemberCanUseSocrates(input.projectId, input.actorUserId);
    const message = await readTarget(this.prisma, input);
    const original = lineageDigest(message);
    const parents = readAnswerLineage(message.answerPayloadJson);
    const authorized = async (db: Prisma.TransactionClient) =>
      (await authorizeLineage(db, input.projectId, input.actorUserId, [parents]))[0];
    if (!await authorized(this.prisma)) throw unavailable();
    const brain = await this.prisma.artifactVersion.findFirst({
      where: { projectId: input.projectId, status: "accepted", artifactType: { in: ["product_brain", "brain_graph"] } },
      orderBy: [{ acceptedAt: "desc" }, { versionNumber: "desc" }],
      select: { id: true }
    });
    const needsHumanReview = input.reason !== "helpful";
    const citationsSnapshot = message.citations.map((citation) => ({
      type: citation.citationType,
      refId: citation.refId,
      label: citation.label,
      confidence: citation.confidence == null ? null : Number(citation.confidence)
    }));
    return this.prisma.$transaction(async tx => {
      const saved = await tx.socratesResponseFeedback.upsert({
        where: { assistantMessageId_userId: { assistantMessageId: input.assistantMessageId, userId: input.actorUserId } },
        create: {
          orgId: input.actorOrgId,
          projectId: input.projectId,
          sessionId: input.sessionId,
          assistantMessageId: input.assistantMessageId,
          userId: input.actorUserId,
          reason: input.reason,
          correctionText: needsHumanReview ? input.correctionText?.trim() || null : null,
          needsHumanReview,
          citationsSnapshotJson: citationsSnapshot as Prisma.InputJsonValue,
          productBrainVersionId: brain?.id ?? null
        },
        update: {
          reason: input.reason,
          correctionText: needsHumanReview ? input.correctionText?.trim() || null : null,
          needsHumanReview,
          citationsSnapshotJson: citationsSnapshot as Prisma.InputJsonValue,
          productBrainVersionId: brain?.id ?? null
        }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: input.actorOrgId,
        projectId: input.projectId,
        actorUserId: input.actorUserId,
        eventType: "socrates_response_feedback_recorded",
        entityType: "socrates_response_feedback",
        entityId: saved.id,
        payload: {
          sessionId: input.sessionId,
          assistantMessageId: input.assistantMessageId,
          reason: input.reason,
          needsHumanReview,
          productBrainVersionId: brain?.id ?? null,
          citationCount: citationsSnapshot.length
        }
      });

      const checkExpiry = await lockFeedbackTarget(tx, input);
      // A readable replacement must not authorize a snapshot of the original.
      // ReadCommitted lets us see source withdrawals committed during the writes.
      if (lineageDigest(await readTarget(tx, input)) !== original || !await authorized(tx)) throw unavailable();
      checkExpiry();
      return {
        id: saved.id,
        reason: saved.reason as SocratesFeedbackReason,
        correctionText: saved.correctionText,
        needsHumanReview: saved.needsHumanReview,
        productBrainVersionId: saved.productBrainVersionId,
        updatedAt: saved.updatedAt.toISOString(),
        acceptedTruthChanged: false as const
      };
    }, { isolationLevel: "ReadCommitted" });
  }
}
