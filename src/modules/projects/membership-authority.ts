import { Prisma, type PrismaClient, type ProjectJoinCode, type ProjectMember } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";

type LockedProject = { id: string; orgId: string; name: string };
type Grant = Pick<ProjectMember, "projectRole" | "isActive" | "canApproveTruthChanges">;

// All grant writers, including invitation redemption, acquire this lock first.
// Read the grants in a subsequent statement, using the snapshot after the wait.
export async function lockMembershipProject(tx: Prisma.TransactionClient, projectId: string) {
  const [project] = await tx.$queryRaw<LockedProject[]>`
    SELECT id, org_id AS "orgId", name FROM projects
    WHERE id = ${projectId}::uuid AND status = 'active' FOR UPDATE`;
  if (!project) throw new AppError(403, "Project access denied", "project_access_denied");
  return project;
}

export async function lockProjectManager(
  tx: Prisma.TransactionClient,
  project: LockedProject,
  actorUserId: string,
  membershipId: string | null = null
) {
  const [manager] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT pm.id FROM project_members pm
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = ${project.orgId}::uuid
    WHERE pm.project_id = ${project.id}::uuid AND pm.user_id = ${actorUserId}::uuid
      AND pm.project_role = 'manager' AND pm.is_active AND u.is_active AND m.is_active
      AND m.workspace_role_default <> 'client'
      AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
    FOR SHARE OF pm, u, m`;
  if (!manager) throw new AppError(403, "Manager access required", "manager_access_required");
}

// Sessionless local installation identities and trusted calls still require
// the live project grant. For signed sessions, check again at commit so logout
// during a target or audit wait rolls the entire transaction back.
async function verifySession(
  tx: Prisma.TransactionClient,
  identity: ReturnType<typeof currentAuthenticatedRequest>,
  pinUntilCommit: boolean
) {
  if (identity?.sessionId) {
    const [session] = await tx.$queryRaw<Array<{ expiresAt: Date }>>(Prisma.sql`
      SELECT expires_at AS "expiresAt" FROM refresh_tokens
      WHERE session_id = ${identity.sessionId}::uuid
        AND user_id = ${identity.userId}::uuid AND org_id = ${identity.orgId}::uuid
        AND revoked_at IS NULL AND replaced_at IS NULL AND reuse_detected_at IS NULL
        AND expires_at > clock_timestamp()
      ${pinUntilCommit ? Prisma.sql`FOR SHARE` : Prisma.empty}`);
    if (!session || !(session.expiresAt.getTime() > Date.now())) {
      throw new AppError(401, "Session has been revoked or expired", "session_revoked");
    }
  }
  if (identity?.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
    throw new AppError(401, "Access token has expired", "access_token_expired");
  }
}

// A creator receives the first manager grant, so there is no project row
// to authorize yet. Check the target workspace's current membership (which
// need not be the user's default organization). Pin it and the session only
// at commit so a demotion or logout during a slow audit can take effect.
export function withProjectCreator<T>(
  prisma: PrismaClient,
  orgId: string,
  actorUserId: string,
  change: (tx: Prisma.TransactionClient) => Promise<T>
) {
  const identity = currentAuthenticatedRequest();
  if (identity && (identity.orgId !== orgId || identity.userId !== actorUserId)) {
    throw new AppError(403, "Project access denied", "project_access_denied");
  }
  return prisma.$transaction(async tx => {
    const authorize = async (pin: boolean) => {
      const [manager] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT m.id FROM organization_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.organization_id = ${orgId}::uuid AND u.id = ${actorUserId}::uuid
          AND m.is_active AND u.is_active AND m.workspace_role_default = 'manager'
          ${identity?.organizationMembershipId ? Prisma.sql`AND m.id = ${identity.organizationMembershipId}::uuid` : Prisma.empty}
        ${pin ? Prisma.sql`FOR SHARE OF m, u` : Prisma.empty}`);
      if (!manager) throw new AppError(403, "Workspace manager access required", "manager_access_required");
      await verifySession(tx, identity, pin);
    };
    await authorize(false);
    const result = await change(tx);
    await authorize(true);
    return result;
  }, { isolationLevel: "ReadCommitted" });
}

export function withMembershipManager<T>(
  prisma: PrismaClient,
  projectId: string,
  actorUserId: string,
  change: (tx: Prisma.TransactionClient, project: LockedProject) => Promise<T>
) {
  const identity = currentAuthenticatedRequest();
  return prisma.$transaction(async tx => {
    const project = await lockMembershipProject(tx, projectId);
    if (identity && (identity.orgId !== project.orgId || identity.userId !== actorUserId)) {
      throw new AppError(403, "Project access denied", "project_access_denied");
    }
    await lockProjectManager(tx, project, actorUserId, identity?.organizationMembershipId);
    await verifySession(tx, identity, false);
    const result = await change(tx, project);
    await verifySession(tx, identity, true);
    return result;
  }, { isolationLevel: "ReadCommitted" });
}

