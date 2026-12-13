import type { ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";

// A READ COMMITTED view can span many statements. Compare the database
// snapshots at the beginning and at the terminal viewer check. This also
// catches a writer already in flight when the first read started.
export async function dashboardSnapshot(db: Prisma.TransactionClient) {
  const [row] = await db.$queryRaw<{ snapshot: string }[]>`
    /* dashboard snapshot */
    SELECT pg_current_snapshot()::text AS snapshot`;
  if (!row?.snapshot) throw new AppError(503, "Dashboard snapshot unavailable", "dashboard_snapshot_unavailable");
  return row.snapshot;
}

// A live cluster may never have a quiet interval. A second pass uses
// versions of the selected sources only, never a shared cache or a tenant's
// lastUpdated timestamp. This list also covers nested permission, provenance
// and connector relations reached by authorizeLineage and visibleProject.
const projectSources = [
  "project_members", "project_client_shares", "project_responsibilities", "project_context_entries", "project_context_chunks",
  "project_context_attachments", "project_diagrams", "live_doc_section_diagrams", "project_coding_requirements",
  "documents", "document_versions", "document_chunks", "document_sections", "project_live_doc_sources",
  "artifact_versions", "brain_nodes", "brain_edges", "brain_section_links", "spec_change_proposals",
  "truth_inbox_item_states", "project_suggestion_actions", "decision_receipts",
  "spec_change_links", "decision_records", "communication_threads", "communication_messages",
  "communication_message_revisions", "communication_attachments", "communication_message_chunks",
  "communication_connectors", "project_notion_resources", "communication_sync_runs", "message_insights",
  "thread_insights", "audit_events", "dashboard_snapshots", "project_events", "project_event_series",
  "project_calendar_connections", "project_calendar_sync_runs", "project_drive_connections",
  "project_drive_sync_roots", "project_drive_files", "project_drive_sync_runs", "project_subscriptions",
  "project_cost_entries", "project_deadlines", "project_financial_summaries", "live_doc_section_drafts",
  "live_doc_comments", "live_doc_section_revisions", "agent_context_packs", "agent_context_pack_sources",
  "agent_runs", "project_editor_connectors", "agent_quality_reviews", "agent_markdown_file_sets",
  "agent_markdown_files", "agent_markdown_file_versions", "agent_markdown_sync_runs",
  "agent_markdown_file_quality_reports", "agent_markdown_file_drift_reports", "github_repository_project_links",
  "github_sync_runs", "github_engineering_evidence", "engineering_evidence_items",
  "engineering_evidence_manual_entries", "deep_research_runs", "fde_readiness_runs", "fde_readiness_findings",
  "fde_rationale_traces", "fde_rationale_trace_hops", "fde_decision_engineering_links"
] as const;

// A visible row is immutable for its inserting transaction (xmin). An
// update replaces it with a new xmin and a delete changes the cardinality.
// Return only a digest of the ordered version counts, never raw source
// material. No writer-side triggers or row locks on the source corpus.
function versionQuery(orgId: string, actorUserId: string, projectIds: string[]) {
  // Identifiers come exclusively from the closed list above.
  const sources = projectSources.map(name => Prisma.sql`
    SELECT t.tableoid AS relation, t.xmin AS version
      FROM public.${Prisma.raw(name)} t WHERE t.project_id IN (SELECT id FROM chosen)`);
  return Prisma.sql`
    WITH chosen AS MATERIALIZED (
      SELECT p.id FROM public.projects p JOIN public.project_members pm ON pm.project_id=p.id
      WHERE p.org_id=${orgId}::uuid AND p.id=ANY(${projectIds}::uuid[])
        AND pm.user_id=${actorUserId}::uuid AND pm.is_active AND pm.project_role IN ('manager','dev')
    ), personal AS MATERIALIZED (
      SELECT id FROM public.socrates_sessions WHERE user_id=${actorUserId}::uuid AND project_id IN (SELECT id FROM chosen)
    ), versions AS (
      ${Prisma.join(sources, " UNION ALL ")}
      UNION ALL SELECT tableoid, xmin FROM public.projects WHERE id IN (SELECT id FROM chosen)
      UNION ALL SELECT tableoid, xmin FROM public.organizations WHERE id=${orgId}::uuid
      UNION ALL SELECT tableoid, xmin FROM public.organization_memberships WHERE organization_id=${orgId}::uuid
      UNION ALL SELECT tableoid, xmin FROM public.users WHERE id IN (
        SELECT user_id FROM public.organization_memberships WHERE organization_id=${orgId}::uuid)
      UNION ALL SELECT tableoid, xmin FROM public.github_installations WHERE org_id=${orgId}::uuid
      UNION ALL SELECT tableoid, xmin FROM public.github_repositories WHERE org_id=${orgId}::uuid
      UNION ALL SELECT tableoid, xmin FROM public.socrates_sessions WHERE id IN (SELECT id FROM personal)
      UNION ALL SELECT tableoid, xmin FROM public.socrates_messages WHERE session_id IN (SELECT id FROM personal)
    ), counts AS (
      SELECT relation, version::text AS stamp, count(*) AS n FROM versions GROUP BY relation, version::text
    )
    SELECT encode(sha256(convert_to(COALESCE(string_agg(relation::text||'.'||stamp||'.'||n::text,
      ',' ORDER BY relation, stamp), ''), 'UTF8')), 'hex') AS digest FROM counts`;
}

export async function dashboardSourceVersions(
  db: Prisma.TransactionClient, orgId: string, actorUserId: string, projectIds: string[]
) {
  const [row] = await db.$queryRaw<{ digest: string }[]>(versionQuery(orgId, actorUserId, projectIds));
  if (!row?.digest) throw new AppError(503, "Dashboard snapshot unavailable", "dashboard_snapshot_unavailable");
  return row.digest;
}

export async function verifyDashboardViewer(
  db: Prisma.TransactionClient, actorUserId: string, orgId: string, general: boolean, projectIds: string[], scoped = false,
  grant?: ActiveProjectAuthorization
) {
  const identity = currentAuthenticatedRequest();
  const denied = () => new AppError(403, "Dashboard access denied", "dashboard_access_denied");
  if (identity && (identity.userId !== actorUserId || identity.orgId !== orgId)) throw denied();
  const membershipId = identity?.organizationMembershipId ?? null;
  const sessionId = identity?.sessionId ?? null;
  const [allowed] = await db.$queryRaw<{ id: string; snapshot: string }[]>`
    /* dashboard delivery */
    WITH viewer AS MATERIALIZED (
      SELECT u.id FROM users u
      JOIN organization_memberships m ON m.user_id = u.id
      WHERE u.id = ${actorUserId}::uuid AND m.organization_id = ${orgId}::uuid
        AND u.is_active AND m.is_active AND m.workspace_role_default <> 'client'
        AND (NOT ${general} OR m.workspace_role_default = 'manager')
        AND (${membershipId}::uuid IS NULL OR m.id = ${membershipId}::uuid)
        AND (${sessionId}::uuid IS NULL OR EXISTS (
          SELECT 1 FROM refresh_tokens r WHERE r.session_id = ${sessionId}::uuid
            AND r.user_id = u.id AND r.org_id = m.organization_id AND r.revoked_at IS NULL
            AND r.replaced_at IS NULL AND r.reuse_detected_at IS NULL AND r.expires_at > clock_timestamp()
          FOR SHARE NOWAIT))
      FOR SHARE OF u,m NOWAIT
    ), permitted AS MATERIALIZED (
      SELECT p.id FROM projects p
      JOIN project_members pm ON pm.project_id = p.id JOIN viewer v ON v.id = pm.user_id
      WHERE p.org_id = ${orgId}::uuid AND p.id = ANY(${projectIds}::uuid[])
        AND p.status <> 'archived' AND (NOT ${general} OR p.status = 'active')
        AND pm.is_active AND pm.project_role IN ('manager','dev')
        ${grant ? Prisma.sql`AND pm.id=${grant.id}::uuid AND pm.project_role::text=${grant.projectRole}
          AND pm.project_id=${grant.projectId}::uuid AND pm.can_approve_truth_changes=${grant.canApproveTruthChanges}` : Prisma.empty}
      FOR SHARE OF p,pm NOWAIT
    )
    SELECT id, ${scoped ? Prisma.sql`(${versionQuery(orgId, actorUserId, projectIds)})` :
      Prisma.sql`pg_current_snapshot()::text`} AS snapshot
    FROM viewer WHERE (SELECT count(*) FROM permitted) = ${projectIds.length}`;
  if (!allowed || allowed.id !== actorUserId) throw denied();
  if (identity?.accessExpiresAt !== undefined && !(identity.accessExpiresAt * 1000 > Date.now())) {
    throw new AppError(401, "Access token expired", "access_token_expired");
  }
  if (!allowed.snapshot) throw new AppError(503, "Dashboard snapshot unavailable", "dashboard_snapshot_unavailable");
  return allowed.snapshot;
}
