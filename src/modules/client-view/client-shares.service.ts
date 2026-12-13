import type { Prisma, PrismaClient } from "@prisma/client";
import type { ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { lockInternalProjectActor } from "../changes/decision-authority.js";
import { AppError } from "../../app/errors.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";
import {
  generateClientShareToken,
  hashToken,
  verifyToken
} from "./client-share-token.js";
import {
  clientShareConfigSchema,
  storedClientShareConfigSchema,
  defaultClientShareConfig,
  type ClientShareConfig
} from "./client-view.schemas.js";

export interface ResolvedShare {
  id: string;
  projectId: string;
  orgId: string;
  name: string;
  tokenPrefix: string;
  status: string;
  expiresAt: Date | null;
  createdAt: Date;
  lastAccessedAt: Date | null;
  config: ClientShareConfig;
  limitations?: string[];
}

function unsupportedFeatures(config?: Partial<ClientShareConfig>) {
  return [
    ...(config?.enableSocrates ? ["Socrates requires signed-in project access."] : []),
    ...(config?.showAcceptedDecisionSummaries ? ["Standalone decision summaries require signed-in project access."] : []),
    ...(config?.showCommunicationEvidence ? ["Communication evidence requires signed-in project access."] : [])
  ];
}

function requireSupportedFeatures(config?: Partial<ClientShareConfig>) {
  const limitations = unsupportedFeatures(config);
  if (limitations.length) throw new AppError(422, limitations.join(" "), "client_share_feature_unavailable");
}

function parseConfig(raw: unknown): ClientShareConfig {
  const parsed = storedClientShareConfigSchema.safeParse(raw);
  if (!parsed.success) throw new AppError(404, "Client share not found", "client_share_not_found");
  return parsed.data;
}

function toPublicShare(share: {
  id: string;
  projectId: string;
  orgId: string;
  name: string;
  tokenPrefix: string;
  status: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  lastAccessedAt: Date | null;
  configJson: unknown;
  createdBy: string;
}): ResolvedShare {
  // Keep damaged grants visible to a manager for revocation. A token
  // reader must pass strict parsing before reaching this projection.
  const stored = storedClientShareConfigSchema.safeParse(share.configJson);
  const config = stored.success ? stored.data : {
    ...defaultClientShareConfig, showDocuments: false, showPreview: false, showGraph: false, showBrain: false
  };
  const limitations = stored.success ? unsupportedFeatures(config) : ["Invalid stored policy. Revoke this share and create a new one."];
  return {
    id: share.id,
    projectId: share.projectId,
    orgId: share.orgId,
    name: share.name,
    tokenPrefix: share.tokenPrefix,
    status: share.status,
    expiresAt: share.expiresAt,
    createdAt: share.createdAt,
    lastAccessedAt: share.lastAccessedAt,
    config, ...(limitations.length ? { limitations } : {})
  };
}

export class ClientSharesService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly tokenSecret: string,
    private readonly appBaseUrl: string
  ) {}

  private async write<T>(
    projectId: string, actor: string, expected: ActiveProjectAuthorization | undefined,
    operation: (tx: Prisma.TransactionClient, orgId: string) => Promise<T>
  ) {
    const member = await this.projectService.ensureProjectManager(projectId, actor);
    const { orgId } = member.project;
    if (expected && (!expected.isActive || expected.userId !== actor || expected.projectId !== projectId ||
        expected.id !== member.id || expected.projectRole !== "manager" ||
        expected.canApproveTruthChanges !== member.canApproveTruthChanges)) {
      throw new AppError(403, "Manager access changed", "manager_access_required");
    }
    return this.prisma.$transaction(async tx => {
      const output = await operation(tx, orgId);
      // An update, rotation or its audit may wait behind another writer.
      // Recheck the exact active manager and signed session at commit.
      const grant = await lockInternalProjectActor(tx, projectId, orgId, actor);
      if (grant.id !== member.id || grant.projectRole !== "manager" ||
          grant.canApproveTruthChanges !== member.canApproveTruthChanges) {
        throw new AppError(403, "Manager access changed", "manager_access_required");
      }
      return output;
    }, { isolationLevel: "ReadCommitted" });
  }

  private async lockShare(tx: Prisma.TransactionClient, projectId: string, orgId: string, shareId: string) {
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM project_client_shares
      WHERE id = ${shareId}::uuid AND project_id = ${projectId}::uuid AND org_id = ${orgId}::uuid FOR UPDATE`;
    if (!row) throw new AppError(404, "Client share not found", "client_share_not_found");
    return tx.projectClientShare.findFirstOrThrow({ where: { id: shareId, projectId, orgId } });
  }

  async listShares(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectManager(projectId, actorUserId);
    const shares = await this.prisma.projectClientShare.findMany({
      where: { projectId, orgId: member.project.orgId },
      orderBy: { createdAt: "desc" }
    });
    return shares.map(toPublicShare);
  }

  async createShare(
    projectId: string,
    actorUserId: string,
    input: { name: string; expiresAt?: string; config?: Partial<ClientShareConfig> },
    expected?: ActiveProjectAuthorization
  ) {
    return this.write(projectId, actorUserId, expected, async (tx, orgId) => {
      const { rawToken, tokenHash, tokenPrefix } = generateClientShareToken(this.tokenSecret);
      requireSupportedFeatures(input.config);
      const config: ClientShareConfig = clientShareConfigSchema.parse({
        ...defaultClientShareConfig,
        ...(input.config ?? {})
      });

      const share = await tx.projectClientShare.create({
        data: {
          projectId,
          orgId,
          name: input.name,
          tokenHash,
          tokenPrefix,
          status: "active",
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
          createdBy: actorUserId,
          configJson: config
        }
      });

      await this.auditService.recordWithClient(tx, {
        orgId,
        projectId,
        actorUserId,
        eventType: "client_share_created",
        entityType: "project_client_share",
        entityId: share.id,
        payload: { name: share.name, tokenPrefix: share.tokenPrefix }
      });

      const clientUrl = `${this.appBaseUrl}/client/${rawToken}`;

      return {
        share: toPublicShare(share),
        // rawToken returned ONCE — caller must not log or store it
        token: rawToken,
        clientUrl
      };
    });
  }

  async getShare(projectId: string, shareId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectManager(projectId, actorUserId);
    const share = await this.prisma.projectClientShare.findFirst({
      where: { id: shareId, projectId, orgId: member.project.orgId }
    });
    if (!share) throw new AppError(404, "Client share not found", "client_share_not_found");
    return toPublicShare(share);
  }

  async updateShare(
    projectId: string,
    shareId: string,
    actorUserId: string,
    input: { name?: string; expiresAt?: string | null; config?: Partial<ClientShareConfig> },
    expected?: ActiveProjectAuthorization
  ) {
    return this.write(projectId, actorUserId, expected, async (tx, orgId) => {
      const share = await this.lockShare(tx, projectId, orgId, shareId);

      requireSupportedFeatures(input.config);
      const existingConfig = parseConfig(share.configJson);
      const newConfig = input.config
        ? clientShareConfigSchema.parse({ ...existingConfig, ...input.config })
        : existingConfig;

      const updated = await tx.projectClientShare.update({
        where: { id: shareId },
        data: {
          name: input.name ?? share.name,
          expiresAt: input.expiresAt !== undefined ? (input.expiresAt ? new Date(input.expiresAt) : null) : share.expiresAt,
          configJson: newConfig
        }
      });

      await this.auditService.recordWithClient(tx, {
        orgId,
        projectId,
        actorUserId,
        eventType: "client_share_updated",
        entityType: "project_client_share",
        entityId: shareId,
        payload: { name: updated.name }
      });

      return toPublicShare(updated);
    });
  }

  async rotateToken(projectId: string, shareId: string, actorUserId: string, expected?: ActiveProjectAuthorization) {
    return this.write(projectId, actorUserId, expected, async (tx, orgId) => {
      const share = await this.lockShare(tx, projectId, orgId, shareId);

      parseConfig(share.configJson);
      if (share.status !== "active" || share.revokedAt || share.revokedBy ||
          (share.expiresAt && share.expiresAt.getTime() <= Date.now())) {
        throw new AppError(410, "Client share is inactive", "client_share_inactive");
      }
      const { rawToken, tokenHash, tokenPrefix } = generateClientShareToken(this.tokenSecret);
      const updated = await tx.projectClientShare.update({
        where: { id: shareId },
        data: { tokenHash, tokenPrefix }
      });

      await this.auditService.recordWithClient(tx, {
        orgId,
        projectId,
        actorUserId,
        eventType: "client_share_rotated",
        entityType: "project_client_share",
        entityId: shareId,
        payload: { tokenPrefix }
      });

      const clientUrl = `${this.appBaseUrl}/client/${rawToken}`;
      return {
        share: toPublicShare(updated),
        token: rawToken,
        clientUrl
      };
    });
  }

  async revokeShare(projectId: string, shareId: string, actorUserId: string, expected?: ActiveProjectAuthorization) {
    return this.write(projectId, actorUserId, expected, async (tx, orgId) => {
      await this.lockShare(tx, projectId, orgId, shareId);

      const updated = await tx.projectClientShare.update({
        where: { id: shareId },
        data: { status: "revoked", revokedAt: new Date(), revokedBy: actorUserId }
      });

      await this.auditService.recordWithClient(tx, {
        orgId,
        projectId,
        actorUserId,
        eventType: "client_share_revoked",
        entityType: "project_client_share",
        entityId: shareId,
        payload: { revokedBy: actorUserId }
      });

      return toPublicShare(updated);
    });
  }

  async resolveShareByToken(rawToken: string): Promise<{
    share: ResolvedShare & { tokenHash: string };
    project: { id: string; orgId: string; name: string; description: string | null; previewUrl: string | null; status: string };
  }> {
    const computed = hashToken(rawToken, this.tokenSecret);

    const share = await this.prisma.projectClientShare.findUnique({
      where: { tokenHash: computed },
      include: { project: true }
    });

    if (!share) {
      throw new AppError(404, "Client share not found", "client_share_not_found");
    }

    // Constant-time verification (defense-in-depth on top of indexed lookup)
    if (!verifyToken(rawToken, share.tokenHash, this.tokenSecret)) {
      throw new AppError(404, "Client share not found", "client_share_not_found");
    }

    if (share.projectId !== share.project.id || share.orgId !== share.project.orgId ||
        !["active", "paused"].includes(share.project.status)) {
      throw new AppError(404, "Client share not found", "client_share_not_found");
    }
    if (share.status === "revoked" || share.revokedAt || share.revokedBy) {
      throw new AppError(410, "Client share has been revoked", "client_share_revoked");
    }

    if (share.status !== "active" || (share.expiresAt && share.expiresAt.getTime() <= Date.now())) {
      throw new AppError(410, "Client share has expired", "client_share_expired");
    }
    parseConfig(share.configJson);
    const visible = toPublicShare(share);
    // This audit records a successful token lookup. Release of any project
    // data additionally requires both snapshots in client-share-read.ts.
    await this.prisma.$transaction(async tx => {
      const access = await tx.projectClientShare.updateMany({
        where: { id: share.id, orgId: share.orgId, projectId: share.projectId,
          tokenHash: computed, status: "active", revokedAt: null, revokedBy: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        data: { lastAccessedAt: new Date() }
      });
      if (access.count !== 1) throw new AppError(404, "Client share not found", "client_share_not_found");
      await this.auditService.recordWithClient(tx, {
        orgId: share.orgId, projectId: share.projectId, actorUserId: null,
        eventType: "client_share_accessed", entityType: "project_client_share", entityId: share.id, payload: {}
      });
    });

    return {
      share: { ...visible, tokenHash: share.tokenHash },
      project: {
        id: share.project.id,
        orgId: share.project.orgId,
        name: share.project.name,
        description: share.project.description ?? null,
        previewUrl: share.project.previewUrl ?? null,
        status: share.project.status
      }
    };
  }
}
