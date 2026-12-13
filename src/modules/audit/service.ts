import { CommunicationProvider, type PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { z } from "zod";

export const auditCursor = z.union([z.string().datetime(), z.string().regex(/^v1\./u).refine(
  value => z.string().guid().safeParse(value.slice(3)).success
)]);

const REDACTED = "[redacted]";
const SECRET_KEY_PATTERN = /previousOrganizationId|token|secret|password|credential|credentialsRef|apiKey|api[_-]?key|authorization|privateKey|signingKey|rawBody|bodyText|transcript/i;
const SECRET_VALUE_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|FIREFLIES_API_KEY|GITHUB_APP_PRIVATE_KEY|GITHUB_APP_WEBHOOK_SECRET|GITHUB_APP_CLIENT_SECRET|JWT_ACCESS_SECRET|JWT_REFRESH_SECRET|CLIENT_SHARE_TOKEN_SECRET|DATABASE_URL)\s*=)/i;

export class AuditService {
  constructor(private readonly prisma: PrismaClient) {}

  async record(input: {
    orgId: string;
    eventType: string;
    entityType: string;
    entityId?: string | null;
    projectId?: string | null;
    actorUserId?: string | null;
    payload: unknown;
  }) {
    await this.recordWithClient(this.prisma, input);
  }

  async recordWithClient(
    prisma: Pick<PrismaClient, "auditEvent">,
    input: {
      orgId: string;
      eventType: string;
      entityType: string;
      entityId?: string | null;
      projectId?: string | null;
      actorUserId?: string | null;
      payload: unknown;
    }
  ) {
    await prisma.auditEvent.create({
      data: {
        orgId: input.orgId,
        eventType: input.eventType,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        projectId: input.projectId ?? null,
        actorUserId: input.actorUserId ?? null,
        payloadJson: auditPayload(input.eventType, input.payload) as object
      }
    });
  }

