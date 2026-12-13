import { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import type { ClientSharesService } from "./client-shares.service.js";

type Scope = Awaited<ReturnType<ClientSharesService["resolveShareByToken"]>>;
type Db = Prisma.TransactionClient;
const unavailable = () => new AppError(404, "Client share not found", "client_share_not_found");

// The share graph admits only current project documents and their
// permitted derivatives. Keep the fallback digest scoped to those tables.
// The public token is independent from an internal user's session.
const sources = [
  "documents", "document_versions", "document_sections", "document_chunks", "artifact_versions",
  "brain_nodes", "brain_edges", "brain_section_links", "spec_change_proposals", "spec_change_links",
  "decision_records", "project_drive_connections", "project_drive_sync_roots", "project_drive_files",
  "project_notion_resources", "communication_connectors"
] as const;

function sourceVersions(projectId: string) {
  const versions = sources.map(table => Prisma.sql`
    SELECT tableoid, xmin FROM public.${Prisma.raw(table)} WHERE project_id=${projectId}::uuid`);
  return Prisma.sql`(
    WITH version_rows AS (${Prisma.join(versions, " UNION ALL ")}),
    snapshots AS (
      SELECT tableoid AS source, xmin::text AS stamp, count(*) AS n FROM version_rows GROUP BY tableoid, xmin::text
    )
    SELECT encode(sha256(convert_to(COALESCE(string_agg(source::text||'.'||stamp||'.'||n::text,
      ',' ORDER BY source, stamp), ''), 'UTF8')), 'hex') FROM snapshots
  )`;
}

// One statement checks both the original policy and its project. Row locks
// fail closed on concurrent withdrawal instead of serving an old grant
// after waiting. Last-access bookkeeping is not part of the policy.
async function snapshot(db: Db, { share, project }: Scope, terminal: boolean, scoped = false) {
  const [grant] = await db.$queryRaw<{ id: string; snapshot: string }[]>`
    /* client share delivery */
    SELECT s.id, ${scoped ? sourceVersions(project.id) : Prisma.sql`pg_current_snapshot()::text`} AS snapshot
    FROM public.project_client_shares s
    JOIN public.projects p ON p.id = s.project_id AND p.org_id = s.org_id
    WHERE s.id = ${share.id}::uuid AND s.project_id = ${project.id}::uuid AND s.org_id = ${project.orgId}::uuid
      AND s.token_hash = ${share.tokenHash} AND s.name = ${share.name} AND s.status = 'active'
      AND s.revoked_at IS NULL AND s.revoked_by IS NULL
      AND s.expires_at IS NOT DISTINCT FROM ${share.expiresAt}::timestamptz
      AND (s.expires_at IS NULL OR s.expires_at > clock_timestamp())
      AND s.config_json = ${JSON.stringify(share.config)}::jsonb
      AND p.status IN ('active','paused') AND p.status::text = ${project.status} AND p.name = ${project.name}
      AND p.description IS NOT DISTINCT FROM ${project.description}::text
      AND p.preview_url IS NOT DISTINCT FROM ${project.previewUrl}::text
    ${terminal ? Prisma.sql`FOR SHARE OF s,p NOWAIT` : Prisma.empty}`;
  if (grant?.id !== share.id || !grant.snapshot || (share.expiresAt && share.expiresAt.getTime() <= Date.now())) {
    throw unavailable();
  }
  return grant.snapshot;
}

export async function deliverShare<T>(db: Db, scope: Scope, read: (scope: Scope) => Promise<T>,
  comparable: (result: T) => unknown = result => result) {
  const start = await snapshot(db, scope, false);
  const result = await read(scope);
  if (await snapshot(db, scope, true) === start) return result;
  // One stable project-only retry tolerates unrelated transaction traffic.
  const before = await snapshot(db, scope, false, true);
  const current = await read(scope);
  if (lineageDigest(comparable(result)) !== lineageDigest(comparable(current)) ||
      await snapshot(db, scope, true, true) !== before) throw unavailable();
  return current;
}
