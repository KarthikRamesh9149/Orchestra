import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";

type Owner = { orgId: string; userId: string };
type EditorOwner = Owner & { projectId: string };
type Bearer = { connectorId: string; tokenHash: string };

// Revocations commit before touching the audit sink. A blocked or unavailable
// sink must neither resurrect a credential nor keep sign-out waiting indefinitely.
// The grant carries the durable event, so any later owner reconciliation can
// retry after a crash without the original bearer or a background queue.
async function deliver(db: PrismaClient, query: Prisma.Sql) {
  try {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`;
      await tx.$executeRaw(query);
    }, { maxWait: 1000, timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

export async function revokeEditorGrants(db: PrismaClient, owner: EditorOwner, bearer?: Bearer) {
  const target = bearer
    ? Prisma.sql`AND status = 'connected' AND id = ${bearer.connectorId}::uuid AND token_hash = ${bearer.tokenHash}`
    : Prisma.sql`AND status IN ('pairing_pending', 'connected')`;
  // One receipt per successful operation, even when a project action retires
  // several devices. Preserve unrelated metadata and never store a bearer.
  const receipt = JSON.stringify({ id: randomUUID(), source: bearer ? "vscode_extension" : "project" });
  const revoked = await db.$executeRaw`
    UPDATE project_editor_connectors SET status = 'revoked', pairing_code_hash = NULL, token_hash = NULL,
      revoked_at = statement_timestamp(), updated_at = statement_timestamp(),
      metadata_json = (CASE WHEN metadata_json IS NULL THEN '{}'::jsonb
                            WHEN jsonb_typeof(metadata_json) = 'object' THEN metadata_json
                            ELSE jsonb_build_object('priorMetadata', metadata_json) END)
                        || jsonb_build_object('revocationReceipt', ${receipt}::jsonb)
    WHERE org_id = ${owner.orgId}::uuid AND project_id = ${owner.projectId}::uuid
      AND user_id = ${owner.userId}::uuid AND connector_type = 'vscode' AND revoked_at IS NULL ${target}`;
  const delivered = await reconcileEditorRevocations(db, owner);
  return { revoked, ...(!delivered && { auditPending: true }) };
}

// No untrusted labels, credentials or arbitrary metadata enter the event.
// The primary key arbitrates concurrent replays. Never infer the source of
// pre-receipt editor revocations or assign them to the current viewer.
export function reconcileEditorRevocations(db: PrismaClient, owner: EditorOwner) {
  return deliver(db, Prisma.sql`
    WITH receipts AS (
      SELECT id, org_id, project_id, user_id, revoked_at,
        CASE WHEN metadata_json #>> '{revocationReceipt,id}' ~
          '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
          THEN (metadata_json #>> '{revocationReceipt,id}')::uuid END AS receipt,
        metadata_json #>> '{revocationReceipt,source}' AS source
      FROM project_editor_connectors
      WHERE org_id = ${owner.orgId}::uuid AND project_id = ${owner.projectId}::uuid
        AND user_id = ${owner.userId}::uuid AND connector_type = 'vscode'
        AND status = 'revoked' AND revoked_at IS NOT NULL
        AND metadata_json ? 'revocationReceipt'
    )
    INSERT INTO audit_events (id, org_id, project_id, actor_user_id, event_type, entity_type, entity_id, payload_json, created_at)
    SELECT receipt, org_id, project_id, user_id, 'vscode_connector_revoked', 'project_editor_connector',
      CASE WHEN source = 'vscode_extension' THEN min(id::text) ELSE project_id::text END,
      jsonb_build_object('count', count(*), 'source', source), revoked_at
    FROM receipts r
    WHERE source IN ('project', 'vscode_extension')
      AND receipt IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.id = r.receipt)
    GROUP BY receipt, source, org_id, project_id, user_id, revoked_at
    ON CONFLICT (id) DO NOTHING`);
}

// An MCP token is never reactivated. Its unique ID, actual revoker and first
// revocation time are enough to replay the single immutable transition. Older
// successful events used random IDs, so also check that natural event key.
export function reconcileMcpRevocations(db: PrismaClient, owner: Owner) {
  return deliver(db, Prisma.sql`
    INSERT INTO audit_events (id, org_id, actor_user_id, event_type, entity_type, entity_id, payload_json, created_at)
    SELECT t.id, t.org_id, t.revoked_by_user_id, 'mcp_token_revoked', 'mcp_token', t.id::text,
      jsonb_build_object('count', 1), t.revoked_at
    FROM mcp_tokens t
    WHERE t.org_id = ${owner.orgId}::uuid AND t.created_by_user_id = ${owner.userId}::uuid
      AND t.revoked_by_user_id = t.created_by_user_id AND t.status = 'revoked' AND t.revoked_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.org_id = t.org_id
        AND a.event_type = 'mcp_token_revoked' AND a.entity_type = 'mcp_token' AND a.entity_id = t.id::text)
    ON CONFLICT (id) DO NOTHING`);
}