  async listProjectEvents(input: {
    orgId: string;
    projectId: string;
    actorUserId?: string;
    eventType?: string;
    entityType?: string;
    from?: Date;
    to?: Date;
    cursor?: Date | string;
    limit: number;
  }) {
    const cursor = typeof input.cursor === "string" ? auditCursor.parse(input.cursor) : undefined;
    const id = cursor?.startsWith("v1.") ? cursor.slice(3) : undefined;
    const before = !id && cursor ? new Date(cursor) : input.cursor instanceof Date ? input.cursor : undefined;
    const where = {
      orgId: input.orgId,
      projectId: input.projectId,
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      ...(input.eventType ? { eventType: input.eventType } : {}),
      ...(input.entityType ? { entityType: input.entityType } : {}),
      ...(input.from || input.to || before
        ? {
            createdAt: {
              ...(input.from ? { gte: input.from } : {}),
              ...(input.to ? { lte: input.to } : {}),
              ...(before ? { lt: before } : {})
            }
          }
        : {})
    };

    // The anchor must belong to this tenant, project and filter. Never
    // use a supplied ID as authority. Keep the timestamp comparison in
    // PostgreSQL, where it retains all six digits of precision.
    if (id && !await this.prisma.auditEvent.findFirst({ where: { ...where, id }, select: { id: true } })) {
      throw new AppError(400, "This audit cursor is unavailable. Reload the list.", "invalid_audit_cursor");
    }
    const rows = await this.prisma.auditEvent.findMany({
      where,
      ...(id ? { cursor: { id }, skip: 1 } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: input.limit + 1,
      select: {
        id: true,
        projectId: true,
        orgId: true,
        actorUserId: true,
        eventType: true,
        entityType: true,
        entityId: true,
        payloadJson: true,
        createdAt: true,
        actor: {
          select: {
            id: true,
            email: true,
            displayName: true,
            isActive: true,
            organizationMemberships: {
              where: { organizationId: input.orgId, isActive: true },
              select: { organizationId: true, isActive: true, workspaceRoleDefault: true }
            }
          }
        }
      }
    });

    const hasMore = rows.length > input.limit;
    // Event rows do not carry an actor role snapshot. Display only a current
    // role for this event's organization, never the user's default tenant.
    const actorDetails = (row: (typeof rows)[number]) => {
      const actor = row.actor;
      if (!actor) return null;
      const role = actor.isActive ? actor.organizationMemberships.find(m =>
        m.organizationId === row.orgId && m.isActive)?.workspaceRoleDefault : null;
      return {
        id: actor.id,
        email: actor.email,
        displayName: actor.displayName,
        workspaceRoleDefault: role ?? null,
        workspaceRoleAsOf: role ? "current" as const : null
      };
    };
    const items = rows.slice(0, input.limit).map((row) => ({
      id: row.id,
      projectId: row.projectId,
      orgId: row.orgId,
      actorUserId: row.actorUserId,
      actor: actorDetails(row),
      eventType: row.eventType,
      entityType: row.entityType,
      entityId: row.entityId,
      payload: publicAuditPayload(row.eventType, row.payloadJson),
      createdAt: row.createdAt.toISOString()
    }));

    return {
      items,
      meta: {
        limit: input.limit,
        hasMore,
        nextCursor: hasMore && items.length ? `v1.${items.at(-1)!.id}` : null
      }
    };
  }
}

// Preserve receipt proofs for the internal reader. A project manager can
// audit who acted and when without receiving stored prompts, external
// failure text, review digests or the IDs of withdrawn evidence.
function publicAuditPayload(eventType: string, value: unknown) {
  switch (eventType) {
    // Upload operation IDs and checksums are for internal replay only.
    // The event envelope already identifies the action, document and actor.
    case "document_uploaded":
    case "document_upload_deduplicated":
    case "memory_document_archived":
      return {};
    case "github.backfill.failed":
    case "google_drive.connect_failed":
    case "google_drive.sync_failed":
    case "calendar_sync_failed":
    case "socrates_action_failed":
      return { status: "failed" };
    case "change_proposal_accepted": return { status: "accepted" };
    case "change_proposal_rejected": return { status: "rejected" };
  }
  if (eventType?.startsWith("agent_run_") || eventType?.startsWith("agent_context_pack_") ||
      eventType === "desktop.project_transfer.imported") return {};
  return auditPayload(eventType, value);
}

// Search terms can be sensitive even when they contain no recognisable secret.
// Apply the same field allowlist to new writes and pre-existing event rows.
function auditPayload(eventType: string, value: unknown) {
  if (eventType === "document_uploaded" || eventType === "document_upload_deduplicated" ||
      eventType === "memory_document_archived") {
    const metadata = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    return redactAuditPayload(Object.fromEntries(Object.entries(metadata).filter(([key, item]) =>
      (["operationId", "versionId", "documentId", "checksumSha256", "archivedAt", "projectRole"].includes(key)
        && typeof item === "string") || (key === "parseRevision" && Number.isSafeInteger(item))
    )));
  }
  if (eventType?.startsWith("truth_inbox.")) {
    // Notes, links and source digests belong to an authorized item. An
    // audit reader has no durable right to the referenced evidence.
    const metadata = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
    const { sourceType, resultStatus, readOnly, autoAccepted, acceptedTruthMutation } = metadata;
    return {
      ...(typeof sourceType === "string" &&
        ["suggestion", "proposal", "fde", "agent_drift", "connector"].includes(sourceType) ? { sourceType } : {}),
      ...(resultStatus === "accepted" || resultStatus === "rejected" ? { resultStatus } : {}),
      ...(typeof readOnly === "boolean" ? { readOnly } : {}),
      ...(typeof autoAccepted === "boolean" ? { autoAccepted } : {}),
      ...(typeof acceptedTruthMutation === "boolean" ? { acceptedTruthMutation } : {})
    };
  }
  if (eventType === "communication_connector_revoked") {
    // Preserve the two separate outcomes: local removal and the explicit
    // provider acknowledgement. Legacy provider prose may contain egress data.
    const metadata = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
    const { provider, providerRevoked } = metadata;
    return {
      ...(typeof provider === "string" && Object.hasOwn(CommunicationProvider, provider) ? { provider } : {}),
      ...(typeof providerRevoked === "boolean" ? { providerRevoked } : {})
    };
  }
  if (eventType === "change_proposal_created" || eventType === "change_proposal_updated") {
    const metadata = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
    const type = metadata.proposalType;
    return {
      ...(typeof type === "string" && ["requirement_change", "decision_change", "clarification",
        "contradiction_resolution"].includes(type) ? { proposalType: type } : {}),
      ...(metadata.source === "live_doc" ? { source: "live_doc" } : {})
    };
  }
  if (eventType !== "search_document") return redactAuditPayload(value);
  const metadata = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return redactAuditPayload(Object.fromEntries(Object.entries(metadata).filter(([key, item]) =>
    (["documentId", "versionId", "projectRole"].includes(key) && typeof item === "string") ||
    (["limit", "resultCount"].includes(key) && Number.isSafeInteger(item))
  )));
}

export function redactAuditPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditPayload(item));
  }

  if (!value || typeof value !== "object") {
    if (typeof value === "string" && SECRET_VALUE_PATTERN.test(value)) {
      return REDACTED;
    }
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SECRET_KEY_PATTERN.test(key) ? REDACTED : redactAuditPayload(item)
    ])
  );
}
