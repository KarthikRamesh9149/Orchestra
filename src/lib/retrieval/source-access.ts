import type { Prisma } from "@prisma/client";

const object = (value: Prisma.JsonValue | undefined) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

export const readableCommunicationSelect = {
  provider: true, providerMessageId: true, isDeletedByProvider: true, rawMetadataJson: true,
  connectorId: true, projectId: true,
  connector: { select: { projectId: true, status: true, provider: true, credentialsRef: true,
    configJson: true, providerCursorJson: true } },
  thread: { select: { projectId: true, provider: true, connectorId: true } }
} satisfies Prisma.CommunicationMessageSelect;
type ReadableMessage = Prisma.CommunicationMessageGetPayload<{ select: typeof readableCommunicationSelect }>;

// Prisma cannot express the correlation between the message ID and a JSON
// array on the binding. Always apply canReadCommunicationMessage after this.
export function readableCommunicationWhere(projectId: string): Prisma.CommunicationMessageWhereInput {
  return { projectId, isDeletedByProvider: false, thread: { projectId }, connector: {
    projectId, OR: [{ status: { in: ["connected", "syncing", "error"] } },
      { status: "revoked", provider: "slack", credentialsRef: null,
        configJson: { path: ["desktop"], equals: true },
        providerCursorJson: { path: ["desktopRetained"], equals: true } }]
  } };
}

export function canReadCommunicationMessage(row: ReadableMessage) {
  const { connector, thread, projectId, provider } = row;
  if (!projectId || !row.connectorId || row.isDeletedByProvider !== false ||
      connector?.projectId !== projectId || thread?.projectId !== projectId ||
      provider !== connector.provider || provider !== thread.provider || row.connectorId !== thread.connectorId ||
      object(row.rawMetadataJson).desktopWithdrawn === true) return false;
  const live = ["connected", "syncing", "error"].includes(connector.status);
  const config = object(connector.configJson);
  if (provider !== "slack" || config.desktop !== true) return live;
  const retained = connector.status === "revoked" && object(connector.providerCursorJson).desktopRetained === true;
  const channel = row.providerMessageId?.split(":")[0];
  return connector.credentialsRef === null && (live || retained) && !!channel &&
    Array.isArray(config.channelIds) && config.channelIds.includes(channel);
}

export function canReadCommunicationChunk(row: {
  projectId: string; connectorId: string; provider: string; threadId: string;
  messageId: string; metadataJson: Prisma.JsonValue;
  message: Omit<ReadableMessage, "connector" | "thread"> & { id: string; threadId: string; bodyHash: string };
  thread: ReadableMessage["thread"]; connector: ReadableMessage["connector"];
}) {
  // A chunk is a copy of one revision. Never relabel legacy content with the
  // current message hash after an edit or connector reimport.
  const hash = object(row.metadataJson).sourceBodyHash;
  return typeof hash === "string" && hash.length > 0 && hash === row.message.bodyHash &&
    row.messageId === row.message.id && row.projectId === row.message.projectId && row.connectorId === row.message.connectorId &&
    row.threadId === row.message.threadId && row.provider === row.message.provider &&
    canReadCommunicationMessage({ ...row.message, thread: row.thread, connector: row.connector });
}

// Fixed SQL for the same predicate before shortlist LIMIT, aliases cm, cc
// and ct. It contains no query data or user-controlled fragments.
export const readableCommunicationSql = `
  cm.is_deleted_by_provider = false AND cm.project_id = cmc.project_id
  AND cm.body_hash <> '' AND jsonb_typeof(cmc.metadata_json->'sourceBodyHash') = 'string'
  AND cmc.metadata_json->>'sourceBodyHash' = cm.body_hash
  AND cm.connector_id = cmc.connector_id AND cm.thread_id = cmc.thread_id AND cm.provider = cmc.provider
  AND cc.project_id = cm.project_id AND cc.provider = cm.provider
  AND ct.project_id = cm.project_id AND ct.provider = cm.provider AND ct.connector_id = cm.connector_id
  AND cm.raw_metadata_json->'desktopWithdrawn' IS DISTINCT FROM 'true'::jsonb
  AND CASE WHEN cm.provider = 'slack' AND cc.config_json->'desktop' = 'true'::jsonb THEN
    cc.credentials_ref IS NULL AND jsonb_typeof(cc.config_json->'channelIds') = 'array'
    AND split_part(cm.provider_message_id, ':', 1) <> ''
    AND (cc.config_json->'channelIds') ? split_part(cm.provider_message_id, ':', 1)
    AND (cc.status IN ('connected','syncing','error') OR
         (cc.status = 'revoked' AND cc.provider_cursor_json->'desktopRetained' = 'true'::jsonb))
  ELSE cc.status IN ('connected','syncing','error') END`;

