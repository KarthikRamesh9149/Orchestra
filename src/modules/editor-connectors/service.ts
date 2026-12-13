import { reconcileEditorRevocations, revokeEditorGrants } from "../audit/grant-revocation.js";
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient, ProjectEditorConnector } from "@prisma/client";
import type { AppEnv } from "../../config/env.js";
import { AppError } from "../../app/errors.js";
import { withAiDispatch } from "../../lib/ai/dispatch.js";
import { AuditService } from "../audit/service.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { assertTeamAccess } from "../projects/membership-authority.js";
import { ProjectService } from "../projects/service.js";
import { SocratesService } from "../socrates/service.js";

const VSCODE_SCOPES = ["project_memory:read", "socrates:ask"] as const;
const permitsProjectMemory = (scopes: unknown) =>
  Array.isArray(scopes) && VSCODE_SCOPES.every(scope => scopes.includes(scope));

function rejectMissingGrant(error: unknown): never {
  if (typeof error === "object" && error && "code" in error && error.code === "P2025") {
    throw new AppError(401, "VS Code connector grant is no longer valid", "vscode_grant_changed");
  }
  throw error;
}

export class EditorConnectorService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: AppEnv,
    private readonly projectService: ProjectService,
    private readonly socratesService: SocratesService,
    private readonly auditService: AuditService
  ) {}

  async createVsCodePairing(projectId: string, actorUserId: string, label?: string) {
    await this.ensureEditorAccess(projectId, actorUserId);
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { id: true, orgId: true, name: true }
    });
    const pairingCode = this.createPairingCode();
    const expiresAt = new Date(Date.now() + this.env.VSCODE_PAIRING_CODE_TTL_SECONDS * 1000);
    // No code may survive a failed audit. Recheck the issuing account and
    // signed session after any wait on the connector or audit store.
    const connector = await this.prisma.$transaction(async tx => {
      const connector = await tx.projectEditorConnector.create({
        data: {
          orgId: project.orgId,
          projectId,
          userId: actorUserId,
          connectorType: "vscode",
          label: label?.trim() || "VS Code",
          pairingCodeHash: this.hashSecret(pairingCode),
          status: "pairing_pending",
          scopesJson: [...VSCODE_SCOPES],
          expiresAt,
          metadataJson: {
            projectName: project.name,
            beta: true
          }
        }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "vscode_pairing_created",
        entityType: "project_editor_connector",
        entityId: connector.id,
        payload: { status: "pairing_pending", expiresAt: expiresAt.toISOString(), scopes: VSCODE_SCOPES }
      });
      await this.requireActiveGrantMember(tx, projectId, actorUserId, project.orgId);
      if (currentAuthenticatedRequest()) await assertTeamAccess(tx, projectId, actorUserId, "internal");
      if (expiresAt <= new Date()) throw new AppError(410, "Pairing code expired", "vscode_pairing_expired");
      return connector;
    }, { isolationLevel: "ReadCommitted" });
    return this.toPublicConnector(connector, { pairingCode });
  }

  async getVsCodeStatus(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    await reconcileEditorRevocations(this.prisma, { projectId, orgId: member.project.orgId, userId: actorUserId });
    await this.expireStalePairings(projectId);
    const connectors = await this.prisma.projectEditorConnector.findMany({
      where: {
        projectId,
        userId: actorUserId,
        connectorType: "vscode"
      },
      orderBy: { createdAt: "desc" },
      take: 10
    });
    if (currentAuthenticatedRequest()) await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    return {
      connectors: connectors.map((connector) => this.toPublicConnector(connector)),
      scopes: [...VSCODE_SCOPES]
    };
  }

  async exchangeVsCodePairing(input: {
    pairingCode: string;
    extensionVersion?: string;
    deviceLabel?: string;
  }) {
    const pairingCode = input.pairingCode.trim();
    const connector = await this.prisma.projectEditorConnector.findUnique({
      where: { pairingCodeHash: this.hashSecret(pairingCode) },
      include: { project: { select: { id: true, orgId: true, name: true } } }
    });
    if (!connector || connector.connectorType !== "vscode" || connector.revokedAt ||
        connector.orgId !== connector.project.orgId || !permitsProjectMemory(connector.scopesJson)) {
      throw new AppError(401, "Invalid pairing code", "vscode_pairing_invalid");
    }
    if (connector.status !== "pairing_pending" || !connector.expiresAt || connector.expiresAt <= new Date()) {
      await this.prisma.projectEditorConnector.updateMany({
        where: { id: connector.id, status: "pairing_pending", pairingCodeHash: connector.pairingCodeHash },
        data: { status: "expired", pairingCodeHash: null }
      });
      throw new AppError(410, "Pairing code expired", "vscode_pairing_expired");
    }

    await this.ensureEditorAccess(connector.projectId, connector.userId, connector.orgId);
    const token = `orch_vscode_${randomBytes(32).toString("base64url")}`;
    const tokenPrefix = token.slice(0, 18);
    const expiresAt = new Date(Date.now() + this.env.VSCODE_CONNECTOR_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
    // Consume the grant conditionally. A concurrent exchange or revocation
    // must not replace an already-issued token.
    const updated = await this.updateCurrentGrant(connector, {
      pairingCodeHash: this.hashSecret(pairingCode), status: "pairing_pending"
    }, {
      pairingCodeHash: null,
      tokenHash: this.hashSecret(token),
      tokenPrefix,
      status: "connected",
      expiresAt,
      lastUsedAt: new Date(),
      metadataJson: {
        ...(typeof connector.metadataJson === "object" && connector.metadataJson ? connector.metadataJson : {}),
        extensionVersion: input.extensionVersion ?? null,
        deviceLabel: input.deviceLabel ?? null
      }
    });
    return {
      connector: this.toPublicConnector(updated),
      token,
      project: connector.project,
      scopes: [...VSCODE_SCOPES],
      webAppBaseUrl: this.env.FRONTEND_BASE_URL ?? this.env.APP_BASE_URL
    };
  }

  async revokeVsCodeConnector(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    return revokeEditorGrants(this.prisma, { projectId, orgId: member.project.orgId, userId: actorUserId });
  }

  async revokeVsCodeConnectorToken(authorization: string | undefined) {
    const principal = await this.authenticateVsCodeToken(authorization, "revoke");
    return revokeEditorGrants(this.prisma, principal, principal);
  }

  async askSocratesWithVsCodeToken(
    authorization: string | undefined,
    question: string,
    selectedText?: string,
    ideContext?: string
  ) {
    const principal = await this.authenticateVsCodeToken(authorization);
    const temporaryIdeContext = [
      selectedText?.trim() ? `Selected editor text:\n${selectedText.trim()}` : "",
      ideContext?.trim() ? ideContext.trim() : ""
    ].filter(Boolean).join("\n\n").slice(0, 20000);
    // Re-read the original credential and both memberships together at each
    // transport attempt. A retry or a wait for the limiter can outlive a grant.
    const checkGrant = async () => {
      const { userId, orgId, projectId, connectorId, tokenPrefix, tokenHash } = principal;
      const live = await this.prisma.projectEditorConnector.findFirst({
        where: {
          id: connectorId, userId, projectId, orgId, tokenPrefix, tokenHash,
          status: "connected", connectorType: "vscode", revokedAt: null,
          project: { orgId, status: "active", members: { some: {
            userId, isActive: true, projectRole: { not: "client" }, user: { isActive: true }
          } } },
          organization: { memberships: { some: { userId, isActive: true, workspaceRoleDefault: { not: "client" } } } }
        },
        select: { expiresAt: true, scopesJson: true }
      });
      if (!live?.expiresAt || live.expiresAt <= new Date() || !permitsProjectMemory(live.scopesJson)) {
        throw new AppError(401, "VS Code connector changed during the request", "vscode_grant_changed");
      }
    };
    const answer = await withAiDispatch(checkGrant, () => this.socratesService.askBetaProjectMemory({
      projectId: principal.projectId,
      actorUserId: principal.userId,
      content: question,
      source: "vscode",
      ideContext: temporaryIdeContext || undefined,
      beforeDelivery: async citationCount => {
        await this.auditService.record({
          orgId: principal.orgId,
          projectId: principal.projectId,
          actorUserId: principal.userId,
          eventType: "vscode_socrates_asked",
          entityType: "project_editor_connector",
          entityId: principal.connectorId,
          payload: {
            tokenPrefix: principal.tokenPrefix,
            citationCount,
            selectedTextProvided: Boolean(selectedText?.trim()),
            ideContextProvided: Boolean(ideContext?.trim()),
            ideContextChars: temporaryIdeContext.length
          }
        });
        await checkGrant();
      }
    }));
    await checkGrant();
    if (!temporaryIdeContext) return answer;

    // Only provider-authored prose can repeat a selection. Keep genuine project
    // citations and references to identifiers, but omit verbatim editor blocks.
    const visible = temporaryIdeContext.slice(0, 12000);
    const body = visible.split(/(?:^|\n)(?:Selected editor text|Active editor (?:selection|visible\/current) text):\r?\n/).at(-1);
    const blocks = [visible, selectedText, ideContext, body].map(value => value?.trim()).filter(Boolean);
    const omitSelection = (value: string) => {
      for (const block of blocks) {
        if (!block) continue;
        if (value.trim() === block) return "[Editor excerpt omitted]";
        if (!/^\p{ID_Start}\p{ID_Continue}*$/u.test(block)) {
          value = value.replaceAll(block, "[Editor excerpt omitted]");
        }
      }
      return value;
    };
    return { ...answer, answer_md: omitSelection(answer.answer_md), limitations: answer.limitations.map(omitSelection) };
  }

  private async ensureEditorAccess(projectId: string, actor: string, expectedOrg?: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actor);
    if (member.projectRole === "client" || (expectedOrg && member.project.orgId !== expectedOrg)) {
      throw new AppError(403, "VS Code project memory requires an internal project role", "vscode_internal_access_required");
    }
  }

  private async authenticateVsCodeToken(authorization: string | undefined, use: "ask" | "revoke" = "ask") {
    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (!token) {
      throw new AppError(401, "VS Code connector token required", "vscode_token_required");
    }
    const tokenPrefix = token.slice(0, 18);
    const connector = await this.prisma.projectEditorConnector.findFirst({
      where: {
        connectorType: "vscode",
        tokenPrefix,
        tokenHash: this.hashSecret(token),
        status: "connected"
      }
    });
    if (!connector || connector.status !== "connected" || connector.revokedAt) {
      throw new AppError(401, "VS Code connector token denied", "vscode_token_denied");
    }
    if (!connector.expiresAt || connector.expiresAt <= new Date()) {
      // An expiry race cannot erase the status used to replay a revocation.
      await this.prisma.projectEditorConnector.updateMany({
        where: { id: connector.id, status: "connected", revokedAt: null, tokenHash: this.hashSecret(token),
          expiresAt: connector.expiresAt },
        data: { status: "expired", tokenHash: null }
      });
      throw new AppError(401, "VS Code connector token expired", "vscode_token_expired");
    }
    if (use !== "revoke") {
      if (!permitsProjectMemory(connector.scopesJson)) {
        throw new AppError(403, "VS Code connector scope denied", "vscode_scope_denied");
      }
      await this.ensureEditorAccess(connector.projectId, connector.userId, connector.orgId);
    }
    if (use === "ask") {
      await this.updateCurrentGrant(connector, {
        status: "connected", tokenHash: this.hashSecret(token), tokenPrefix
      }, { lastUsedAt: new Date() });
    }
    return {
      connectorId: connector.id,
      orgId: connector.orgId,
      projectId: connector.projectId,
      userId: connector.userId,
      tokenHash: this.hashSecret(token),
      tokenPrefix
    };
  }

  private async requireActiveGrantMember(
    db: Prisma.TransactionClient, projectId: string, userId: string, orgId: string
  ) {
    const member = await db.projectMember.findFirst({
      where: {
        projectId, userId, isActive: true, projectRole: { not: "client" }, user: { isActive: true },
        project: { orgId, status: "active", organization: { memberships: { some: {
          userId, isActive: true, workspaceRoleDefault: { not: "client" }
        } } } }
      }, select: { id: true }
    });
    if (!member) {
      throw new AppError(403, "VS Code project access changed", "vscode_internal_access_required");
    }
  }

  private async updateCurrentGrant(
    connector: ProjectEditorConnector,
    grant: { status: "pairing_pending"; pairingCodeHash: string } | { status: "connected"; tokenHash: string; tokenPrefix: string },
    data: Prisma.ProjectEditorConnectorUpdateInput
  ) {
    if (!Array.isArray(connector.scopesJson) || !connector.expiresAt) {
      throw new AppError(401, "VS Code connector grant is no longer valid", "vscode_grant_changed");
    }
    const scopes = connector.scopesJson;
    const expiry = connector.expiresAt;
    return this.prisma.$transaction(async tx => {
      const updated = await tx.projectEditorConnector.update({
        where: {
          ...grant, id: connector.id, connectorType: "vscode", orgId: connector.orgId,
          projectId: connector.projectId, userId: connector.userId, revokedAt: null,
          scopesJson: { equals: scopes }, expiresAt: { equals: expiry, gt: new Date() }
        }, data
      }).catch(rejectMissingGrant);
      if (grant.status === "pairing_pending") {
        // If the receipt fails, leave the original code unconsumed. A
        // competing exchange still has to win the conditional row update.
        if (!updated.expiresAt || updated.expiresAt <= new Date()) {
          throw new AppError(401, "VS Code grant expired", "vscode_grant_changed");
        }
        await this.auditService.recordWithClient(tx, {
          orgId: connector.orgId,
          projectId: connector.projectId,
          actorUserId: connector.userId,
          eventType: "vscode_pairing_exchanged",
          entityType: "project_editor_connector",
          entityId: connector.id,
          payload: { tokenPrefix: updated.tokenPrefix, scopes: VSCODE_SCOPES, expiresAt: updated.expiresAt.toISOString() }
        });
      }
      // A grant update can wait on another writer. Check membership on a
      // new statement after acquiring that row, before issuance or AI dispatch.
      await this.requireActiveGrantMember(tx, connector.projectId, connector.userId, connector.orgId);
      const now = new Date();
      if (expiry <= now || !updated.expiresAt || updated.expiresAt <= now) {
        throw new AppError(401, "VS Code grant expired", "vscode_grant_changed");
      }
      return updated;
    }, { isolationLevel: "ReadCommitted" });
  }

  private async expireStalePairings(projectId: string) {
    await this.prisma.projectEditorConnector.updateMany({
      where: {
        projectId,
        connectorType: "vscode",
        status: "pairing_pending",
        expiresAt: { lt: new Date() }
      },
      data: {
        status: "expired",
        pairingCodeHash: null
      }
    });
  }

  private createPairingCode() {
    return `ORCH-${randomBytes(3).toString("hex").toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
  }

  private hashSecret(secret: string) {
    const pepper = this.env.VSCODE_CONNECTOR_TOKEN_SECRET ?? this.env.JWT_ACCESS_SECRET;
    return createHash("sha256").update(`${pepper}:${secret}`).digest("hex");
  }

  private toPublicConnector(connector: {
    id: string;
    connectorType: string;
    label: string;
    tokenPrefix: string | null;
    status: string;
    scopesJson: unknown;
    createdAt: Date;
    expiresAt: Date | null;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
  }, extra?: { pairingCode?: string }) {
    return {
      id: connector.id,
      connectorType: connector.connectorType,
      label: connector.label,
      tokenPrefix: connector.tokenPrefix,
      status: connector.status,
      scopes: Array.isArray(connector.scopesJson) ? connector.scopesJson : [...VSCODE_SCOPES],
      createdAt: connector.createdAt.toISOString(),
      expiresAt: connector.expiresAt?.toISOString() ?? null,
      lastUsedAt: connector.lastUsedAt?.toISOString() ?? null,
      revokedAt: connector.revokedAt?.toISOString() ?? null,
      pairingCode: extra?.pairingCode
    };
  }
}
