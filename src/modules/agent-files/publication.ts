import type { Prisma } from "@prisma/client";
import type { ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { authorizeLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import { dashboardSnapshot, dashboardSourceVersions, verifyDashboardViewer } from "../dashboard/delivery.js";

// One writer per project, including a first generation without a set to lock.
// Never hold the user's membership or login while waiting for the audit. A
// withdrawal that finishes during the wait must be able to abort publication.
export class FilePublication {
  private readonly evidence: LineageRef[][] = [];
  private readonly sets = new Set<string>();
  private archived?: string;
  restrictProviders = false;

  constructor(readonly tx: Prisma.TransactionClient, readonly orgId: string, readonly grant: ActiveProjectAuthorization) {}

  async begin() {
    const key = "agent-files:" + this.grant.projectId;
    await this.tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
  }

  async lockSet(id: string) {
    if (this.sets.has(id)) return;
    const { projectId } = this.grant;
    const rows = await this.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM agent_markdown_file_sets
      WHERE id=${id}::uuid AND project_id=${projectId}::uuid AND org_id=${this.orgId}::uuid
      FOR UPDATE`;
    if (rows[0]?.id !== id) throw unavailableEvidence();
    await this.tx.$queryRaw`SELECT id FROM agent_markdown_files
      WHERE file_set_id=${id}::uuid AND project_id=${projectId}::uuid AND org_id=${this.orgId}::uuid ORDER BY id FOR UPDATE`;
    // Sync metadata, diffs and manual notes must still refer to the exact
    // versions observed before the audit. The set lock fences new inserts.
    await this.tx.$queryRaw`SELECT v.id FROM agent_markdown_file_versions v
      WHERE v.id IN (
        SELECT DISTINCT ON (file_id) id FROM agent_markdown_file_versions
        WHERE file_set_id=${id}::uuid AND project_id=${projectId}::uuid AND org_id=${this.orgId}::uuid
        ORDER BY file_id, version_number DESC
      ) ORDER BY v.id FOR SHARE OF v`;
    this.sets.add(id);
  }

  archive(id: string) {
    this.archived = id;
  }

  observe(refs: LineageRef[]) {
    this.evidence.push(refs);
  }

  // Retry a pure read against selected project sources if another transaction
  // committed during the first pass. No effect or audit is ever run twice.
  async stable<T>(read: () => Promise<T>, terminal = false) {
    const { tx, orgId, grant } = this;
    const { projectId, userId } = grant;
    const scoped = () => dashboardSourceVersions(tx, orgId, userId, [projectId]);
    const end = (local: boolean) => terminal
      ? verifyDashboardViewer(tx, userId, orgId, false, [projectId], local, grant)
      : local ? scoped() : dashboardSnapshot(tx);
    const before = await dashboardSnapshot(tx);
    const result = await read();
    if (await end(false) === before) return result;
    const start = await scoped();
    const fresh = await read();
    if (await end(true) !== start) throw unavailableEvidence();
    return fresh;
  }

  async finish(allowedMessageProviders?: ReadonlySet<string>) {
    const { projectId, userId } = this.grant;
    await this.stable(async () => {
      for (const id of this.sets) {
        const archived = id === this.archived;
        const set = await this.tx.agentMarkdownFileSet.findFirst({
          where: { id, projectId, orgId: this.orgId, status: archived ? "archived" : "active",
            archivedAt: archived ? { not: null } : null, visibility: "internal", redactionMode: "internal" },
          select: { id: true }
        });
        if (!set || set.id !== id) throw unavailableEvidence();
      }
      if (!this.evidence.length) return;
      const allowed = await authorizeLineage(this.tx, projectId, userId, this.evidence, allowedMessageProviders);
      if (allowed.length !== this.evidence.length || !allowed.every(Boolean)) throw unavailableEvidence();
    }, true);
  }
}

// Bind metadata, empty pages, exact version bytes and totals as they were
// observed by the MCP tool. A late lookup by version ID alone cannot prove
// which metadata or content the tool actually read. Scope this to the six
// file tables. Projection dependencies are checked separately by lineage.
export async function fileRowsStamp(tx: Prisma.TransactionClient, projectId: string) {
  const [row] = await tx.$queryRaw<{ digest: string }[]>`
    WITH rows AS (
      SELECT tableoid, id, xmin FROM agent_markdown_file_sets WHERE project_id=${projectId}::uuid
      UNION ALL SELECT tableoid, id, xmin FROM agent_markdown_files WHERE project_id=${projectId}::uuid
      UNION ALL SELECT tableoid, id, xmin FROM agent_markdown_file_versions WHERE project_id=${projectId}::uuid
      UNION ALL SELECT tableoid, id, xmin FROM agent_markdown_sync_runs WHERE project_id=${projectId}::uuid
      UNION ALL SELECT tableoid, id, xmin FROM agent_markdown_file_quality_reports WHERE project_id=${projectId}::uuid
      UNION ALL SELECT tableoid, id, xmin FROM agent_markdown_file_drift_reports WHERE project_id=${projectId}::uuid
    )
    SELECT encode(sha256(convert_to(COALESCE(string_agg(tableoid::text || '.' || id::text || '.' || xmin::text,
      ',' ORDER BY tableoid, id), ''), 'UTF8')), 'hex') AS digest FROM rows`;
  if (!row?.digest) throw unavailableEvidence();
  return row.digest;
}
