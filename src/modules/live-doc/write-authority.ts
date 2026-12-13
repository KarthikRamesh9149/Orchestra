import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";

// Live Doc allows both managers and developers, independently of the upload
// policy. A request may have waited on the source, draft or final audit.
// Pin the grant after those writes so an intervening revocation wins.
export async function lockLiveDocWriter(
  tx: Prisma.TransactionClient, projectId: string, actorUserId: string,
  member: { project: { orgId: string }; projectRole: "manager" | "dev" }
) {
  const identity = currentAuthenticatedRequest();
  const { orgId } = member.project;
  const denied = () => new AppError(403, "Project edit access changed", "project_access_denied");
  if (identity && (identity.userId !== actorUserId || identity.orgId !== orgId)) throw denied();
  const membershipId = identity?.organizationMembershipId ?? null;
  const [grant] = await tx.$queryRaw<Array<{ projectRole: string }>>`
    SELECT pm.project_role::text AS "projectRole"
    FROM project_members pm
    JOIN projects p ON p.id = pm.project_id
    JOIN users u ON u.id = pm.user_id
    JOIN organization_memberships m ON m.organization_id = p.org_id AND m.user_id = u.id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${actorUserId}::uuid
      AND p.org_id = ${orgId}::uuid AND p.status <> 'archived'
      AND pm.is_active AND u.is_active AND m.is_active
      AND pm.project_role IN ('manager','dev') AND m.workspace_role_default <> 'client'
      AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
    FOR SHARE OF pm, p, u, m`;
  if (!grant || grant.projectRole !== member.projectRole) throw denied();

  // Local installation identities can be sessionless. Signed sessions must
  // remain live until commit, including time spent validating source pins.
  let sessionExpiry: number | undefined;
  if (identity?.sessionId) {
    const [session] = await tx.$queryRaw<Array<{ expiresAt: Date }>>`
      SELECT expires_at AS "expiresAt" FROM refresh_tokens
      WHERE session_id = ${identity.sessionId}::uuid AND org_id = ${orgId}::uuid
        AND user_id = ${actorUserId}::uuid AND revoked_at IS NULL
        AND reuse_detected_at IS NULL AND replaced_at IS NULL AND expires_at > clock_timestamp()
      FOR SHARE`;
    sessionExpiry = session?.expiresAt.getTime() ?? 0;
  }
  const verifyExpiry = () => {
    if (sessionExpiry !== undefined && !(sessionExpiry > Date.now())) {
      throw new AppError(401, "Session has been revoked or expired", "session_revoked");
    }
    if (identity?.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
      throw new AppError(401, "Access token has expired", "access_token_expired");
    }
  };
  verifyExpiry();
  return verifyExpiry;
}
