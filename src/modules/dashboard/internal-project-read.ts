import type { FastifyRequest } from "fastify";
import { internalAuthGuard } from "../../app/auth.js";
import { unavailableEvidence } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { dashboardSnapshot, dashboardSourceVersions, verifyDashboardViewer } from "./delivery.js";

type Read<T> = (request: FastifyRequest, retry: boolean) => Promise<T>;

// Read-only operations. The original scope and viewer must still match
// after the last await, even for empty pages and counts. A busy cluster
// gets one retry against just this project's source versions. Exclude only
// response-clock fields from comparison. A lazy first publication must
// disable all writes when retry is true.
export async function verifyInternalProjectRead<T>(
  request: FastifyRequest, read: Read<T>, comparable: (result: T) => unknown = result => result
) {
  const grant = request.projectAuthorization;
  const { userId, orgId } = request.authUser!;
  const { projectId } = request.params as { projectId?: string };
  if (!grant || !grant.isActive || grant.userId !== userId || grant.projectId !== projectId ||
      grant.projectRole === "client") throw unavailableEvidence();
  const db = request.appContext.prisma;
  const ids = [grant.projectId];
  const before = await dashboardSnapshot(db);
  const result = await read(request, false);
  if (await verifyDashboardViewer(db, userId, orgId, false, ids, false, grant) === before) return result;
  const scoped = await dashboardSourceVersions(db, orgId, userId, ids);
  const current = await read(request, true);
  if (lineageDigest(comparable(current)) !== lineageDigest(comparable(result)) ||
      await verifyDashboardViewer(db, userId, orgId, false, ids, true, grant) !== scoped) {
    throw unavailableEvidence();
  }
  return current;
}

export function internalProjectRead<T>(read: Read<T>, comparable?: (result: T) => unknown) {
  return internalAuthGuard(request => verifyInternalProjectRead(request, read, comparable));
}
