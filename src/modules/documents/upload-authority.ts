import type { Prisma, ProjectRole, WorkspaceRoleDefault } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { canProjectMemberUploadContext, type MvpPolicyEnv } from "../../lib/mvp/policy.js";

type UploadGrant = { projectRole: ProjectRole; workspaceRoleDefault: WorkspaceRoleDefault; isActive: boolean };

// Upload, lookup, reprocess and archive share one project policy. Their HTTP
// guard can precede a long upload or a lock wait. Recheck at commit.
// Internal jobs have no signed request and retain their own service checks.
export async function lockUploadAuthority(
  tx: Prisma.TransactionClient,
  env: MvpPolicyEnv | undefined,
  projectId: string,
  orgId: string,
  actorUserId: string
) {
  const identity = currentAuthenticatedRequest();
  if (!identity) return;
  if (identity.userId !== actorUserId || identity.orgId !== orgId) {
    throw new AppError(403, "Project access denied", "project_access_denied");
  }
  const membershipId = identity.organizationMembershipId ?? null;
  const [grant] = await tx.$queryRaw<UploadGrant[]>`
    SELECT pm.project_role::text AS "projectRole", pm.is_active AS "isActive",
           m.workspace_role_default::text AS "workspaceRoleDefault"
    FROM project_members pm
    JOIN projects p ON p.id = pm.project_id
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${actorUserId}::uuid
      AND p.org_id = ${orgId}::uuid AND p.status <> 'archived'
      AND pm.is_active AND u.is_active AND m.is_active
      AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
    FOR SHARE OF pm, p, u, m`;
  // Project roles grant upload rights. The live workspace role still rules
  // out clients, exactly as it does for the initial project service check.
  if (!grant || !canProjectMemberUploadContext(env, grant)) {
    throw new AppError(403, "Project upload access denied", "project_access_denied");
  }
  if (identity.sessionId) {
    const [session] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT expires_at AS "expiresAt" FROM refresh_tokens
      WHERE session_id = ${identity.sessionId}::uuid
        AND user_id = ${actorUserId}::uuid AND org_id = ${orgId}::uuid
        AND revoked_at IS NULL AND reuse_detected_at IS NULL AND replaced_at IS NULL
        AND expires_at > clock_timestamp()
      FOR SHARE`;
    // A lock wait can outlast the row's expiry, even if it wasn't modified.
    if (!session || !(session.expiresAt.getTime() > Date.now())) {
      throw new AppError(401, "Session has been revoked", "session_revoked");
    }
  }
  if (identity.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
    throw new AppError(401, "Access token has expired", "access_token_expired");
  }
}
