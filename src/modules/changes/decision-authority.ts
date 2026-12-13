import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { requireAuthorizedProjectRole, requireAuthorizedTruthApprover, type ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";

// Run after the proposal claim, which can block behind another transaction.
// A revocation that committed during the wait must win. Shared locks keep this
// decision's authority stable until the audit and all local effects commit.
export async function lockDecisionAuthority(
  tx: Prisma.TransactionClient,
  projectId: string,
  orgId: string,
  actorUserId: string
) {
  return lockProjectActor(tx, projectId, orgId, actorUserId, requireAuthorizedTruthApprover);
}

// An owner edit requires the same live actor and signed session as a
// decision, but does not grant or require the ability to approve truth.
export function lockInternalProjectActor(
  tx: Prisma.TransactionClient, projectId: string, orgId: string, actorUserId: string
) {
  return lockProjectActor(tx, projectId, orgId, actorUserId,
    member => requireAuthorizedProjectRole(member, ["manager", "dev"]));
}

async function lockProjectActor<T>(
  tx: Prisma.TransactionClient, projectId: string, orgId: string, actorUserId: string,
  authorize: (member: ActiveProjectAuthorization | undefined) => T
) {
  const identity = currentAuthenticatedRequest();
  if (identity && (identity.userId !== actorUserId || identity.orgId !== orgId)) {
    throw new AppError(403, "Project access denied", "project_access_denied");
  }
  const membershipId = identity?.organizationMembershipId ?? null;
  const [membership] = await tx.$queryRaw<ActiveProjectAuthorization[]>`
    SELECT pm.id, pm.project_id AS "projectId", pm.user_id AS "userId",
      pm.project_role::text AS "projectRole", pm.is_active AS "isActive",
      pm.can_approve_truth_changes AS "canApproveTruthChanges"
    FROM project_members pm
      JOIN projects p ON p.id = pm.project_id
      JOIN users u ON u.id = pm.user_id
      JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${actorUserId}::uuid
      AND p.org_id = ${orgId}::uuid AND p.status = 'active'
      AND m.workspace_role_default <> 'client' AND pm.is_active AND u.is_active AND m.is_active
      AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
    FOR SHARE OF pm, p, u, m`;
  const grant = authorize(membership);

  // Trusted service calls and local installation identities can be sessionless.
  if (identity?.sessionId) {
    const [session] = await tx.$queryRaw<Array<{ id: string; expiresAt: Date }>>`
      SELECT id, expires_at AS "expiresAt" FROM refresh_tokens
      WHERE session_id = ${identity.sessionId}::uuid
        AND user_id = ${actorUserId}::uuid AND org_id = ${orgId}::uuid
        AND revoked_at IS NULL AND reuse_detected_at IS NULL AND replaced_at IS NULL
        AND expires_at > clock_timestamp()
      FOR SHARE`;
    if (!session || !(session.expiresAt.getTime() > Date.now())) {
      throw new AppError(401, "Session has been revoked or expired", "session_revoked");
    }
  }
  if (identity?.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
    throw new AppError(401, "Access token has expired", "access_token_expired");
  }
  return grant;
}
