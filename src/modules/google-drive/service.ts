import { diagnosticMessage } from "../../lib/jobs/provider-diagnostics.js";
import crypto from "node:crypto";
import {
  Prisma,
  type PrismaClient,
  type ProjectDriveAccessMode,
  type ProjectDriveConnection,
  type ProjectDriveFile,
  type ProjectDriveFileIndexStatus,
  type ProjectDriveRootType,
  type ProjectDriveSyncRun,
  type ProjectDriveSyncStatus,
  type ProjectDriveSyncType
} from "@prisma/client";
import type { InputJsonValue } from "@prisma/client/runtime/library";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { CredentialVault } from "../../lib/communications/credential-vault.js";
import {
  isProviderReleaseValidated,
  PROVIDER_RELEASE_VALIDATION_REASON
} from "../../lib/integrations/provider-release.js";
import { JobNames, type JobDispatcher } from "../../lib/jobs/types.js";
import type { AuditService } from "../audit/service.js";
import { connectorDocumentId, type DocumentService } from "../documents/service.js";
import { isWorkerFacade, withCommittedWorkerRead } from "../../lib/jobs/committed-read.js";
import { canReadDriveFile, driveConnectionSelect } from "../../lib/retrieval/source-access.js";
import type { ProjectService } from "../projects/service.js";
import { assertProjectOpsReadable } from "../project-ops/authz.js";
import { currentAuthenticatedRequest, withAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { assertTeamAccess } from "../projects/membership-authority.js";
import { lockInternalProjectActor } from "../changes/decision-authority.js";

type DriveManager = Pick<Awaited<ReturnType<ProjectService["ensureProjectManager"]>>, "id" | "project">;
type DriveSelection = {
  rootType: ProjectDriveRootType;
  googleDriveId?: string | null;
  googleFileId?: string | null;
  name: string;
  selected: boolean;
  includeChildren: boolean;
};

function selectionKey(root: DriveSelection) {
  return JSON.stringify([root.rootType, root.googleDriveId ?? null, root.googleFileId ?? null, root.includeChildren, root.name]);
}

// A queued request carries a fingerprint of its original authorization,
// never the credential reference. A reconnect creates a fresh connection
// or grant. A retry also gets a fresh attempt ID on both mutable rows.
function grantIdentity(c: ProjectDriveConnection) {
  return { id: c.id, projectId: c.projectId, orgId: c.orgId, connectedByUserId: c.connectedByUserId,
    provider: "google_drive", accessMode: c.accessMode, credentialRef: c.credentialRef,
    googleAccountSub: c.googleAccountSub, connectedAt: c.connectedAt, disconnectedAt: null };
}

function hasHostedGrant(c: ProjectDriveConnection) {
  return c.provider === "google_drive" && Boolean(c.credentialRef?.trim()) && c.connectedAt != null &&
    c.disconnectedAt == null && ["connected", "syncing", "error"].includes(c.status) &&
    readRecord(c.metadataJson).desktop !== true;
}

function grantFingerprint(c: ProjectDriveConnection) {
  if (!hasHostedGrant(c)) throw supersededDriveRun();
  // Preserve legacy queued runs until the first actual scope replacement.
  const scopeRevision = readString(readRecord(c.metadataJson).scopeRevision);
  return crypto.createHash("sha256").update(JSON.stringify({ ...grantIdentity(c), scopeRevision })).digest("hex");
}

function supersededDriveRun() {
  return new AppError(409, "Drive access or the sync request changed. Check the connection before retrying.", "google_drive_sync_superseded");
}

// A native import has no hosted credential. A disconnected OAuth row
// still marks a replacement, even after its vault reference is removed.
const hostedAuthorization = {
  OR: [{ credentialRef: { not: null } }, { metadataJson: { path: ["oauthConnectedAt"], not: Prisma.AnyNull } }]
} satisfies Prisma.ProjectDriveConnectionWhereInput;

function currentGrant(c: ProjectDriveConnection, checkAttempt = true): Prisma.ProjectDriveConnectionWhereUniqueInput {
  const attempt = checkAttempt && readRecord(c.metadataJson).syncAttempt;
  return { ...grantIdentity(c), status: { in: ["connected", "syncing"] },
    ...(typeof attempt === "string" ? { metadataJson: { path: ["syncAttempt"], equals: attempt } } : {}),
    // OAuth creates a new row. An older worker cannot promote its
    // connection after a newer account has completed authorization.
    ...(c.connectedAt ? { project: { driveConnections: { none: {
      provider: "google_drive", id: { not: c.id }, connectedAt: { gt: c.connectedAt },
      ...hostedAuthorization
    } } } } : {})
  };
}

// Serialize the short local vault publication with disconnect. Never hold
// this lock across a Google request. The WHERE check runs after locking.
async function lockGrant(tx: Prisma.TransactionClient, where: Prisma.ProjectDriveConnectionWhereUniqueInput) {
  await tx.$queryRaw`SELECT id FROM project_drive_connections WHERE id = ${where.id}::uuid FOR UPDATE`;
  if (!await tx.projectDriveConnection.findFirst({ where, select: { id: true } })) throw supersededDriveRun();
}

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_OAUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_DRIVE_BASE_URL = "https://www.googleapis.com/drive/v3";
const FRESH_SYNC_WINDOW_MS = 2 * 60 * 1000;
const DEFAULT_ALLOWED_MIME_TYPES = [
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.spreadsheet",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/vnd.ms-excel"
];
const GOOGLE_WORKSPACE_MIME_TYPES = new Set([
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.spreadsheet"
]);
const GOOGLE_DRIVE_FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";

type Actor = { userId: string; orgId: string };

type StoredDriveCredential = {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string | null;
  email?: string | null;
  sub?: string | null;
  scopes?: string[];
};

type OAuthStatePayload = {
  connectionId: string;
  nonce: string;
  sig: string;
};

type GoogleDriveFileMetadata = {
  id: string;
  name?: string;
  mimeType?: string;
  webViewLink?: string;
  iconLink?: string;
  owners?: Array<{ displayName?: string; emailAddress?: string }>;
  lastModifyingUser?: { displayName?: string; emailAddress?: string };
  createdTime?: string;
  modifiedTime?: string;
  version?: string;
  md5Checksum?: string;
  size?: string;
  trashed?: boolean;
  driveId?: string;
  parents?: string[];
};

type GoogleFilesPage = {
  files?: GoogleDriveFileMetadata[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
};

type GoogleChangesPage = {
  changes?: Array<{
    fileId?: string;
    removed?: boolean;
    file?: GoogleDriveFileMetadata;
  }>;
  nextPageToken?: string;
  newStartPageToken?: string;
};

type SyncCounters = {
  filesScanned: number;
  filesDownloaded: number;
  filesIndexed: number;
  filesSkipped: number;
  filesFailed: number;
};

export class GoogleDriveService {
  private readonly credentialVault: CredentialVault;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: AppEnv,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly jobs: JobDispatcher,
    private readonly documentService: DocumentService,
    credentialVault?: CredentialVault
  ) {
    this.credentialVault = credentialVault ?? new CredentialVault(env);
  }

  async getStatus(projectId: string, actorUserId: string) {
    await this.ensureReadableProject(projectId, actorUserId);
    const connection = await this.findLatestConnection(projectId);
    const result = await this.connectionStatus(this.prisma, connection,
      connection ? await this.credentialMissingForConnection(connection) : false);
    const live = await this.findLatestConnection(projectId);
    if (live?.id !== connection?.id || live?.status !== connection?.status ||
        live?.updatedAt.getTime() !== connection?.updatedAt.getTime()) throw supersededDriveRun();
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    return result;
  }

  private async connectionStatus(db: Prisma.TransactionClient, connection: ProjectDriveConnection | null,
    credentialMissing: boolean) {
    const enabled = this.isEnabled();
    const configured = enabled && this.isOAuthConfigured();
    const releaseValidated = isProviderReleaseValidated(this.env, "google_drive");
    const [latestSyncRun, selectedRootCount, fileCounts] = connection
      ? await Promise.all([
          db.projectDriveSyncRun.findFirst({ where: { connectionId: connection.id }, orderBy: [{ createdAt: "desc" }] }),
          this.countSelectedExplicitRoots(connection.id, db),
          db.projectDriveFile.groupBy({
            by: ["indexStatus"],
            where: { projectId: connection.projectId, connectionId: connection.id },
            _count: true
          })
        ])
      : [null, 0, [] as Array<{ indexStatus: ProjectDriveFileIndexStatus; _count: number }>];
    const effectiveStatus = this.effectiveConnectionStatus(connection, latestSyncRun, credentialMissing);

    return {
      state: !enabled || !configured
        ? "not_configured"
        : !connection || effectiveStatus === "disconnected"
          ? "not_connected"
          : effectiveStatus,
      enabled,
      configured,
      releaseValidated,
      canConnect: configured && releaseValidated,
      canSync: configured && releaseValidated && Boolean(connection && hasHostedGrant(connection) && !credentialMissing),
      connected: Boolean(connection && hasHostedGrant(connection) && !credentialMissing),
      connection: connection ? this.toConnectionDto(connection, effectiveStatus, credentialMissing ? "Google Drive must be reconnected before syncing." : undefined) : null,
      latestSyncRun: latestSyncRun ? this.toSyncRunDto(latestSyncRun) : null,
      indexedFileCount: countStatus(fileCounts, "indexed"),
      skippedFileCount: countStatus(fileCounts, "skipped") + countStatus(fileCounts, "unsupported"),
      failedFileCount: countStatus(fileCounts, "failed"),
      webhooksEnabled: this.webhooksAvailable(),
      incrementalSyncEnabled: this.env.GOOGLE_DRIVE_INCREMENTAL_SYNC_ENABLED !== false,
      writeActionsEnabled: false,
      syncRootSelectionRequired: this.requireExplicitSyncRoots(),
      selectedRootCount,
      limitations: [
        ...this.statusLimitations(configured, connection),
        ...(releaseValidated ? [] : [PROVIDER_RELEASE_VALIDATION_REASON])
      ]
    };
  }

  async initiateConnect(input: {
    projectId: string;
    actorUserId: string;
    accessMode: ProjectDriveAccessMode;
    returnTo?: string;
  }) {
    this.assertReleaseValidated();
    const manager = await this.projectService.ensureProjectManager(input.projectId, input.actorUserId);
    this.assertConfigured();
    this.assertAccessModeAllowed(input.accessMode);
    const { project } = manager;
    const identity = currentAuthenticatedRequest();
    return this.withDriveManager(input.projectId, input.actorUserId, manager, async tx => {
      const nonce = crypto.randomBytes(32).toString("hex");
      const nonceHash = this.hash(nonce);
      const connection = await tx.projectDriveConnection.create({
        data: {
          orgId: project.orgId,
          projectId: input.projectId,
          connectedByUserId: input.actorUserId,
          accessMode: input.accessMode,
          status: "pending_auth",
          metadataJson: {
            pendingNonceHash: nonceHash,
            pendingManagerId: manager.id,
            pendingMembershipId: identity?.organizationMembershipId ?? null,
            pendingSessionId: identity?.sessionId ?? null,
            nonceExpiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
            returnTo: safeReturnTo(input.returnTo)
          } as InputJsonValue
        }
      });

      const raw = `${connection.id}:${nonce}`;
      const sig = crypto.createHmac("sha256", this.env.CONNECTOR_OAUTH_STATE_SECRET).update(raw).digest("hex");
      const state = Buffer.from(JSON.stringify({ connectionId: connection.id, nonce, sig }), "utf8").toString("base64url");
      const redirectUrl = this.buildOAuthUrl(input.accessMode, state);

      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId: input.projectId,
        actorUserId: input.actorUserId,
        eventType: "google_drive.connect_started",
        entityType: "project_drive_connection",
        entityId: connection.id,
        payload: { accessMode: input.accessMode }
      });

      return { connectionId: connection.id, redirectUrl };
    });
  }

  async handleOAuthCallback(input: { code?: string; state?: string }) {
    this.assertReleaseValidated();
    if (!input.code || !input.state) {
      throw new AppError(400, "Missing Google Drive OAuth code or state", "google_drive_oauth_missing");
    }
    const state = this.parseState(input.state);
    const connection = await this.prisma.projectDriveConnection.findFirst({
      where: { id: state.connectionId, status: "pending_auth" }
    });
    if (!connection) {
      throw new AppError(400, "Invalid or expired Google Drive OAuth state", "google_drive_oauth_invalid_state");
    }
    this.verifyStateAgainstConnection(connection, state);
    // A callback has no request bearer. Bind it to the grant and session
    // that issued this one-time nonce, kept off the URL and public DTO.
    const { pendingManagerId, pendingMembershipId, pendingSessionId } = readRecord(connection.metadataJson);
    if (!readString(pendingManagerId) || (pendingMembershipId !== null && !readString(pendingMembershipId)) ||
        (pendingSessionId !== null && !readString(pendingSessionId))) {
      throw new AppError(400, "Restart Google Drive authorization.", "google_drive_oauth_invalid_state");
    }
    const code = input.code;
    return withAuthenticatedRequest({
      userId: connection.connectedByUserId, orgId: connection.orgId,
      organizationMembershipId: readString(pendingMembershipId), sessionId: readString(pendingSessionId)
    }, () => this.completeOAuth(connection, state, code));
  }

  private async completeOAuth(connection: ProjectDriveConnection, state: OAuthStatePayload, authCode: string) {
    const manager = await this.projectService.ensureProjectManager(connection.projectId, connection.connectedByUserId);
    if (manager.id !== readRecord(connection.metadataJson).pendingManagerId ||
        manager.project.orgId !== connection.orgId) throw supersededDriveRun();
    await assertTeamAccess(this.prisma, connection.projectId, connection.connectedByUserId, "manager");
    // A callback can wait behind an administrator at this claim. Do not
    // spend its code at Google if the original session expired in the queue.
    const claimed = await this.withDriveManager(connection.projectId, connection.connectedByUserId, manager, async tx => {
      const result = await tx.projectDriveConnection.updateMany({
        where: { ...grantIdentity(connection), status: "pending_auth", updatedAt: connection.updatedAt,
          metadataJson: { equals: connection.metadataJson as InputJsonValue } },
        data: { status: "syncing", lastErrorCode: null, lastErrorMessage: null }
      });
      this.verifyStateAgainstConnection(connection, state);
      return result;
    });
    if (claimed.count !== 1) {
      throw new AppError(400, "Google Drive OAuth state is already used", "google_drive_oauth_state_used");
    }

    const pending = {
      ...grantIdentity(connection), status: "syncing" as const, connectedAt: null, credentialRef: null,
      metadataJson: { path: ["pendingNonceHash"], equals: this.hash(state.nonce) }
    };
    let stagedRef: string | undefined;
    let retired: ProjectDriveConnection[];
    let returnTo: string;
    try {
      const token = await this.exchangeCode(authCode);
      await assertTeamAccess(this.prisma, connection.projectId, connection.connectedByUserId, "manager");
      const about = await this.fetchAbout(token.accessToken);
      const requestedScopes = this.scopesForAccessMode(connection.accessMode);
      const scopes = (token.scopes?.length ?? 0) > 0 ? token.scopes! : requestedScopes;
      this.assertGrantedScopesMatchAccessMode(connection.accessMode, scopes);
      returnTo = readString(readRecord(connection.metadataJson)["returnTo"]) ?? "/connectors";
      retired = await this.withDriveManager(connection.projectId, connection.connectedByUserId, manager, async tx => {
        // Two OAuth tabs may complete in reverse order. Serialize local
        // publication by project and compare the original issuance order,
        // independent of later status writes, refreshes or disconnects.
        const latest = await tx.projectDriveConnection.findFirst({
          where: { projectId: connection.projectId, provider: "google_drive",
            OR: [{ id: connection.id }, { connectedAt: { not: null }, ...hostedAuthorization }] },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true }
        });
        if (latest?.id !== connection.id) throw supersededDriveRun();
        await lockGrant(tx, pending);
        const previous = await tx.projectDriveConnection.findMany({ where: {
          id: { not: connection.id }, projectId: connection.projectId, orgId: connection.orgId,
          provider: "google_drive", connectedAt: { not: null }, disconnectedAt: null, credentialRef: { not: null }
        }, orderBy: { id: "asc" } });
        const hosted = previous.filter(row => readRecord(row.metadataJson).desktop !== true);
        for (const row of hosted) {
          await tx.projectDriveConnection.update({
            where: grantIdentity(row),
            data: { status: "disconnected", disconnectedAt: new Date(), credentialRef: null }
          });
          await this.supersedeSyncRuns(tx, row);
          await tx.projectDriveSyncRoot.updateMany({
            where: { connectionId: row.id, orgId: row.orgId, projectId: row.projectId, selected: true },
            data: { selected: false }
          });
        }
        await this.auditService.recordWithClient(tx, {
          orgId: connection.orgId, projectId: connection.projectId, actorUserId: connection.connectedByUserId,
          eventType: "google_drive.connected", entityType: "project_drive_connection", entityId: connection.id,
          payload: { accessMode: connection.accessMode, retiredConnections: hosted.length }
        });
        this.verifyStateAgainstConnection(connection, state);
        await assertTeamAccess(tx, connection.projectId, connection.connectedByUserId, "manager");
        const credential = await this.credentialVault.putCredential({
          provider: "google_drive",
          connectorId: connection.id,
          credential: {
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            expiresAt: token.expiresIn ? new Date(Date.now() + token.expiresIn * 1000).toISOString() : null,
            email: about.email ?? null,
            sub: about.sub ?? null,
            scopes
          }
        });
        stagedRef = credential.ref;
        await tx.projectDriveConnection.update({
          where: pending,
          data: {
            status: "connected",
            googleAccountEmail: about.email ?? null,
            googleAccountSub: about.sub ?? null,
            credentialRef: credential.ref,
            grantedScopesJson: scopes as InputJsonValue,
            connectedAt: new Date(),
            lastErrorCode: null,
            lastErrorMessage: null,
            metadataJson: {
              oauthConnectedAt: new Date().toISOString(),
              returnTo
            } as InputJsonValue
          }
        });
        await tx.projectDriveSyncRoot.create({
          data: {
            orgId: connection.orgId,
            projectId: connection.projectId,
            connectionId: connection.id,
            rootType: connection.accessMode === "full_drive" ? "all_drive" : "selected_file",
            name: connection.accessMode === "full_drive" ? "Manager has not selected Drive sources yet" : "Selected files",
            selected: !this.requireExplicitSyncRoots(),
            includeChildren: true,
            mimeTypeAllowlist: this.allowedMimeTypes(),
            metadataJson: this.requireExplicitSyncRoots()
              ? ({ reason: "explicit_sync_roots_required" } as InputJsonValue)
              : Prisma.DbNull
          }
        });
        return hosted;
      });
    } catch {
      const code = "oauth_callback_failed";
      const cancelled = await this.prisma.projectDriveConnection.updateMany({
        where: pending,
        data: { status: "error", lastErrorCode: code, lastErrorMessage: diagnosticMessage("drive", code),
          metadataJson: Prisma.DbNull }
      });
      // A lost commit acknowledgement can leave a valid connected grant.
      // Only discard the staged credential when the pending claim was ours.
      if (stagedRef && cancelled.count === 1)
        await this.credentialVault.revokeCredential("google_drive", connection.id, stagedRef);
      await this.auditService.record({
        orgId: connection.orgId,
        projectId: connection.projectId,
        actorUserId: connection.connectedByUserId,
        eventType: "google_drive.connect_failed",
        entityType: "project_drive_connection",
        entityId: connection.id,
        payload: { error: code }
      });
      throw new AppError(502, "Google Drive OAuth failed", "google_drive_oauth_failed");
    }
    // Replacement removes the old local credentials. Revoking the shared
    // provider consent here could also invalidate this newly issued grant.
    for (const row of retired)
      await this.credentialVault.revokeCredential("google_drive", row.id, row.credentialRef);
    return { projectId: connection.projectId, connectionId: connection.id, returnTo };
  }

  async listFiles(
    projectId: string,
    actorUserId: string,
    query: {
      status?: ProjectDriveFileIndexStatus;
      mimeType?: string;
      search?: string;
      limit: number;
      cursor?: string;
      includeUnsupported: boolean;
      includeTrashed: boolean;
    }
  ) {
    await this.ensureReadableProject(projectId, actorUserId);
    const cursorDate = query.cursor ? new Date(query.cursor) : null;
    const where: Prisma.ProjectDriveFileWhereInput = {
      projectId,
      ...(query.status ? { indexStatus: query.status } : {}),
      ...(query.mimeType ? { mimeType: query.mimeType } : {}),
      ...(query.includeUnsupported ? {} : { NOT: { indexStatus: "unsupported" } }),
      ...(query.includeTrashed ? {} : { trashed: false }),
      ...(cursorDate && !Number.isNaN(cursorDate.getTime()) ? { updatedAt: { lt: cursorDate } } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: "insensitive" } },
              { ownersSummary: { contains: query.search, mode: "insensitive" } }
            ]
          }
        : {})
    };
    const selectedRoots = await this.selectedSyncRootsForProject(projectId);
    const visible: ProjectDriveFile[] = [];
    let afterId: string | undefined;
    // A whole raw page may come from a retired connection. Only report
    // authorized rows, including when deciding if a next page exists.
    do {
      const rows = await this.prisma.projectDriveFile.findMany({
        where,
        include: { connection: { select: driveConnectionSelect } },
        orderBy: [{ updatedAt: "desc" }, { name: "asc" }, { id: "asc" }],
        ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}),
        take: 100
      });
      for (const row of rows) {
        if (canReadDriveFile(projectId, row, selectedRoots, this.requireExplicitSyncRoots())) visible.push(row);
      }
      afterId = rows.length === 100 ? rows.at(-1)?.id : undefined;
    } while (afterId && visible.length <= query.limit);
    // A root may have been replaced during a slow page read. The extra
    // witness determines hasMore and needs the same current authority.
    const witnesses = visible.slice(0, query.limit + 1);
    if (witnesses.length) {
      const files = await this.prisma.projectDriveFile.findMany({
        where: { projectId, id: { in: witnesses.map(row => row.id) } },
        include: { connection: { select: driveConnectionSelect } }
      });
      const current = new Map(files.map(file => [file.id, file]));
      const roots = await this.selectedSyncRootsForProject(projectId);
      for (const previous of witnesses) {
        const row = current.get(previous.id);
        if (!row || row.connectionId !== previous.connectionId ||
            !canReadDriveFile(projectId, row, roots, this.requireExplicitSyncRoots()) ||
            JSON.stringify(this.toFileDto(row)) !== JSON.stringify(this.toFileDto(previous))) throw supersededDriveRun();
      }
    }
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    const page = visible.slice(0, query.limit);
    const hasMore = visible.length > query.limit;
    return {
      items: page.map(file => this.toFileDto(file)),
      meta: { hasMore, nextCursor: hasMore ? page.at(-1)!.updatedAt.toISOString() : null }
    };
  }

  async listSyncRootCandidates(
    projectId: string,
    actorUserId: string,
    query: {
      search?: string;
      limit: number;
      cursor?: string;
      foldersOnly: boolean;
    }
  ) {
    this.assertReleaseValidated();
    await this.projectService.ensureProjectManager(projectId, actorUserId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const connection = await this.findActiveConnectionOrThrow(projectId);
    await this.assertCredentialAvailable(connection);
    const token = await this.accessTokenForConnection(connection);
    await this.assertCurrentGrant(connection);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const page = await this.listRootCandidatePage(token, query);
    await this.assertCurrentGrant(connection);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const candidates = (page.files ?? []).map((file) => {
      const normalized = normalizeDriveFile(file);
      return {
        googleFileId: normalized.id,
        googleDriveId: normalized.driveId ?? null,
        name: normalized.name,
        mimeType: normalized.mimeType,
        rootType: normalized.mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE ? "folder" : "selected_file",
        includeChildren: normalized.mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE,
        webViewLink: safeUrl(normalized.webViewLink),
        iconLink: safeUrl(normalized.iconLink),
        modifiedTime: normalized.modifiedTime ?? null
      };
    });
    return {
      items: candidates,
      meta: {
        hasMore: Boolean(page.nextPageToken),
        nextCursor: page.nextPageToken ?? null
      }
    };
  }

  // Match the project → connection lock order used by OAuth publication.
  // A manager or session lost during either wait, or during the audit, must
  // roll back the whole operation. Never call Google inside this transaction.
  private async withDriveManager<T>(projectId: string, actorUserId: string, manager: DriveManager,
    change: (tx: Prisma.TransactionClient) => Promise<T>) {
    const { orgId } = manager.project;
    return this.prisma.$transaction(async tx => {
      const [project] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM projects WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
          AND status = 'active' FOR NO KEY UPDATE`;
      if (!project) throw new AppError(403, "Project access denied", "project_access_denied");
      await assertTeamAccess(tx, projectId, actorUserId, "manager");
      const result = await change(tx);
      const grant = await lockInternalProjectActor(tx, projectId, orgId, actorUserId);
      if (grant.id !== manager.id || grant.projectRole !== "manager")
        throw new AppError(403, "Manager access changed. Reload before retrying.", "manager_access_required");
      return result;
    }, { isolationLevel: "ReadCommitted" });
  }

  private async lockManagedConnection(tx: Prisma.TransactionClient, expected: ProjectDriveConnection,
    manager: DriveManager, allowInterrupted = false) {
    if (expected.orgId !== manager.project.orgId) throw supersededDriveRun();
    await tx.$queryRaw`SELECT id FROM project_drive_connections WHERE id = ${expected.id}::uuid FOR UPDATE`;
    // ReadCommitted uses a fresh snapshot here, after any competing write.
    const current = await this.findLatestConnection(expected.projectId, tx);
    if (!current || current.disconnectedAt || current.provider !== "google_drive" ||
        readRecord(current.metadataJson).desktop === true ||
        JSON.stringify(grantIdentity(current)) !== JSON.stringify(grantIdentity(expected)) ||
        !(allowInterrupted ? ["pending_auth", "syncing", "connected", "error", "needs_reauth"].includes(current.status) :
          hasHostedGrant(current) && hasHostedGrant(expected))) throw supersededDriveRun();
    return current;
  }

  async updateSyncRoots(
    projectId: string,
    actorUserId: string,
    input: {
      accessMode?: ProjectDriveAccessMode;
      roots?: DriveSelection[];
    }
  ) {
    const manager = await this.projectService.ensureProjectManager(projectId, actorUserId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const connection = await this.findActiveConnectionOrThrow(projectId);
    if (input.accessMode) this.assertAccessModeAllowed(input.accessMode);
    if (input.accessMode && input.accessMode !== connection.accessMode) {
      throw new AppError(
        409,
        "Changing Google Drive access mode requires reconnecting and granting the matching OAuth scopes",
        "google_drive_access_mode_reconnect_required"
      );
    }
    const desired = input.roots?.filter(root => root.selected);
    if (desired?.some(root => root.rootType === "folder" || root.rootType === "selected_file"
      ? !root.googleFileId?.trim() : this.requireExplicitSyncRoots() || connection.accessMode === "selected_files")) {
      throw new AppError(400, "Choose a specific Drive file or folder.", "google_drive_root_invalid");
    }
    const credentialMissing = await this.credentialMissingForConnection(connection);
    return this.withDriveManager(projectId, actorUserId, manager, async tx => {
      let current = await this.lockManagedConnection(tx, connection, manager);
      if (desired) {
        // Nested files remember their specific selected folder row. Reusing
        // unchanged rows preserves these bindings and makes retries harmless.
        const where = { projectId, connectionId: current.id };
        const remaining = new Map(desired.map(root => [selectionKey(root), root]));
        const existing = await tx.projectDriveSyncRoot.findMany({ where: { ...where, selected: true } });
        const retained = existing.filter(root => remaining.delete(selectionKey(root))).map(root => root.id);
        if (remaining.size || retained.length !== existing.length) {
          if (retained.length !== existing.length || !existing.length) {
            await tx.projectDriveSyncRoot.updateMany({
              where: { ...where, ...(retained.length ? { id: { notIn: retained } } : {}) },
              data: { selected: false }
            });
          }
          for (const root of remaining.values()) {
            await tx.projectDriveSyncRoot.create({
              data: {
                orgId: connection.orgId,
                projectId,
                connectionId: connection.id,
                rootType: root.rootType,
                googleDriveId: root.googleDriveId ?? null,
                googleFileId: root.googleFileId ?? null,
                name: root.name,
                selected: root.selected,
                includeChildren: root.includeChildren,
                mimeTypeAllowlist: this.allowedMimeTypes()
              }
            });
          }
          // An old cursor or in-flight sync may not advance the replacement
          // roots, or continue fetching metadata under a withdrawn selection.
          current = await tx.projectDriveConnection.update({
            where: { id: current.id },
            data: {
              ...(current.status === "syncing" ? { status: "connected" as const } : {}),
              metadataJson: { ...readRecord(current.metadataJson),
                scopeRevision: crypto.randomUUID(), syncAttempt: crypto.randomUUID() } as InputJsonValue
            }
          });
          await this.supersedeSyncRuns(tx, current);
        }
      }
      await this.auditService.recordWithClient(tx, {
        orgId: connection.orgId,
        projectId,
        actorUserId,
        eventType: "google_drive.sync_roots_updated",
        entityType: "project_drive_connection",
        entityId: connection.id,
        payload: { rootCount: input.roots?.length ?? null, accessMode: connection.accessMode }
      });
      return this.connectionStatus(tx, current, credentialMissing);
    });
  }

  async triggerSync(
    projectId: string,
    actorUserId: string,
    input: {
      syncType: "full" | "incremental" | "manual";
      maxFiles?: number;
      dryRun?: boolean;
      forceReindex?: boolean;
    }
  ) {
    this.assertReleaseValidated();
    const manager = await this.projectService.ensureProjectManager(projectId, actorUserId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const connection = await this.findActiveConnectionOrThrow(projectId);
    if (input.dryRun) {
      const selectedRootCount = await this.countSelectedExplicitRoots(connection.id);
      await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
      return {
        dryRun: true,
        connectionId: connection.id,
        syncType: input.syncType,
        maxFiles: this.resolveMaxFiles(input.maxFiles, input.syncType),
        selectedRootCount
      };
    }
    if (this.requireExplicitSyncRoots() && await this.countSelectedExplicitRoots(connection.id) === 0) {
      throw new AppError(
        409,
        "Choose allowed Google Drive files or folders before syncing.",
        "google_drive_sync_roots_required"
      );
    }
    await this.assertCredentialAvailable(connection);
    const syncType: ProjectDriveSyncType = input.syncType === "manual" ? "manual" : input.syncType;
    const run = await this.withDriveManager(projectId, actorUserId, manager, async tx => {
      const current = await this.lockManagedConnection(tx, connection, manager);
      if (grantFingerprint(current) !== grantFingerprint(connection)) throw supersededDriveRun();
      if (this.requireExplicitSyncRoots() && !await this.countSelectedExplicitRoots(current.id, tx))
        throw new AppError(409, "Choose allowed Google Drive files or folders before syncing.", "google_drive_sync_roots_required");
      return tx.projectDriveSyncRun.create({
        data: {
          orgId: connection.orgId,
          projectId,
          connectionId: connection.id,
          startedByUserId: actorUserId,
          syncType,
          status: "queued",
          metadataJson: {
            syncGrant: grantFingerprint(connection),
            maxFiles: this.resolveMaxFiles(input.maxFiles, syncType),
            forceReindex: input.forceReindex === true
          } as InputJsonValue
        }
      });
    });
    await this.jobs.enqueue(
      JobNames.syncGoogleDriveConnection,
      {
        connectionId: connection.id,
        projectId,
        syncType,
        syncRunId: run.id,
        maxFiles: this.resolveMaxFiles(input.maxFiles, syncType),
        forceReindex: input.forceReindex === true
      },
      `google-drive-sync:${connection.id}:${run.id}`
    );
    return this.toSyncRunDto(run);
  }

  async runSyncJob(input: {
    connectionId: string;
    projectId: string;
    syncType: ProjectDriveSyncType;
    syncRunId: string;
    maxFiles?: number;
    forceReindex?: boolean;
  }) {
    this.assertReleaseValidated();
    const run = await this.prisma.projectDriveSyncRun.findUniqueOrThrow({ where: { id: input.syncRunId } });
    if (run.connectionId !== input.connectionId || run.projectId !== input.projectId || run.syncType !== input.syncType)
      throw supersededDriveRun();
    if (run.status === "completed" || run.status === "partial") {
      const { filesScanned, filesDownloaded, filesIndexed, filesSkipped, filesFailed, status } = run;
      return { filesScanned, filesDownloaded, filesIndexed, filesSkipped, filesFailed, status };
    }
    const grant = await this.prisma.projectDriveConnection.findFirstOrThrow({
      where: { id: input.connectionId, projectId: input.projectId, orgId: run.orgId }
    });
    const meta = readRecord(run.metadataJson);
    if (run.errorCode === "sync_superseded" || (run.status === "running" && isFreshDriveSync(run)))
      throw supersededDriveRun();
    const syncAttempt = crypto.randomUUID();
    const identity = { id: run.id, connectionId: grant.id, projectId: grant.projectId, orgId: grant.orgId, syncType: run.syncType };
    const abandon = async (): Promise<never> => {
      if (run.status === "queued" || run.status === "running") {
        await this.prisma.projectDriveSyncRun.updateMany({
          where: { ...identity, status: run.status, updatedAt: run.updatedAt },
          data: { status: "failed", finishedAt: new Date(), errorCode: "sync_superseded", errorMessage: supersededDriveRun().message }
        });
      }
      throw supersededDriveRun();
    };
    if (!hasHostedGrant(grant) || meta.syncGrant !== grantFingerprint(grant)) return abandon();
    const connection = await this.prisma.$transaction(async tx => {
      const claimed = await tx.projectDriveConnection.update({
        where: { ...currentGrant(grant), status: grant.status, updatedAt: grant.updatedAt },
        data: { status: "syncing", lastErrorCode: null, lastErrorMessage: null,
          metadataJson: { ...readRecord(grant.metadataJson), syncAttempt } as InputJsonValue }
      });
      await tx.projectDriveSyncRun.update({
        where: { ...identity, status: run.status, updatedAt: run.updatedAt,
          metadataJson: { path: ["syncGrant"], equals: grantFingerprint(grant) } },
        data: { status: "running", startedAt: new Date(), finishedAt: null, errorCode: null, errorMessage: null,
          metadataJson: { ...meta, syncAttempt } as InputJsonValue }
      });
      return claimed;
    }).catch(error => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return abandon();
      throw error;
    });
    const owner = { ...identity, status: "running" as const, metadataJson: { path: ["syncAttempt"], equals: syncAttempt } };
    const counters: SyncCounters = { filesScanned: 0, filesDownloaded: 0, filesIndexed: 0, filesSkipped: 0, filesFailed: 0 };
    let failure: "needs_reauth" | "sync_failed" | null = null;
    try {
      const maxFiles = typeof meta.maxFiles === "number" ? meta.maxFiles : undefined;
      await this.runSyncPassWithAuthRetry(connection, run.syncType, counters, this.resolveMaxFiles(maxFiles, run.syncType),
        meta.forceReindex === true);
    } catch (error) {
      failure = isGoogleAuthFailure(error) ? "needs_reauth" : "sync_failed";
    }
    const status: ProjectDriveSyncStatus = failure ? "failed" : counters.filesFailed > 0 ? "partial" : "completed";
    const message = failure ? diagnosticMessage("drive", failure)! : null;
    const finishedAt = new Date();
    try {
      await this.prisma.$transaction(async tx => {
        await tx.projectDriveConnection.update({
          where: { ...currentGrant(connection), status: "syncing",
            metadataJson: { path: ["syncAttempt"], equals: syncAttempt } },
          data: failure ? {
            status: failure === "needs_reauth" ? "needs_reauth" : "error",
            lastErrorCode: failure, lastErrorMessage: message
          } : {
            status: "connected", lastSyncedAt: finishedAt,
            lastErrorCode: status === "partial" ? "partial_sync" : null,
            lastErrorMessage: status === "partial" ? `${counters.filesFailed} Drive file(s) failed to index.` : null
          }
        });
        await tx.projectDriveSyncRun.update({ where: owner,
          data: { status, finishedAt, ...counters, errorCode: failure, errorMessage: message } });
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025")) throw error;
      // Ownership changed. Close only our attempt and never undo the new
      // connection state, publish stale counters or record a success.
      await this.prisma.projectDriveSyncRun.updateMany({ where: owner, data: { status: "failed", finishedAt,
        errorCode: "sync_superseded", errorMessage: supersededDriveRun().message } });
      throw supersededDriveRun();
    }
    await this.auditService.record({
      orgId: connection.orgId, projectId: connection.projectId,
      actorUserId: run.startedByUserId ?? connection.connectedByUserId,
      eventType: `google_drive.sync_${status}`, entityType: "project_drive_sync_run", entityId: run.id,
      payload: failure ? { error: failure } : counters
    });
    if (failure) {
      const reauth = failure === "needs_reauth";
      throw new AppError(reauth ? 401 : 502, message!, reauth ? "google_drive_needs_reauth" : "google_drive_sync_failed");
    }
    return { ...counters, status };
  }

  private async assertCurrentGrant(connection: ProjectDriveConnection) {
    if (!hasHostedGrant(connection)) throw supersededDriveRun();
    // A desktop worker's attempt ID is uncommitted until its outer
    // transaction ends. Check the committed consent and the local lease.
    const worker = isWorkerFacade(this.prisma);
    const active = await withCommittedWorkerRead(this.prisma, db => db.projectDriveConnection.findFirst({
      where: currentGrant(connection, !worker), select: { id: true }
    }));
    if (!active || (worker && !await this.prisma.projectDriveConnection.findFirst({
      where: currentGrant(connection), select: { id: true }
    }))) throw supersededDriveRun();
  }

  private async runSyncPassWithAuthRetry(
    connection: ProjectDriveConnection,
    syncType: ProjectDriveSyncType,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean
  ) {
    try {
      const token = await this.accessTokenForConnection(connection);
      await this.assertCurrentGrant(connection);
      await this.runSyncPass(connection, token, syncType, counters, maxFiles, forceReindex);
    } catch (error) {
      if (!isGoogleAuthFailure(error)) throw error;
      resetSyncCounters(counters);
      const token = await this.refreshAccessTokenForConnection(connection);
      await this.assertCurrentGrant(connection);
      await this.runSyncPass(connection, token, syncType, counters, maxFiles, forceReindex);
    }
  }

  private async runSyncPass(
    connection: ProjectDriveConnection,
    token: string,
    syncType: ProjectDriveSyncType,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean
  ) {
    if (syncType === "incremental" || syncType === "webhook") {
      await this.runIncrementalSync(connection, token, counters, maxFiles, forceReindex);
      return;
    }
    await this.runFullSync(connection, token, counters, maxFiles, forceReindex);
  }

  private async supersedeSyncRuns(tx: Prisma.TransactionClient, connection: ProjectDriveConnection) {
    await tx.projectDriveSyncRun.updateMany({
      where: { connectionId: connection.id, projectId: connection.projectId, orgId: connection.orgId,
        status: { in: ["queued", "running"] } },
      data: { status: "failed", finishedAt: new Date(), errorCode: "sync_superseded", errorMessage: supersededDriveRun().message }
    });
  }

  async disconnect(projectId: string, actorUserId: string) {
    const manager = await this.projectService.ensureProjectManager(projectId, actorUserId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const connection = await this.findActiveConnectionOrThrow(projectId, true);
    // Revoke local access before any remote cleanup. A provider outage
    // must not leave the old grant readable or allow a worker to finish it.
    await this.withDriveManager(projectId, actorUserId, manager, async tx => {
      await this.lockManagedConnection(tx, connection, manager, true);
      const disconnectedAt = new Date();
      await tx.projectDriveConnection.update({
        where: { id: connection.id },
        data: { status: "disconnected", disconnectedAt, credentialRef: null,
          ...(!connection.connectedAt ? { metadataJson: Prisma.DbNull } : {}),
          lastErrorCode: null, lastErrorMessage: null }
      });
      // Closing the current account cancels every outstanding hosted tab.
      // Otherwise a delayed callback could reconnect the project immediately.
      const cancelled = await tx.projectDriveConnection.updateMany({
        where: { projectId, orgId: connection.orgId, provider: "google_drive", id: { not: connection.id },
          disconnectedAt: null, connectedAt: null, credentialRef: null, status: { in: ["syncing", "pending_auth"] },
          metadataJson: { path: ["pendingNonceHash"], not: Prisma.AnyNull } },
        data: { status: "disconnected", disconnectedAt, metadataJson: Prisma.DbNull }
      });
      await this.supersedeSyncRuns(tx, connection);
      await this.auditService.recordWithClient(tx, {
        orgId: connection.orgId, projectId, actorUserId, eventType: "google_drive.access_removed",
        entityType: "project_drive_connection", entityId: connection.id,
        payload: { preservedIndexedDocuments: true, cancelledAuthorizations: cancelled.count }
      });
    });
    if (!connection.credentialRef) return { ok: true, providerRevoked: false, watchStopFailures: 0 };
    const credential = await this.credentialVault.getCredential("google_drive", connection.id, connection.credentialRef);
    await this.credentialVault.revokeCredential("google_drive", connection.id, connection.credentialRef);
    const token = typeof credential?.accessToken === "string" ? credential.accessToken : null;
    const channels = await this.prisma.projectDriveWatchChannel.findMany({
      where: { connectionId: connection.id, status: "active" }
    });
    let watchStopFailures = 0;
    for (const channel of channels) {
      if (token) {
        try {
          await this.stopWatchChannel(token, channel.channelId, channel.resourceId);
        } catch {
          watchStopFailures += 1;
        }
      }
      await this.prisma.projectDriveWatchChannel.update({
        where: { id: channel.id },
        data: { status: "stopped", stoppedAt: new Date() }
      });
    }
    let revocationFailed = false;
    const providerRevoked = await this.revokeGoogleCredential(credential).catch(() => {
      revocationFailed = true;
      return false;
    });
    await this.auditService.record({
      orgId: connection.orgId,
      projectId,
      actorUserId,
      eventType: "google_drive.disconnected",
      entityType: "project_drive_connection",
      entityId: connection.id,
      payload: { preservedIndexedDocuments: true, providerRevoked, watchStopFailures }
    });
    if (revocationFailed) throw new AppError(502,
      "Drive is disconnected locally. Revoke the grant in your Google account.", "google_drive_provider_revoke_failed");
    return { ok: true, providerRevoked, watchStopFailures };
  }

  private async revokeGoogleCredential(credential: Record<string, unknown> | null) {
    const refreshToken = typeof credential?.refreshToken === "string" ? credential.refreshToken : null;
    const accessToken = typeof credential?.accessToken === "string" ? credential.accessToken : null;
    const token = refreshToken ?? accessToken;
    if (!token) return false;
    const response = await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token })
    });
    if (!response.ok && response.status !== 400) {
      throw new AppError(502, "Google Drive grant revocation failed", "google_drive_provider_revoke_failed");
    }
    return true;
  }

  async handleWebhook(headers: Record<string, string | string[] | undefined>) {
    this.assertReleaseValidated();
    if (!this.webhooksAvailable()) {
      return { ok: true, ignored: true, syncQueued: false, reason: "webhooks_disabled_or_unconfigured" };
    }
    const channelId = firstHeader(headers["x-goog-channel-id"]);
    const channelToken = firstHeader(headers["x-goog-channel-token"]);
    const resourceId = firstHeader(headers["x-goog-resource-id"]);
    if (!channelId || !channelToken) {
      return { ok: true, ignored: true, syncQueued: false, reason: "missing_channel_headers" };
    }
    const channel = await this.prisma.projectDriveWatchChannel.findUnique({ where: { channelId } });
    if (!channel || channel.status !== "active") {
      return { ok: true, ignored: true, syncQueued: false, reason: "unknown_channel" };
    }
    if (resourceId && channel.resourceId && resourceId !== channel.resourceId) {
      return { ok: true, ignored: true, syncQueued: false, reason: "resource_mismatch" };
    }
    const tokenHash = this.hash(channelToken);
    if (!constantTimeEqual(tokenHash, channel.tokenHash)) {
      return { ok: true, ignored: true, syncQueued: false, reason: "invalid_channel_token" };
    }
    const connection = await this.prisma.projectDriveConnection.findFirst({
      where: { id: channel.connectionId, projectId: channel.projectId, orgId: channel.orgId }
    });
    if (!connection) return { ok: true, ignored: true, syncQueued: false, reason: "unknown_channel" };
    if (!hasHostedGrant(connection)) return { ok: true, ignored: true, syncQueued: false, reason: "inactive_connection" };
    const syncGrant = grantFingerprint(connection);
    const run = await this.prisma.$transaction(async tx => {
      await lockGrant(tx, { ...currentGrant(connection), status: connection.status });
      await tx.projectDriveWatchChannel.update({
        where: { id: channel.id, connectionId: connection.id, tokenHash: channel.tokenHash, status: "active" },
        data: { lastNotificationAt: new Date() }
      });
      const request = await tx.projectDriveSyncRun.create({
        data: {
          orgId: channel.orgId,
          projectId: channel.projectId,
          connectionId: channel.connectionId,
          syncType: "webhook",
          status: "queued",
          metadataJson: { channelId, syncGrant, maxFiles: this.resolveMaxFiles(undefined, "webhook") } as InputJsonValue
        }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: channel.orgId,
        projectId: channel.projectId,
        actorUserId: null,
        eventType: "google_drive.webhook_received",
        entityType: "project_drive_watch_channel",
        entityId: channel.id,
        payload: { resourceId: resourceId ?? null }
      });
      return request;
    });
    await this.jobs.enqueue(
      JobNames.syncGoogleDriveConnection,
      {
        connectionId: channel.connectionId,
        projectId: channel.projectId,
        syncType: "webhook" as ProjectDriveSyncType,
        syncRunId: run.id,
        maxFiles: this.env.GOOGLE_DRIVE_INCREMENTAL_SYNC_MAX_FILES
      },
      `google-drive-sync:${channel.connectionId}:webhook:${run.id}`
    );
    return { ok: true, ignored: false, syncQueued: true, reason: null };
  }

  private async runFullSync(
    connection: ProjectDriveConnection,
    token: string,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean
  ) {
    const selectedRoots = await this.selectedSyncRoots(connection.id);
    if (this.requireExplicitSyncRoots() && selectedRoots.length === 0) {
      return;
    }
    if (selectedRoots.length > 0 && selectedRoots.every((root) => root.rootType !== "all_drive" && root.rootType !== "my_drive" && root.rootType !== "shared_drive")) {
      await this.runScopedFullSync(connection, token, counters, maxFiles, forceReindex, selectedRoots);
      return;
    }
    let pageToken: string | undefined;
    let incompleteSearch = false;
    while (counters.filesScanned < maxFiles) {
      await this.assertCurrentGrant(connection);
      const page = await this.listFilesPage(token, pageToken);
      incompleteSearch = incompleteSearch || page.incompleteSearch === true;
      for (const file of page.files ?? []) {
        if (counters.filesScanned >= maxFiles) break;
        counters.filesScanned += 1;
        await this.processDriveFile(connection, token, file, counters, forceReindex);
      }
      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
    await this.assertCurrentGrant(connection);
    const startToken = await this.getStartPageToken(token).catch(() => null);
    if (startToken) {
      await this.prisma.projectDriveSyncRoot.updateMany({
        where: { connectionId: connection.id, selected: true, connection: currentGrant(connection) },
        data: {
          lastStartPageToken: startToken,
          lastChangePageToken: startToken,
          lastSyncedAt: new Date(),
          metadataJson: incompleteSearch ? { incompleteSearch: true } : Prisma.DbNull
        }
      });
    }
  }

  private async runIncrementalSync(
    connection: ProjectDriveConnection,
    token: string,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean
  ) {
    const roots = await this.prisma.projectDriveSyncRoot.findMany({
      where: this.selectedRootWhere(connection.id),
      take: 10
    });
    if (this.requireExplicitSyncRoots() && roots.length === 0) return;
    const root = roots[0];
    const pageToken = root?.lastChangePageToken ?? root?.lastStartPageToken;
    if (!pageToken) {
      await this.runFullSync(connection, token, counters, maxFiles, forceReindex);
      return;
    }
    let nextPageToken: string | undefined = pageToken;
    let newStartPageToken: string | null = null;
    try {
      while (nextPageToken && counters.filesScanned < maxFiles) {
        await this.assertCurrentGrant(connection);
        const page = await this.listChangesPage(token, nextPageToken);
        for (const change of page.changes ?? []) {
          if (counters.filesScanned >= maxFiles) break;
          counters.filesScanned += 1;
          if (change.removed || change.file?.trashed) {
            if (change.fileId) {
              await this.prisma.projectDriveFile.updateMany({
                where: { projectId: connection.projectId, connectionId: connection.id, driveFileId: change.fileId, connection: currentGrant(connection) },
                data: { trashed: true, indexStatus: "skipped" }
              });
            }
            counters.filesSkipped += 1;
            continue;
          }
          if (change.file) {
            const allowed = await this.googleFileAllowedByRoots(connection, change.file, roots);
            if (!allowed.allowed) {
              counters.filesSkipped += 1;
              continue;
            }
            await this.processDriveFile(connection, token, change.file, counters, forceReindex, allowed.allowedRootIds);
          }
        }
        nextPageToken = page.nextPageToken;
        newStartPageToken = page.newStartPageToken ?? newStartPageToken;
      }
      if (newStartPageToken) {
        await this.prisma.projectDriveSyncRoot.updateMany({
          where: { connectionId: connection.id, selected: true, connection: currentGrant(connection) },
          data: {
            lastChangePageToken: newStartPageToken,
            lastStartPageToken: newStartPageToken,
            lastSyncedAt: new Date()
          }
        });
      }
    } catch (error) {
      if (!isGoogleAuthFailure(error) && (
        (error instanceof AppError && error.code === "google_drive_cursor_expired") ||
        (error instanceof Error && /\b410\b|invalid (?:change )?(?:page )?(?:token|cursor)/i.test(error.message))
      )) {
        await this.prisma.projectDriveSyncRoot.updateMany({
          where: { connectionId: connection.id, selected: true, connection: currentGrant(connection) },
          data: { lastChangePageToken: null }
        });
        await this.runFullSync(connection, token, counters, maxFiles, forceReindex);
        return;
      }
      throw error;
    }
  }

  private async processDriveFile(
    connection: ProjectDriveConnection,
    token: string,
    file: GoogleDriveFileMetadata,
    counters: SyncCounters,
    forceReindex: boolean,
    allowedRootIds: string[] = []
  ) {
    const metadata = normalizeDriveFile(file);
    if (!metadata.id || !metadata.mimeType) {
      counters.filesSkipped += 1;
      return;
    }
    const allowed = this.allowedMimeTypes();
    const supported = allowed.includes(metadata.mimeType);
    const sizeBytes = metadata.size ? Number(metadata.size) : null;
    const maxBytes = this.env.GOOGLE_DRIVE_MAX_FILE_SIZE_MB * 1024 * 1024;
    const baseData = this.driveFileData(connection, metadata);
    // Do not relabel the last successful revision with a new connection or
    // provider version while its replacement is still being downloaded.
    const grantWhere = currentGrant(connection);
    const row = await this.prisma.$transaction(async tx => {
      await lockGrant(tx, grantWhere);
      return tx.projectDriveFile.upsert({
        where: { projectId_driveFileId: { projectId: connection.projectId, driveFileId: metadata.id } },
        update: {},
        create: baseData
      });
    });
    const fileWhere = { id: row.id, updatedAt: row.updatedAt, connectionId: connection.id, connection: grantWhere };
    if ((row.metadataJson as { desktop?: boolean } | null)?.desktop === true ||
        (row.version && metadata.version && /^\d+$/.test(row.version) && /^\d+$/.test(metadata.version) &&
          BigInt(row.version) > BigInt(metadata.version))) {
      counters.filesSkipped += 1;
      return;
    }
    if (metadata.trashed) {
      await this.prisma.projectDriveFile.updateMany({ where: fileWhere,
        data: { trashed: true, indexStatus: "skipped", lastError: "file_trashed" } });
      counters.filesSkipped += 1;
      return;
    }
    if (!supported) {
      await this.markDriveFile(fileWhere, "unsupported", "unsupported_mime_type");
      counters.filesSkipped += 1;
      return;
    }
    if (sizeBytes != null && sizeBytes > maxBytes) {
      await this.markDriveFile(fileWhere, "skipped", "file_too_large");
      counters.filesSkipped += 1;
      return;
    }
    try {
      const permitted = await withCommittedWorkerRead(this.prisma, async db => {
        const grant = await db.projectDriveConnection.findFirst({
          where: currentGrant(connection, !isWorkerFacade(this.prisma)), select: driveConnectionSelect
        });
        if (!grant) return false;
        const roots = await db.projectDriveSyncRoot.findMany({
          where: { projectId: connection.projectId, connectionId: connection.id, selected: true },
          select: { id: true, connectionId: true, rootType: true, googleFileId: true }
        });
        return canReadDriveFile(connection.projectId, {
          connectionId: connection.id, connection: grant, driveFileId: metadata.id, trashed: false,
          parentsJson: metadata.parents ?? [], metadataJson: { allowedRootIds }
        }, roots);
      });
      if (!permitted) {
        counters.filesSkipped += 1;
        return;
      }
      const downloaded = await this.downloadOrExportFile(token, metadata);
      if (downloaded.buffer.length > maxBytes) {
        await this.markDriveFile(fileWhere, "skipped", "download_too_large");
        counters.filesSkipped += 1;
        return;
      }
      const contentHash = crypto.createHash("sha256").update(downloaded.buffer).digest("hex");
      const sourceDocumentId = await connectorDocumentId(this.prisma, row, connection.projectId, "google_drive", metadata.id);
      const unchanged = !forceReindex && row.contentHash === contentHash && row.documentId === sourceDocumentId;
      const upload = await this.documentService.uploadFile({
        projectId: connection.projectId,
        actorUserId: connection.connectedByUserId,
        sourceDocumentId,
        kind: "reference",
        title: metadata.name,
        visibility: "internal",
        sourceLabel: "google_drive",
        makePrimaryLiveDoc: false,
        fileName: downloaded.fileName,
        contentType: downloaded.contentType,
        buffer: downloaded.buffer,
        bindSource: async (tx, revision) => {
          await lockGrant(tx, grantWhere);
          await tx.projectDriveFile.update({
            where: { id: row.id, orgId: connection.orgId, projectId: connection.projectId, updatedAt: row.updatedAt },
            data: {
              ...baseData, documentId: revision.documentId, documentVersionId: revision.documentVersionId,
              indexStatus: revision.status === "ready" ? "indexed" : ["failed", "partial"].includes(revision.status) ? "failed" : "pending",
              lastIndexedAt: revision.status === "ready" ? row.lastIndexedAt ?? new Date() : null,
              lastError: revision.status === "failed" ? "Document processing failed" : null,
              contentHash, metadataJson: {
                sourceProvider: "google_drive", webViewLink: metadata.webViewLink ?? null,
                exportedContentType: downloaded.contentType, allowedRootIds
              } as InputJsonValue
            }
          });
        }
      });
      if (unchanged && upload.documentVersionId === row.documentVersionId) {
        counters.filesSkipped += 1;
        return;
      }
      counters.filesDownloaded += 1;
      const indexed = await this.prisma.projectDriveFile.findFirst({
        where: { id: row.id, documentVersionId: upload.documentVersionId, indexStatus: "indexed" }, select: { id: true }
      });
      if (indexed) counters.filesIndexed += 1;
      await this.auditService.record({
        orgId: connection.orgId,
        projectId: connection.projectId,
        actorUserId: connection.connectedByUserId,
        eventType: indexed ? "google_drive.file_indexed" : "google_drive.file_imported",
        entityType: "project_drive_file",
        entityId: row.id,
        payload: { driveFileId: metadata.id, mimeType: metadata.mimeType, documentId: upload.documentId }
      });
    } catch (error) {
      if (isGoogleAuthFailure(error)) throw error;
      await this.prisma.projectDriveFile.updateMany({
        where: fileWhere,
        data: { indexStatus: "failed", lastError: "drive_index_failed" }
      });
      counters.filesFailed += 1;
    }
  }

  private async exchangeCode(code: string) {
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: this.clientId(),
        client_secret: this.clientSecret(),
        redirect_uri: this.redirectUri(),
        grant_type: "authorization_code"
      }).toString()
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AppError(502, "Google Drive token exchange failed", "google_drive_oauth_failed");
    }
    const body = await response.json() as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn: body.expires_in,
      scopes: body.scope?.split(/\s+/).filter(Boolean) ?? []
    };
  }

  private async fetchAbout(accessToken: string) {
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/about?fields=user(emailAddress,permissionId,displayName)`);
    const body = await response.json() as { user?: { emailAddress?: string; permissionId?: string } };
    return { email: body.user?.emailAddress ?? null, sub: body.user?.permissionId ?? null };
  }

  private async listFilesPage(accessToken: string, pageToken?: string): Promise<GoogleFilesPage> {
    const params = new URLSearchParams({
      spaces: "drive",
      pageSize: String(this.env.GOOGLE_DRIVE_SYNC_PAGE_SIZE),
      q: "trashed = false",
      fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,webViewLink,iconLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),createdTime,modifiedTime,version,md5Checksum,size,trashed,driveId,parents)",
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      includeItemsFromAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      corpora: this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES ? "allDrives" : "user"
    });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/files?${params.toString()}`);
    return response.json() as Promise<GoogleFilesPage>;
  }

  private async listRootCandidatePage(
    accessToken: string,
    query: { search?: string; limit: number; cursor?: string; foldersOnly: boolean }
  ): Promise<GoogleFilesPage> {
    const clauses = ["trashed = false"];
    if (query.foldersOnly) {
      clauses.push(`mimeType = '${GOOGLE_DRIVE_FOLDER_MIME_TYPE}'`);
    } else {
      clauses.push(`(mimeType = '${GOOGLE_DRIVE_FOLDER_MIME_TYPE}' or mimeType != '${GOOGLE_DRIVE_FOLDER_MIME_TYPE}')`);
    }
    if (query.search) {
      clauses.push(`name contains '${escapeDriveQueryValue(query.search)}'`);
    }
    const params = new URLSearchParams({
      spaces: "drive",
      pageSize: String(query.limit),
      q: clauses.join(" and "),
      fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,webViewLink,iconLink,modifiedTime,driveId,parents)",
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      includeItemsFromAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      corpora: this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES ? "allDrives" : "user",
      orderBy: "folder,name"
    });
    if (query.cursor) params.set("pageToken", query.cursor);
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/files?${params.toString()}`);
    return response.json() as Promise<GoogleFilesPage>;
  }

  private async listFilesPageForParent(accessToken: string, parentId: string, pageToken?: string): Promise<GoogleFilesPage> {
    const params = new URLSearchParams({
      spaces: "drive",
      pageSize: String(this.env.GOOGLE_DRIVE_SYNC_PAGE_SIZE),
      q: `'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`,
      fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,webViewLink,iconLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),createdTime,modifiedTime,version,md5Checksum,size,trashed,driveId,parents)",
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      includeItemsFromAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES)
    });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/files?${params.toString()}`);
    return response.json() as Promise<GoogleFilesPage>;
  }

  private async getDriveFileMetadata(accessToken: string, fileId: string): Promise<GoogleDriveFileMetadata> {
    const params = new URLSearchParams({
      fields: "id,name,mimeType,webViewLink,iconLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),createdTime,modifiedTime,version,md5Checksum,size,trashed,driveId,parents",
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES)
    });
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/files/${encodeURIComponent(fileId)}?${params.toString()}`);
    return response.json() as Promise<GoogleDriveFileMetadata>;
  }

  private async runScopedFullSync(
    connection: ProjectDriveConnection,
    token: string,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean,
    roots: Awaited<ReturnType<GoogleDriveService["selectedSyncRoots"]>>
  ) {
    const seen = new Set<string>();
    for (const root of roots) {
      if (counters.filesScanned >= maxFiles) break;
      if (root.rootType === "selected_file" && root.googleFileId) {
        await this.assertCurrentGrant(connection);
        const file = await this.getDriveFileMetadata(token, root.googleFileId);
        if (seen.has(file.id)) continue;
        seen.add(file.id);
        counters.filesScanned += 1;
        await this.processDriveFile(connection, token, file, counters, forceReindex, [root.id]);
        continue;
      }
      if (root.rootType === "folder" && root.googleFileId) {
        await this.runFolderSync(connection, token, counters, maxFiles, forceReindex, root.googleFileId, root.id, root.includeChildren, seen);
      }
    }
    await this.assertCurrentGrant(connection);
    const startToken = await this.getStartPageToken(token).catch(() => null);
    if (startToken) {
      await this.prisma.projectDriveSyncRoot.updateMany({
        where: { id: { in: roots.map((root) => root.id) }, connection: currentGrant(connection) },
        data: {
          lastStartPageToken: startToken,
          lastChangePageToken: startToken,
          lastSyncedAt: new Date()
        }
      });
    }
  }

  private async runFolderSync(
    connection: ProjectDriveConnection,
    token: string,
    counters: SyncCounters,
    maxFiles: number,
    forceReindex: boolean,
    folderId: string,
    rootRowId: string,
    includeChildren: boolean,
    seen: Set<string>
  ) {
    const queue = [folderId];
    const visitedFolders = new Set<string>();
    while (queue.length > 0 && counters.filesScanned < maxFiles) {
      const parentId = queue.shift()!;
      if (visitedFolders.has(parentId)) continue;
      visitedFolders.add(parentId);
      let pageToken: string | undefined;
      do {
        await this.assertCurrentGrant(connection);
        const page = await this.listFilesPageForParent(token, parentId, pageToken);
        for (const file of page.files ?? []) {
          if (counters.filesScanned >= maxFiles) break;
          const normalized = normalizeDriveFile(file);
          if (seen.has(normalized.id)) continue;
          seen.add(normalized.id);
          if (normalized.mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE) {
            if (includeChildren) queue.push(normalized.id);
            continue;
          }
          counters.filesScanned += 1;
          await this.processDriveFile(connection, token, normalized, counters, forceReindex, [rootRowId]);
        }
        pageToken = page.nextPageToken;
      } while (pageToken && counters.filesScanned < maxFiles);
    }
  }

  private async listChangesPage(accessToken: string, pageToken: string): Promise<GoogleChangesPage> {
    const params = new URLSearchParams({
      pageToken,
      pageSize: String(this.env.GOOGLE_DRIVE_SYNC_PAGE_SIZE),
      fields: "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,webViewLink,iconLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),createdTime,modifiedTime,version,md5Checksum,size,trashed,driveId,parents))",
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES),
      includeItemsFromAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES)
    });
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/changes?${params.toString()}`);
    return response.json() as Promise<GoogleChangesPage>;
  }

  private async getStartPageToken(accessToken: string) {
    const params = new URLSearchParams({
      supportsAllDrives: String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES)
    });
    const response = await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/changes/startPageToken?${params.toString()}`);
    const body = await response.json() as { startPageToken?: string };
    return body.startPageToken ?? null;
  }

  private async downloadOrExportFile(accessToken: string, file: GoogleDriveFileMetadata) {
    const mimeType = file.mimeType ?? "application/octet-stream";
    if (GOOGLE_WORKSPACE_MIME_TYPES.has(mimeType)) {
      const exportMime = this.exportMimeType(mimeType);
      const response = await this.googleFetch(
        accessToken,
        `${GOOGLE_DRIVE_BASE_URL}/files/${encodeURIComponent(file.id)}/export?mimeType=${encodeURIComponent(exportMime)}`
      );
      return {
        buffer: Buffer.from(await response.arrayBuffer()),
        contentType: exportMime,
        fileName: `${safeBaseName(file.name ?? file.id)}${extensionForContentType(exportMime)}`
      };
    }
    const response = await this.googleFetch(
      accessToken,
      `${GOOGLE_DRIVE_BASE_URL}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=${String(this.env.GOOGLE_DRIVE_INCLUDE_SHARED_DRIVES)}`
    );
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      contentType: normalizeBlobContentType(mimeType),
      fileName: `${safeBaseName(file.name ?? file.id)}${extensionForContentType(normalizeBlobContentType(mimeType), file.name)}`
    };
  }

  private async googleFetch(accessToken: string, url: string, init?: RequestInit) {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${accessToken}`
      }
    });
    if (!response.ok) {
      throw await driveResponseError(response, true);
    }
    return response;
  }

  private async accessTokenForConnection(connection: ProjectDriveConnection) {
    const token = await this.tryAccessTokenForConnection(connection);
    if (!token) {
      throw new AppError(409, "Google Drive credentials are missing", "google_drive_credentials_missing");
    }
    return token;
  }

  private async tryAccessTokenForConnection(connection: ProjectDriveConnection) {
    const credential = await this.credentialVault.getCredential("google_drive", connection.id, connection.credentialRef) as StoredDriveCredential | null;
    if (!credential?.accessToken) return null;
    const expiresAt = credential.expiresAt ? Date.parse(credential.expiresAt) : 0;
    if (!credential.refreshToken || expiresAt > Date.now() + 60_000) {
      return credential.accessToken;
    }
    return this.refreshAndSave(connection, credential, credential.refreshToken);
  }

  private async refreshAndSave(connection: ProjectDriveConnection, credential: StoredDriveCredential, refreshToken: string) {
    await this.assertCurrentGrant(connection);
    const refreshed = await this.refreshAccessToken(refreshToken);
    await this.prisma.$transaction(async tx => {
      await lockGrant(tx, currentGrant(connection));
      await this.credentialVault.putCredential({
        provider: "google_drive",
        connectorId: connection.id,
        credential: {
          ...credential,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresIn ? new Date(Date.now() + refreshed.expiresIn * 1000).toISOString() : null
        }
      });
    });
    return refreshed.accessToken;
  }

  private async refreshAccessToken(refreshToken: string) {
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: this.clientId(),
        client_secret: this.clientSecret(),
        grant_type: "refresh_token"
      }).toString()
    });
    if (!response.ok) {
      throw await driveResponseError(response, false);
    }
    const body = await response.json() as { access_token: string; expires_in?: number };
    return { accessToken: body.access_token, expiresIn: body.expires_in };
  }

  private async refreshAccessTokenForConnection(connection: ProjectDriveConnection) {
    const credential = await this.credentialVault.getCredential("google_drive", connection.id, connection.credentialRef) as StoredDriveCredential | null;
    if (!credential?.refreshToken) {
      throw new AppError(401, "Google Drive refresh token is missing", "google_drive_needs_reauth");
    }
    return this.refreshAndSave(connection, credential, credential.refreshToken);
  }

  private async stopWatchChannel(accessToken: string, channelId: string, resourceId: string | null) {
    if (!resourceId) return;
    await this.googleFetch(accessToken, `${GOOGLE_DRIVE_BASE_URL}/channels/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: channelId, resourceId })
    });
  }

  private buildOAuthUrl(accessMode: ProjectDriveAccessMode, state: string) {
    const params = new URLSearchParams({
      client_id: this.clientId(),
      redirect_uri: this.redirectUri(),
      response_type: "code",
      scope: this.scopesForAccessMode(accessMode).join(" "),
      access_type: "offline",
      prompt: "consent",
      state
    });
    return `${GOOGLE_OAUTH_URL}?${params.toString()}`;
  }

  private scopesForAccessMode(accessMode: ProjectDriveAccessMode) {
    if (accessMode === "selected_files") {
      return ["https://www.googleapis.com/auth/drive.file"];
    }
    return this.env.GOOGLE_DRIVE_SCOPES.length > 0
      ? this.env.GOOGLE_DRIVE_SCOPES
      : [
          "https://www.googleapis.com/auth/drive.readonly",
          "https://www.googleapis.com/auth/drive.metadata.readonly"
        ];
  }

  private assertGrantedScopesMatchAccessMode(accessMode: ProjectDriveAccessMode, scopes: string[]) {
    if (accessMode !== "selected_files") return;
    const allowed = new Set([
      "https://www.googleapis.com/auth/drive.file",
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile"
    ]);
    const excessiveScopes = scopes.filter((scope) => !allowed.has(scope));
    if (excessiveScopes.length > 0 || !scopes.includes("https://www.googleapis.com/auth/drive.file")) {
      throw new AppError(
        409,
        "Google granted scopes broader than selected-file access; reconnect with selected-file permissions",
        "google_drive_scope_mismatch"
      );
    }
  }

  private allowedMimeTypes() {
    return this.env.GOOGLE_DRIVE_ALLOWED_MIME_TYPES.length > 0
      ? this.env.GOOGLE_DRIVE_ALLOWED_MIME_TYPES
      : DEFAULT_ALLOWED_MIME_TYPES;
  }

  private exportMimeType(mimeType: string) {
    if (mimeType === "application/vnd.google-apps.spreadsheet") return this.env.GOOGLE_DRIVE_EXPORT_GOOGLE_SHEETS_AS;
    if (mimeType === "application/vnd.google-apps.presentation") return this.env.GOOGLE_DRIVE_EXPORT_GOOGLE_SLIDES_AS;
    return this.env.GOOGLE_DRIVE_EXPORT_GOOGLE_DOCS_AS;
  }

  private driveFileData(connection: ProjectDriveConnection, file: Required<Pick<GoogleDriveFileMetadata, "id" | "name" | "mimeType">> & GoogleDriveFileMetadata) {
    return {
      orgId: connection.orgId,
      projectId: connection.projectId,
      connectionId: connection.id,
      driveFileId: file.id,
      driveId: file.driveId ?? null,
      name: file.name,
      mimeType: file.mimeType,
      webViewLink: safeUrl(file.webViewLink),
      iconLink: safeUrl(file.iconLink),
      ownersSummary: summarizePeople(file.owners),
      lastModifyingUserSummary: summarizePerson(file.lastModifyingUser),
      createdTime: file.createdTime ? new Date(file.createdTime) : null,
      modifiedTime: file.modifiedTime ? new Date(file.modifiedTime) : null,
      version: file.version ?? null,
      md5Checksum: file.md5Checksum ?? null,
      size: file.size ? BigInt(file.size) : null,
      trashed: file.trashed === true,
      sharedDrive: Boolean(file.driveId),
      parentsJson: (file.parents ?? []) as InputJsonValue
    };
  }

  private async markDriveFile(where: Prisma.ProjectDriveFileWhereInput, status: ProjectDriveFileIndexStatus,
    error: "unsupported_mime_type" | "file_too_large" | "download_too_large") {
    await this.prisma.projectDriveFile.updateMany({
      where,
      data: {
        indexStatus: status,
        lastError: error
      }
    });
  }

  private requireExplicitSyncRoots() {
    return this.env.GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS !== false;
  }

  private selectedRootWhere(connectionId: string): Prisma.ProjectDriveSyncRootWhereInput {
    return {
      connectionId,
      selected: true,
      ...(this.requireExplicitSyncRoots()
        ? { rootType: { in: ["folder", "selected_file"] } }
        : {})
    };
  }

  private async selectedSyncRoots(connectionId: string) {
    return this.prisma.projectDriveSyncRoot.findMany({
      where: this.selectedRootWhere(connectionId),
      orderBy: [{ createdAt: "asc" }],
      take: 25
    });
  }

  private async selectedSyncRootsForProject(projectId: string) {
    return this.prisma.projectDriveSyncRoot.findMany({
      where: {
        projectId,
        selected: true,
        ...(this.requireExplicitSyncRoots()
          ? { rootType: { in: ["folder", "selected_file"] } }
          : {})
      },
      select: { id: true, connectionId: true, rootType: true, googleFileId: true }
    });
  }

  private async countSelectedExplicitRoots(connectionId: string, db: Prisma.TransactionClient = this.prisma) {
    return db.projectDriveSyncRoot.count({
      where: this.selectedRootWhere(connectionId)
    });
  }

  private async credentialMissingForConnection(connection: ProjectDriveConnection) {
    if (connection.disconnectedAt || ["pending_auth", "disconnected"].includes(connection.status)) return false;
    if (!connection.credentialRef?.trim()) return true;
    try {
      const credential = await this.credentialVault.getCredential("google_drive", connection.id, connection.credentialRef) as StoredDriveCredential | null;
      return !credential?.accessToken && !credential?.refreshToken;
    } catch {
      return true;
    }
  }

  private async assertCredentialAvailable(connection: ProjectDriveConnection) {
    if (await this.credentialMissingForConnection(connection)) {
      await this.prisma.projectDriveConnection.update({
        where: { ...grantIdentity(connection), status: connection.status, updatedAt: connection.updatedAt },
        data: {
          status: "needs_reauth",
          lastErrorCode: "google_drive_credentials_missing",
          lastErrorMessage: "Google Drive must be reconnected before syncing."
        }
      }).catch(() => undefined);
      throw new AppError(409, "Reconnect Google Drive before syncing.", "google_drive_needs_reauth");
    }
  }

  private async googleFileAllowedByRoots(
    connection: ProjectDriveConnection,
    file: GoogleDriveFileMetadata,
    roots: Awaited<ReturnType<GoogleDriveService["selectedSyncRoots"]>>
  ) {
    const normalized = normalizeDriveFile(file);
    if (!this.requireExplicitSyncRoots() && roots.some((root) => root.rootType === "all_drive" || root.rootType === "my_drive" || root.rootType === "shared_drive")) {
      return { allowed: true, allowedRootIds: roots.map((root) => root.id) };
    }
    const parents = normalized.parents ?? [];
    const existing = normalized.id
      ? await this.prisma.projectDriveFile.findUnique({
          where: { projectId_driveFileId: { projectId: connection.projectId, driveFileId: normalized.id } },
          select: { metadataJson: true }
        }).catch(() => null)
      : null;
    const existingAllowedRootIds = readStringArray(readRecord(existing?.metadataJson)["allowedRootIds"]);
    const allowedRootIds = roots
      .filter((root) =>
        (root.rootType === "selected_file" && root.googleFileId === normalized.id) ||
        (root.rootType === "folder" && Boolean(root.googleFileId) && (parents.includes(root.googleFileId!) || existingAllowedRootIds.includes(root.id)))
      )
      .map((root) => root.id);
    return { allowed: allowedRootIds.length > 0, allowedRootIds };
  }

  private effectiveConnectionStatus(
    connection: ProjectDriveConnection | null,
    latestSyncRun: ProjectDriveSyncRun | null,
    credentialMissing: boolean
  ) {
    if (!connection) return undefined;
    if (connection.disconnectedAt) return "disconnected";
    if (credentialMissing) return "needs_reauth";
    if (connection.status !== "syncing") return connection.status;
    if (!latestSyncRun) return "connected";
    if (isFailedDriveSync(latestSyncRun.status)) return "sync_failed";
    if (!isActiveDriveSync(latestSyncRun.status)) return "connected";
    return isFreshDriveSync(latestSyncRun) ? "syncing" : "stale_sync";
  }

  private async findLatestConnection(projectId: string, db: Prisma.TransactionClient = this.prisma) {
    const latest = await db.projectDriveConnection.findFirst({
      // Sync writes on an older row do not select a different account.
      // A native import has its own local-copy policy and no hosted grant.
      where: { projectId, provider: "google_drive", OR: [
        { metadataJson: { equals: Prisma.AnyNull } },
        { metadataJson: { path: ["desktop"], equals: Prisma.AnyNull } },
        { metadataJson: { path: ["desktop"], not: true } }
      ] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }]
    });
    if (!latest || latest.connectedAt || latest.disconnectedAt || latest.credentialRef) return latest;
    // A new tab, failed handshake or abandoned consent page cannot mask
    // an existing account from its manager. Include closed grants in the
    // ordering so an older account never returns after disconnection.
    const established = await db.projectDriveConnection.findFirst({
      where: { projectId, provider: "google_drive", connectedAt: { not: null }, ...hostedAuthorization },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }]
    });
    return established?.credentialRef && !established.disconnectedAt && established.status !== "disconnected" &&
      readRecord(established.metadataJson).desktop !== true ? established : latest;
  }

  private async findActiveConnectionOrThrow(projectId: string, includePending = false) {
    const connection = await this.findLatestConnection(projectId);
    if (!connection || connection.disconnectedAt || connection.status === "disconnected" ||
        (!includePending && connection.status === "pending_auth")) {
      throw new AppError(404, "Google Drive connection not found", "google_drive_connection_not_found");
    }
    return connection;
  }

  private async ensureReadableProject(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    assertProjectOpsReadable(member.projectRole);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    return member;
  }

  private assertConfigured() {
    if (!this.isEnabled()) {
      throw new AppError(403, "Google Drive is disabled", "feature_disabled_in_beta");
    }
    if (!this.isOAuthConfigured()) {
      throw new AppError(501, "Google Drive OAuth is not configured", "google_drive_not_configured");
    }
  }

  private assertAccessModeAllowed(accessMode: ProjectDriveAccessMode) {
    if (accessMode === "full_drive" && !this.env.BETA_GOOGLE_DRIVE_FULL_ACCESS_ENABLED) {
      throw new AppError(403, "Full Google Drive access is disabled", "feature_disabled_in_beta");
    }
    if (accessMode === "selected_files" && !this.env.BETA_GOOGLE_DRIVE_PICKER_ENABLED) {
      throw new AppError(403, "Selected Google Drive file access is disabled", "feature_disabled_in_beta");
    }
  }

  private isEnabled() {
    return this.env.BETA_GOOGLE_DRIVE_ENABLED !== false && this.env.GOOGLE_DRIVE_CONNECTOR_ENABLED !== false;
  }

  private isOAuthConfigured() {
    return Boolean(this.clientIdOptional() && this.clientSecretOptional() && this.redirectUriOptional());
  }

  private webhooksAvailable() {
    return Boolean(
      this.env.BETA_GOOGLE_DRIVE_WEBHOOKS_ENABLED &&
      this.env.GOOGLE_DRIVE_WEBHOOKS_ENABLED &&
      this.env.GOOGLE_DRIVE_WEBHOOK_URL &&
      this.env.GOOGLE_DRIVE_WEBHOOK_TOKEN_SECRET
    );
  }

  private clientId() {
    const value = this.clientIdOptional();
    if (!value) throw new AppError(501, "Google Drive client ID is not configured", "google_drive_not_configured");
    return value;
  }

  private clientSecret() {
    const value = this.clientSecretOptional();
    if (!value) throw new AppError(501, "Google Drive client secret is not configured", "google_drive_not_configured");
    return value;
  }

  private redirectUri() {
    const value = this.redirectUriOptional();
    if (!value) throw new AppError(501, "Google Drive redirect URI is not configured", "google_drive_not_configured");
    return value;
  }

  private clientIdOptional() {
    return this.env.GOOGLE_DRIVE_CLIENT_ID ?? this.env.GOOGLE_CLIENT_ID;
  }

  private clientSecretOptional() {
    return this.env.GOOGLE_DRIVE_CLIENT_SECRET ?? this.env.GOOGLE_CLIENT_SECRET;
  }

  private redirectUriOptional() {
    return this.env.GOOGLE_DRIVE_REDIRECT_URI ?? this.env.GOOGLE_REDIRECT_URI;
  }

  private parseState(rawState: string): OAuthStatePayload {
    try {
      const parsed = JSON.parse(Buffer.from(rawState, "base64url").toString("utf8")) as OAuthStatePayload;
      if (
        !parsed ||
        typeof parsed.connectionId !== "string" ||
        typeof parsed.nonce !== "string" ||
        typeof parsed.sig !== "string"
      ) {
        throw new Error("invalid");
      }
      return parsed;
    } catch {
      throw new AppError(400, "Invalid Google Drive OAuth state", "google_drive_oauth_invalid_state");
    }
  }

  private verifyStateAgainstConnection(connection: ProjectDriveConnection, state: OAuthStatePayload) {
    const raw = `${state.connectionId}:${state.nonce}`;
    const expectedSig = crypto.createHmac("sha256", this.env.CONNECTOR_OAUTH_STATE_SECRET).update(raw).digest("hex");
    if (!constantTimeEqual(expectedSig, state.sig)) {
      throw new AppError(400, "Google Drive OAuth state signature is invalid", "google_drive_oauth_invalid_signature");
    }
    const metadata = readRecord(connection.metadataJson);
    const expiresAt = readString(metadata["nonceExpiresAt"]);
    const pendingNonceHash = readString(metadata["pendingNonceHash"]);
    if (!expiresAt || !(new Date(expiresAt).getTime() > Date.now())) {
      throw new AppError(400, "Google Drive OAuth state expired", "google_drive_oauth_state_expired");
    }
    if (!pendingNonceHash || !constantTimeEqual(pendingNonceHash, this.hash(state.nonce))) {
      throw new AppError(400, "Google Drive OAuth nonce mismatch", "google_drive_oauth_nonce_mismatch");
    }
  }

  private resolveMaxFiles(input: number | undefined, syncType: string) {
    if (input) return Math.min(input, this.env.GOOGLE_DRIVE_FULL_SYNC_MAX_FILES);
    if (syncType === "incremental" || syncType === "webhook") return this.env.GOOGLE_DRIVE_INCREMENTAL_SYNC_MAX_FILES;
    return this.env.GOOGLE_DRIVE_FULL_SYNC_MAX_FILES;
  }

  private hash(value: string) {
    return crypto.createHash("sha256").update(value).digest("hex");
  }

  private statusLimitations(configured: boolean, connection: ProjectDriveConnection | null) {
    const limitations: string[] = [];
    if (!configured) limitations.push("Google Drive OAuth env vars are not configured.");
    if (!this.webhooksAvailable()) limitations.push("Drive watch webhooks are unavailable; manual and incremental sync remain available.");
    if (this.requireExplicitSyncRoots()) limitations.push("Managers must choose the Drive files or folders Socrates may access; unselected sources are off-limits for the team.");
    if (connection?.accessMode === "full_drive") limitations.push("Full Drive uses restricted Google scopes and may require Google verification before broad rollout.");
    limitations.push("Google Drive is read-only; create/edit/share/comment actions are disabled.");
    return limitations;
  }

  private toConnectionDto(connection: ProjectDriveConnection, statusOverride?: string, lastErrorOverride?: string) {
    return {
      id: connection.id,
      projectId: connection.projectId,
      provider: connection.provider,
      accountLabel: connection.googleAccountEmail ?? "Google Drive",
      status: statusOverride ?? connection.status,
      accessMode: connection.accessMode,
      connectedAt: connection.connectedAt?.toISOString() ?? null,
      lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
      lastError: diagnosticMessage("drive", lastErrorOverride ?? connection.lastErrorCode ?? connection.lastErrorMessage)
    };
  }

  private toSyncRunDto(run: ProjectDriveSyncRun) {
    const errorCode = run.errorCode === "needs_reauth" ? "needs_reauth"
      : run.errorCode || run.errorMessage || run.status === "failed" ? "sync_failed" : null;
    return {
      id: run.id,
      connectionId: run.connectionId,
      syncType: run.syncType,
      status: run.status,
      filesScanned: run.filesScanned,
      filesDownloaded: run.filesDownloaded,
      filesIndexed: run.filesIndexed,
      filesSkipped: run.filesSkipped,
      filesFailed: run.filesFailed,
      errorCode,
      errorMessage: diagnosticMessage("drive", errorCode),
      startedAt: run.startedAt?.toISOString() ?? null,
      finishedAt: run.finishedAt?.toISOString() ?? null,
      createdAt: run.createdAt.toISOString()
    };
  }

  private toFileDto(file: ProjectDriveFile) {
    return {
      id: file.id,
      projectId: file.projectId,
      driveProviderFileId: file.driveFileId,
      name: file.name,
      mimeType: file.mimeType,
      webViewLink: file.webViewLink,
      iconLink: file.iconLink,
      ownersSummary: file.ownersSummary,
      lastModifyingUserSummary: file.lastModifyingUserSummary,
      createdTime: file.createdTime?.toISOString() ?? null,
      modifiedTime: file.modifiedTime?.toISOString() ?? null,
      size: file.size?.toString() ?? null,
      sharedDrive: file.sharedDrive,
      indexStatus: file.indexStatus,
      documentId: file.documentId,
      documentVersionId: file.documentVersionId,
      lastIndexedAt: file.lastIndexedAt?.toISOString() ?? null,
      lastError: diagnosticMessage("driveFile", file.lastError),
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
          },
      source: "google_drive"
    };
  }

  private assertReleaseValidated() {
    if (!isProviderReleaseValidated(this.env, "google_drive")) {
      throw new AppError(
        409,
        "Google Drive actions are unavailable until live provider validation passes",
        PROVIDER_RELEASE_VALIDATION_REASON,
        { provider: "google_drive" }
      );
    }
  }
}