export type MailBinding = {
  id: string; accountLabel: string; credentialsRef: string; updatedAt: Date;
};

type IssuedInvite = Pick<ProjectJoinCode, "id" | "orgId" | "codeHash" | "linkTokenHash" | "invitedEmail" |
  "projectRole" | "canApproveTruthChanges" | "expiresAt" | "linkTokenExpiresAt">;

function teamGrant(userId: string) {
  const identity = currentAuthenticatedRequest();
  if (identity && identity.userId !== userId) throw new AppError(403, "Project access denied", "project_access_denied");
  return Prisma.sql`
    FROM projects p JOIN project_members pm ON pm.project_id = p.id
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    WHERE u.id = ${userId}::uuid AND u.is_active AND pm.is_active AND m.is_active
      AND pm.project_role IN ('manager', 'dev') AND m.workspace_role_default <> 'client'
      AND p.status <> 'archived'
      ${identity ? Prisma.sql`AND p.org_id = ${identity.orgId}::uuid` : Prisma.empty}
      ${identity?.organizationMembershipId ? Prisma.sql`AND m.id = ${identity.organizationMembershipId}::uuid` : Prisma.empty}
      ${identity?.sessionId ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM refresh_tokens r WHERE r.session_id = ${identity.sessionId}::uuid
          AND r.user_id = u.id AND r.org_id = p.org_id AND r.revoked_at IS NULL
          AND r.replaced_at IS NULL AND r.reuse_detected_at IS NULL AND r.expires_at > clock_timestamp()
      )` : Prisma.empty}`;
}

// Call as the final step inside a write transaction. Never pin rows across
// remote storage, inference, or an audit wait. A session can be revoked while
// the principal is waiting for its grant, so lock and recheck that row last.
export async function pinTeamAccess(
  tx: Prisma.TransactionClient, projectId: string, userId: string,
  role: "internal" | "manager", orgId?: string
): Promise<void> {
  const identity = currentAuthenticatedRequest();
  const [grant] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT pm.id ${teamGrant(userId)} AND p.id = ${projectId}::uuid
      ${orgId !== undefined ? Prisma.sql`AND p.org_id = ${orgId}::uuid` : Prisma.empty}
      ${role === "manager" ? Prisma.sql`AND pm.project_role = 'manager'` : Prisma.empty}
    FOR SHARE OF p, pm, u, m`);
  if (!grant) throw new AppError(403, "Project access denied", "project_access_denied");
  await verifySession(tx, identity, true);
}

function verifyAccessExpiry() {
  const expiry = currentAuthenticatedRequest()?.accessExpiresAt;
  if (expiry !== undefined && !(expiry * 1000 > Date.now())) {
    throw new AppError(401, "Access token has expired", "access_token_expired");
  }
}

export async function listTeamProjects(db: Prisma.TransactionClient, userId: string, orgId: string) {
  const rows = await db.$queryRaw<Array<{
    id: string; name: string; slug: string; description: string | null; projectRole: "manager" | "dev"
  }>>(Prisma.sql`
    SELECT p.id, p.name, p.slug, p.description, pm.project_role::text AS "projectRole"
    ${teamGrant(userId)} AND p.org_id = ${orgId}::uuid ORDER BY p.created_at DESC`);
  verifyAccessExpiry();
  return rows;
}

