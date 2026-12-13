import type { Prisma, PrismaClient } from "@prisma/client";
import { desktopSourceAccessSchema } from "./source-access-contract.js";

type Owner = { id: string; orgId: string };
const desktop = { path: ["desktop"], equals: true };
function object(value: Prisma.JsonValue) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function channels(value: Prisma.JsonValue | undefined) {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && /^C[A-Z0-9]+$/.test(id)) : [];
}

export async function lockDesktopGrant(tx: Prisma.TransactionClient, owner: Owner, provider: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`desktop-grant:${owner.orgId}:${owner.id}:${provider}`},0))::text`;
}

// A provider call or upload may outlive the preflight role check. Serialize
// the database writes with both revocation and any change of membership.
export async function lockDesktopImport(tx: Prisma.TransactionClient, actor: Owner, provider: string, projectId: string) {
  await lockDesktopGrant(tx, actor, provider);
  const [manager] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT pm.id FROM project_members pm JOIN projects p ON p.id = pm.project_id
      JOIN users u ON u.id = pm.user_id
      JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${actor.id}::uuid AND p.org_id = ${actor.orgId}::uuid
      AND pm.project_role = 'manager' AND pm.is_active AND u.is_active AND m.is_active
    FOR SHARE OF pm, p, u, m`;
  if (!manager) throw new Error("Manager access changed during import");
}

// Loss of a native grant affects every selected workspace using that grant.
// Only the installation owner's desktop bindings can be changed. A retained
// snapshot is independent of a later grant and never gains provider access.
export async function applyDesktopSourceAccess(db: PrismaClient, actor: Owner, value: unknown, onWithdrawal?: () => void) {
  const change = desktopSourceAccessSchema.parse(value);
  const { provider, action, resourceId } = change;
  const retain = action === "retain";
  const inventory = change.provider !== "drive" && change.visibleResourceIds
    ? new Set(change.visibleResourceIds) : null;
  const scope = { orgId: actor.orgId, project: { orgId: actor.orgId } };
  return db.$transaction(async tx => {
    await lockDesktopGrant(tx, actor, provider);
    if (change.provider === "slack") {
      const connectors = await tx.communicationConnector.findMany({ where: {
        provider: "slack", createdBy: actor.id, project: scope.project, credentialsRef: null,
        status: { in: ["connected", "syncing", "error"] },
        AND: [{ configJson: desktop }, { configJson: { path: ["teamId"], equals: change.teamId } }]
      } });
      for (const connector of connectors) {
        const config = object(connector.configJson);
        const all = channels(config.channelIds);
        const live = channels(config.desktopActiveChannels ?? config.channelIds);
        if (resourceId && !live.includes(resourceId)) continue;
        const lost = retain ? [] : inventory ? live.filter(id => !inventory.has(id)) : resourceId ? [resourceId] : live;
        if (inventory && !lost.length) continue;
        const visible = all.filter(id => !lost.includes(id));
        const active = retain ? [] : live.filter(id => !lost.includes(id));
        // Unlike an explicit Slack deletion this is a permission change. Only
        // a positive fresh sighting can clear this flag, even after reconnect.
        if (lost.length) {
          onWithdrawal?.();
          await tx.$executeRaw`UPDATE communication_messages
              SET raw_metadata_json = COALESCE(raw_metadata_json,'{}'::jsonb) || '{"desktopWithdrawn":true}'::jsonb
              WHERE project_id = ${connector.projectId}::uuid AND connector_id = ${connector.id}::uuid
                AND provider = 'slack' AND split_part(provider_message_id, ':', 1) = ANY(${lost}::text[])`;
        }
        const progress = Object.fromEntries(Object.entries(object(config.snapshotProgress ?? null))
          .filter(([id]) => active.includes(id)));
        await tx.communicationConnector.update({ where: { id: connector.id }, data: {
          status: active.length ? "connected" : "revoked", lastError: null,
          configJson: { ...config, channelIds: visible, desktopActiveChannels: active, snapshotProgress: progress },
          providerCursorJson: { desktopRetained: !active.length && !!visible.length }
        } });
      }
    } else if (change.provider === "drive") {
      const connections = await tx.projectDriveConnection.findMany({ where: {
        ...scope, connectedByUserId: actor.id, provider: "google_drive", credentialRef: null,
        accessMode: "selected_files", metadataJson: desktop, status: { in: ["connected", "syncing"] }
      } });
      for (const connection of connections) {
        const source = { orgId: actor.orgId, projectId: connection.projectId, connectionId: connection.id };
        if (!retain) {
          onWithdrawal?.();
          await tx.projectDriveSyncRoot.updateMany({ where: { ...source, metadataJson: desktop, rootType: "selected_file",
            ...(resourceId ? { googleFileId: resourceId } : {}) }, data: { selected: false } });
          // Invalidate an in-flight upload before it can restore a denied root.
          await tx.projectDriveFile.updateMany({ where: { ...source, metadataJson: desktop,
            ...(resourceId ? { driveFileId: resourceId } : {}) }, data: {
            ...(action === "trash" ? { trashed: true } : {}), metadataJson: { desktop: true, desktopWithdrawn: true }
          } });
        }
        if (!resourceId) await tx.projectDriveConnection.update({ where: { id: connection.id }, data: {
          status: "disconnected", disconnectedAt: new Date(), metadataJson: { desktop: true, desktopRetained: retain }
        } });
      }
    } else {
      const links = await tx.gitHubRepositoryProjectLink.findMany({ where: {
        ...scope, linkedByUserId: actor.id, status: "active", archivedAt: null, syncCursorJson: desktop,
        ...(resourceId ? { repository: { githubRepositoryId: resourceId, orgId: actor.orgId } } : {}),
        ...(inventory ? { repository: { githubRepositoryId: { notIn: [...inventory] }, orgId: actor.orgId } } : {})
      } });
      for (const link of links) {
        const cursor = object(link.syncCursorJson);
        if (cursor.desktopRetained === true) continue;
        if (!retain) onWithdrawal?.();
        await tx.gitHubRepositoryProjectLink.update({ where: { id: link.id }, data: {
          ...(!retain ? { status: "revoked", archivedAt: new Date() } : {}),
          syncCursorJson: { ...cursor, desktopRetained: retain }
        } });
        if (!retain) await tx.gitHubEngineeringEvidence.updateMany({ where: {
          orgId: actor.orgId, projectId: link.projectId, repositoryLinkId: link.id, evidenceStatus: "active"
        }, data: { evidenceStatus: "archived" } });
      }
    }
    return { updated: true };
  }, { timeout: 30_000 });
}
