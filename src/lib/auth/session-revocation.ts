import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "./request-context.js";

// Call after locking the account, in a separate Read Committed statement.
// A prior logout can have won the same lock while the caller was hashing
// credentials. A rotated child remains eligible only within the same active
// family, organization and membership. Keep the expiry check usable after
// the mutation itself has intentionally revoked the authorizing family.
export async function lockAccountSession(db: Prisma.TransactionClient, userId: string, orgId: string) {
  const request = currentAuthenticatedRequest();
  if (!request) return; // Internal account operations do not carry an HTTP grant.
  const denied = () => new AppError(401, "The session is no longer active", "session_revoked");
  if (!request.sessionId || !request.organizationMembershipId || request.userId !== userId || request.orgId !== orgId ||
      !Number.isFinite(request.accessExpiresAt)) throw denied();
  const [grant] = await db.$queryRaw<{ expiresAt: Date }[]>`
    SELECT r.expires_at AS "expiresAt"
    FROM public.refresh_tokens r
    JOIN public.organization_memberships m ON m.user_id = r.user_id AND m.organization_id = r.org_id
    JOIN public.users u ON u.id = r.user_id
    WHERE r.user_id = ${userId}::uuid AND r.org_id = ${orgId}::uuid
      AND r.session_id = ${request.sessionId}::uuid AND m.id = ${request.organizationMembershipId}::uuid
      AND m.is_active AND u.is_active AND r.revoked_at IS NULL AND r.replaced_at IS NULL
      AND r.reuse_detected_at IS NULL AND r.expires_at > clock_timestamp()
    LIMIT 1 FOR SHARE OF r, m`;
  if (!grant) throw denied();
  const end = Math.min(grant.expiresAt.getTime(), request.accessExpiresAt! * 1000);
  const check = () => { if (!(end > Date.now())) throw denied(); };
  check();
  return check;
}

// Rotation and workspace switches take a SHARE lock on this user before
// claiming the parent. Serialize destructive operations with that lock, then
// use a fresh Read Committed statement to see every committed child. A single
// UPDATE that waits on the old token cannot see rows inserted during its wait.
export async function revokeSessionRows(
  db: PrismaClient, userId: string, mutation: Prisma.RefreshTokenUpdateManyArgs, actorOrgId?: string
) {
  return db.$transaction(async tx => {
    const [account] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM public.users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    if (!account) return { count: 0 };
    // Family logout and reuse detection must still revoke expired grants.
    // Account management actions require a currently authorized initiator.
    const check = actorOrgId ? await lockAccountSession(tx, userId, actorOrgId) : undefined;
    const result = await tx.refreshToken.updateMany({
      ...mutation, where: { ...mutation.where, userId }
    });
    check?.();
    return result;
  }, { isolationLevel: "ReadCommitted" });
}