// One fresh statement binds the principal, session, exact invitation and
// sender together. No database lock is held across a vault or network wait.
export async function assertTeamAccess(db: Prisma.TransactionClient, projectId: string, userId: string,
  role: "manager" | "internal", invite?: IssuedInvite, sender?: MailBinding, orgId?: string) {
  const [grant] = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT pm.id ${teamGrant(userId)} AND p.id = ${projectId}::uuid
    ${role === "manager" ? Prisma.sql`AND pm.project_role = 'manager'` : Prisma.empty}
    ${orgId !== undefined ? Prisma.sql`AND p.org_id = ${orgId}::uuid` : Prisma.empty}
    ${invite ? Prisma.sql`AND p.status = 'active' AND p.org_id = ${invite.orgId}::uuid AND EXISTS (
      SELECT 1 FROM project_join_codes j
      WHERE j.project_id = p.id AND j.org_id = p.org_id AND j.id = ${invite.id}::uuid AND j.created_by = u.id
        AND j.code_hash = ${invite.codeHash} AND j.link_token_hash = ${invite.linkTokenHash}
        AND j.invited_email = ${invite.invitedEmail} AND j.project_role::text = ${invite.projectRole}
        AND j.can_approve_truth_changes = ${invite.canApproveTruthChanges}
        AND j.revoked_at IS NULL AND j.max_uses = 1 AND j.use_count = 0
        AND j.expires_at = ${invite.expiresAt} AND j.link_token_expires_at = ${invite.linkTokenExpiresAt}
        AND j.expires_at > clock_timestamp() AND j.link_token_expires_at > clock_timestamp()
    )` : Prisma.empty}
    ${sender ? Prisma.sql`AND EXISTS (
      SELECT 1 FROM communication_connectors c
      WHERE c.id = ${sender.id}::uuid AND c.project_id = p.id AND c.provider = 'gmail'
        AND c.status IN ('connected','syncing') AND c.credentials_ref = ${sender.credentialsRef}
        AND c.account_label = ${sender.accountLabel} AND c.updated_at = ${sender.updatedAt}
    )` : Prisma.empty}`);
  verifyAccessExpiry();
  if (!grant || (invite && !(invite.expiresAt.getTime() > Date.now()))) {
    throw new AppError(403, "Project access denied", "project_access_denied");
  }
}

type EffectiveGrant = Pick<ProjectMember, "id" | "userId" | "projectRole" | "canApproveTruthChanges"> & { orgId: string };
export type EffectiveProjectGrants = ReadonlyMap<string, EffectiveGrant>;

// The assigned role is retained for management. Only the effective grant in
// this project and this organization may drive a badge or a current action.
// Paused projects remain readable, but decisions require an active project.
export async function effectiveProjectGrants(
  db: Prisma.TransactionClient,
  projectId: string,
  userId: string | null = null
): Promise<EffectiveProjectGrants> {
  const rows = await db.$queryRaw<EffectiveGrant[]>`
    /* effective project grants */
    SELECT pm.id, pm.user_id AS "userId", p.org_id AS "orgId", pm.project_role::text AS "projectRole",
      (p.status = 'active' AND (pm.project_role = 'manager' OR
        (pm.project_role = 'dev' AND pm.can_approve_truth_changes))) AS "canApproveTruthChanges"
    FROM project_members pm
    JOIN projects p ON p.id = pm.project_id
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    WHERE pm.project_id = ${projectId}::uuid AND (${userId}::uuid IS NULL OR pm.user_id = ${userId}::uuid)
      AND p.status <> 'archived' AND pm.is_active AND u.is_active AND m.is_active
      AND (pm.project_role = 'client' OR m.workspace_role_default <> 'client')`;
  return new Map(rows.map(row => [row.userId, row]));
}

export function matchingGrant(
  member: Pick<ProjectMember, "id" | "userId" | "projectRole" | "isActive">,
  grants: EffectiveProjectGrants
) {
  const grant = grants.get(member.userId);
  return member.isActive && grant?.id === member.id && grant.projectRole === member.projectRole ? grant : undefined;
}

export async function lockMembershipTarget(
  tx: Prisma.TransactionClient,
  orgId: string,
  target: { userId: string } | { normalizedEmail: string },
  targetRole: ProjectMember["projectRole"]
) {
  const userId = "userId" in target ? target.userId : null;
  const email = "normalizedEmail" in target ? target.normalizedEmail : null;
  const [user] = await tx.$queryRaw<Array<{ id: string; workspaceRoleDefault: string }>>`
    SELECT u.id, m.workspace_role_default::text AS "workspaceRoleDefault" FROM users u
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = ${orgId}::uuid
    WHERE (u.id = ${userId}::uuid OR u.normalized_email = ${email})
      AND u.is_active AND m.is_active
    FOR SHARE OF u, m`;
  if (!user) throw new AppError(404, "User not found in organization", "project_member_user_not_found");
  if (user.workspaceRoleDefault === "client" && targetRole !== "client") {
    throw new AppError(403, "Client users must use the client portal", "client_internal_access_forbidden");
  }
  return user;
}

function canApprove(grant: Grant) {
  return grant.isActive && (grant.projectRole === "manager" ||
    (grant.projectRole === "dev" && grant.canApproveTruthChanges));
}

export async function protectLastGrant(
  tx: Prisma.TransactionClient,
  project: LockedProject,
  existing: Grant & { id: string },
  next: Grant
) {
  const losesManager = existing.isActive && existing.projectRole === "manager" &&
    (!next.isActive || next.projectRole !== "manager");
  if (!losesManager && !(canApprove(existing) && !canApprove(next))) return;

  // A live manager is also an approver. An explicit delegation can satisfy
  // only the approval requirement, never the manager requirement.
  const [replacement] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT pm.id FROM project_members pm
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = ${project.orgId}::uuid
    WHERE pm.project_id = ${project.id}::uuid AND pm.id <> ${existing.id}::uuid
      AND pm.is_active AND u.is_active AND m.is_active AND m.workspace_role_default <> 'client'
      AND (pm.project_role = 'manager' OR
        (${!losesManager} AND pm.project_role = 'dev' AND pm.can_approve_truth_changes))
    LIMIT 1 FOR SHARE OF pm, u, m`;
  if (replacement) return;
  if (losesManager) {
    throw new AppError(409, "Project must keep at least one active manager", "project_final_manager_required");
  }
  throw new AppError(409, "Project must keep at least one active truth approver", "project_final_truth_approver_required");
}