type VersionRow = {
  documentVersionId?: string | null;
  documentVersion?: { sourceLabel?: string | null; documentId?: string; document?: { id?: string; currentVersionId?: string | null } } | null;
};

export function hasRecordedApproval(row?: { status?: string; acceptedBy?: string | null; acceptedAt?: Date | null }) {
  return row?.status === "accepted" && Boolean(row.acceptedBy && row.acceptedAt);
}

type NotionBinding = Pick<Prisma.ProjectNotionResourceGetPayload<{
  include: { connector: { select: { provider: true; configJson: true } } }
}>, "connector" | "notionResourceId" | "selectedResourceId" | "resourceType">;

function hasNotionSelection(row: NotionBinding) {
  if (row.connector.provider && row.connector.provider !== "notion") return false;
  // Original imported pages had neither a selection manifest nor a pinned
  // root. Their active, indexed binding remains authoritative until configured.
  // An explicit empty list always withdraws access, including for those pages.
  if (row.connector.configJson == null && !row.selectedResourceId) return true;
  const config = object(row.connector.configJson);
  const normalize = (id: string) => id.trim().replace(/-/g, "").toLowerCase();
  const root = normalize(row.selectedResourceId ?? row.notionResourceId);
  if (!root) return false;
  const selected = (key: string) => {
    const ids = config[key];
    return Array.isArray(ids) && ids.some(id => typeof id === "string" && normalize(id) === root);
  };
  const page = selected("selectedNotionPageIds") || selected("selectedNotionRootIds");
  const database = selected("selectedNotionDatabaseIds");
  const dataSource = selected("selectedNotionDataSourceIds");
  if (row.resourceType === "child_page") return config.includeChildPages !== false &&
    (page || (config.includeDatabaseItems !== false && (database || dataSource)));
  if (row.resourceType === "database_item") return config.includeDatabaseItems !== false && (database || dataSource);
  if (normalize(row.notionResourceId) !== root) return false;
  return row.resourceType === "page" ? page : row.resourceType === "database" ? database :
    row.resourceType === "data_source" && dataSource;
}