function normalizeDriveFile(file: GoogleDriveFileMetadata): Required<Pick<GoogleDriveFileMetadata, "id" | "name" | "mimeType">> & GoogleDriveFileMetadata {
  const id = file.id ?? "";
  return {
    ...file,
    id,
    name: file.name ?? id,
    mimeType: file.mimeType ?? "application/octet-stream"
  };
}

function normalizeBlobContentType(mimeType: string) {
  if (mimeType === "application/vnd.ms-excel") return "text/csv";
  return mimeType;
}

function extensionForContentType(contentType: string, existingName?: string) {
  if (existingName && /\.[a-z0-9]{1,12}$/i.test(existingName)) return "";
  if (contentType === "application/pdf") return ".pdf";
  if (contentType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return ".docx";
  if (contentType === "text/csv" || contentType === "application/csv") return ".csv";
  if (contentType === "text/markdown") return ".md";
  if (contentType === "text/plain") return ".txt";
  return ".txt";
}

function safeBaseName(name: string) {
  const cleaned = name.split(/[\\/]/).pop()?.replace(/[^\w.\- ]+/g, "_").trim() ?? "drive-file";
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "drive-file";
}

function safeReturnTo(value?: string) {
  if (!value) return "/connectors";
  if (!value.startsWith("/") || value.startsWith("//")) return "/connectors";
  return value.slice(0, 300);
}

function safeUrl(value?: string) {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function summarizePeople(people?: Array<{ displayName?: string; emailAddress?: string }>) {
  if (!people || people.length === 0) return null;
  return people.slice(0, 3).map((person) => person.displayName ?? person.emailAddress ?? "Drive user").join(", ");
}

function summarizePerson(person?: { displayName?: string; emailAddress?: string }) {
  return person?.displayName ?? person?.emailAddress ?? null;
}

function countStatus(rows: Array<{ indexStatus: ProjectDriveFileIndexStatus; _count: number }>, status: ProjectDriveFileIndexStatus) {
  return rows.find((row) => row.indexStatus === status)?._count ?? 0;
}

function resetSyncCounters(counters: SyncCounters) {
  counters.filesScanned = 0;
  counters.filesDownloaded = 0;
  counters.filesIndexed = 0;
  counters.filesSkipped = 0;
  counters.filesFailed = 0;
}

function isActiveDriveSync(status: string | null | undefined) {
  return ["running", "queued", "pending", "syncing", "in_progress"].includes((status ?? "").toLowerCase());
}

function isFailedDriveSync(status: string | null | undefined) {
  return /fail|error|cancel|timed_out/i.test(status ?? "");
}

function isFreshDriveSync(run: ProjectDriveSyncRun) {
  if (!isActiveDriveSync(run.status) || run.finishedAt) return false;
  const startedAt = new Date(run.startedAt ?? run.createdAt).getTime();
  if (Number.isNaN(startedAt)) return false;
  const ageMs = Date.now() - startedAt;
  return ageMs >= 0 && ageMs < FRESH_SYNC_WINDOW_MS;
}

function isGoogleAuthFailure(error: unknown) {
  if (error instanceof AppError) {
    return error.statusCode === 401 || error.code === "google_drive_needs_reauth" || error.code === "google_drive_credentials_missing";
  }
  // Only classify old adapter failures in memory. Never store their contents.
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b401\b|unauthorized|invalid_grant|revoked|credentials are missing|google_drive_needs_reauth|google_drive_credentials_missing/i.test(text);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const header = Array.isArray(value) ? value[0] : value;
  return typeof header === "string" && header.trim().length > 0 ? header : undefined;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function escapeDriveQueryValue(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function constantTimeEqual(expected: string, actual: string) {
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

// Inspect provider details only long enough to choose the recovery path.
async function driveResponseError(response: Response, canResetCursor: boolean) {
  const description = await response.text().catch(() => "");
  if (response.status === 401 || /invalid_grant|unauthorized|revoked|authError/i.test(description)) {
    return new AppError(401, "Google Drive must be reconnected before syncing.", "google_drive_needs_reauth");
  }
  if (canResetCursor && (response.status === 410 || (response.status === 400 && /invalid/i.test(description)))) {
    return new AppError(410, "The Drive change token expired.", "google_drive_cursor_expired");
  }
  return new AppError(502, "Google Drive request failed.", "google_drive_request_failed");
}
