import { AsyncLocalStorage } from "node:async_hooks";

type RequestIdentity = Readonly<{
  userId: string;
  orgId: string;
  organizationMembershipId?: string;
  sessionId?: string;
  accessExpiresAt?: number;
}>;

const requests = new AsyncLocalStorage<RequestIdentity>();

// Keep credentials and the request itself out of the async scope. Authorization
// decisions still use the current database state, never a cached role or grant.
export function withAuthenticatedRequest<T>(identity: RequestIdentity, run: () => T): T {
  const { userId, orgId, organizationMembershipId, sessionId, accessExpiresAt } = identity;
  return requests.run(Object.freeze({ userId, orgId, organizationMembershipId, sessionId, accessExpiresAt }), run);
}

export function currentAuthenticatedRequest() {
  return requests.getStore();
}