// Read all bindings before filtering. A disconnected or deselected source must
// never turn into an ordinary upload because its metadata was filtered out.
export async function authorizeDocumentEvidence<T extends VersionRow>(
  db: Prisma.TransactionClient, projectId: string, rows: T[], requireRoots = true
) {
  const ids = [...new Set(rows.flatMap(row => row.documentVersionId ? [row.documentVersionId] : []))];
  const where = { projectId, documentVersionId: { in: ids } };
  const select = { projectId: true, status: true, provider: true, configJson: true };
  const [files, resources] = await Promise.all([
    ids.length && db.projectDriveFile ? db.projectDriveFile.findMany({
      where, include: { connection: { select: driveConnectionSelect }, documentVersion: { select: { documentId: true } } }
    }) : [],
    ids.length && db.projectNotionResource ? db.projectNotionResource.findMany({
      where, include: { connector: { select }, documentVersion: { select: { documentId: true } } },
      orderBy: [{ lastIndexedAt: "desc" }, { lastEditedAt: "desc" }, { updatedAt: "desc" }]
    }) : []
  ]);
  const connectionIds = [...new Set(files.map(file => file.connectionId))];
  const roots = connectionIds.length && db.projectDriveSyncRoot
    ? await db.projectDriveSyncRoot.findMany({
      where: { projectId, connectionId: { in: connectionIds }, selected: true, rootType: { in: ["folder", "selected_file"] } },
      select: { id: true, rootType: true, googleFileId: true, connectionId: true }
    }) : [];
  const drive = new Map(files.map(file => [file.documentVersionId, file]));
  const notion = new Map(resources.map(resource => [resource.documentVersionId, resource]));
  const seen = new Set<string>(), invalid = new Set<string>();
  for (const binding of [...files, ...resources]) {
    const version = binding.documentVersionId;
    if (!version) continue;
    if (seen.has(version) || (binding.documentId && binding.documentId !== binding.documentVersion?.documentId))
      invalid.add(version);
    seen.add(version);
  }
  const active = (connection?: { projectId: string; status: string }) =>
    connection?.projectId === projectId && ["connected", "syncing"].includes(connection.status);

  return rows.flatMap(row => {
    const id = row.documentVersionId ?? null;
    if (!id || invalid.has(id)) return [];
    const driveFile = drive.get(id) ?? null, notionResource = notion.get(id) ?? null;
    const documentId = row.documentVersion?.documentId ?? row.documentVersion?.document?.id;
    const mapped = driveFile?.documentId ?? notionResource?.documentId;
    if (mapped && documentId && mapped !== documentId) return [];
    const label = row.documentVersion?.sourceLabel;
    if ((label === "google_drive" && !driveFile) || (label === "notion" && !notionResource)) return [];
    if (notionResource && (!active(notionResource.connector) || !hasNotionSelection(notionResource) ||
        !["pending", "parsing", "ready", "partial", "indexed"].includes(notionResource.indexStatus))) return [];
    if (driveFile && !canReadDriveFile(projectId, driveFile, roots, requireRoots)) return [];
    // The grant configuration is private to this authorization decision.
    const visibleResource = notionResource && { ...notionResource,
      connector: { projectId: notionResource.connector.projectId, status: notionResource.connector.status } };
    return [{ ...row, driveFile, notionResource: visibleResource }];
  });
}


export const driveConnectionSelect = { projectId: true, status: true, metadataJson: true, credentialRef: true,
  provider: true, accessMode: true, disconnectedAt: true } satisfies Prisma.ProjectDriveConnectionSelect;
type DriveBinding = Pick<Prisma.ProjectDriveFileGetPayload<{ include: { connection: { select: typeof driveConnectionSelect } } }>,
  "connectionId" | "connection" | "driveFileId" | "parentsJson" | "metadataJson" | "trashed">;
type SelectedRoot = { id: string; connectionId: string; rootType: string; googleFileId: string | null };

export function canReadDriveFile(projectId: string, driveFile: DriveBinding, roots: SelectedRoot[], requireRoots = true) {
  const active = (c: DriveBinding["connection"]) => c?.projectId === projectId && ["connected", "syncing"].includes(c.status);
  const connection = driveFile.connection;
  const config = object(connection?.metadataJson);
  const native = config.desktop === true || object(driveFile.metadataJson).desktop === true;
  const retained = connection?.status === "disconnected" && config.desktopRetained === true && native;
  if (driveFile.trashed || object(driveFile.metadataJson).desktopWithdrawn === true ||
      (!active(connection) && !retained)) return false;
  // Hosted files require a currently bound grant. Only the native adapter
  // has a separate, explicit retained-local-copy policy.
  if (!native && (connection.provider !== "google_drive" || connection.disconnectedAt != null ||
      !connection.credentialRef?.trim())) return false;
  if (native && (connection?.projectId !== projectId || connection.provider !== "google_drive" ||
      connection.credentialRef !== null || connection.accessMode !== "selected_files" ||
      config.desktop !== true || object(driveFile.metadataJson).desktop !== true)) return false;
  const parents = driveFile.parentsJson;
  const metadata = driveFile.metadataJson;
  const allowed = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata.allowedRootIds : null;
  if ((requireRoots || native) && !roots.some(root => root.connectionId === driveFile.connectionId && root.googleFileId &&
    ((root.rootType === "selected_file" && root.googleFileId === driveFile.driveFileId) ||
     (!native && root.rootType === "folder" && ((Array.isArray(parents) && parents.includes(root.googleFileId)) ||
       (Array.isArray(allowed) && allowed.includes(root.id))))))) return false;
  return true;
}
