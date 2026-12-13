import { apiJson } from "./client";

export const sourceLabels = {
  message: "Message", thread: "Conversation", file: "Google Drive file", connector: "VS Code connection",
  subscription: "Subscription", responsibility: "Responsibility", diagram: "Diagram", context: "Project context",
  codingRequirements: "Coding requirements", brainNode: "Product Brain", brainVersion: "Product Brain",
  githubEvidence: "GitHub evidence", filter: "Dashboard snapshot",
};

type SourceKind = keyof typeof sourceLabels;
type RecordData = Record<string, unknown>;
export type LinkedTarget = { kind: SourceKind; id: string; parentId?: string };
export type Evidence = { heading: string; passages: string[]; documentPath?: string };

export function linkTarget(path: string, params: URLSearchParams): LinkedTarget | null {
  const allowed: SourceKind[] = path === "/memory" ? ["message", "thread", "file"]
    : path === "/dashboard" ? ["context","diagram","responsibility","codingRequirements","subscription","brainNode","brainVersion","githubEvidence","filter"]
    : path === "/settings" ? ["connector"] : [];
  const requested = allowed.filter(key => params.has(key));
  if (!requested.length) return null;
  const [kind, parent] = requested;
  const validPair = (kind === "message" && parent === "thread") || (kind === "brainNode" && parent === "brainVersion");
  const valid = requested.length <= (validPair ? 2 : 1) &&
    requested.every(key => params.getAll(key).length === 1 && validId(params.get(key))) &&
    (path !== "/memory" || !["section","revision","event","decision"].some(key => params.has(key)));
  return {kind, id: valid ? params.get(kind)! : "", parentId: parent && valid ? params.get(parent)! : undefined};
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9_][a-z0-9_.:-]{0,255}$/i.test(id);
}

function readable(value: unknown, projectId: string): value is RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as RecordData;
  return (!("projectId" in row) || row.projectId === projectId) && row.withheld !== true &&
    row.available !== false && !row.deletedAt && !row.archivedAt && !row.isDeletedByProvider &&
    ![row.status,row.state].some(s => ["unavailable","withheld","forbidden","deleted","redacted"].includes(String(s)));
}

function exact(items: unknown, id: string, projectId: string) {
  if (!Array.isArray(items)) return null;
  const matches = items.filter(row => row?.id === id);
  return matches.length === 1 && readable(matches[0], projectId) ? matches[0] as RecordData : null;
}

function text(...parts: unknown[]) {
  return parts.filter((x): x is string => typeof x === "string" && !!x.trim());
}

// Read the requested object in the current project. A list endpoint must
// identify one exact record. Never substitute the latest or nearest item.
export async function readLinkedEvidence(projectId: string, target: LinkedTarget, signal: AbortSignal): Promise<Evidence | null> {
  const {kind, id, parentId} = target;
  if (!validId(id) || !validId(projectId)) return null;
  const get = (path: string) => apiJson<unknown>(`/v1/projects/${projectId}/${path}`, {cache:"no-store",signal});
  if (kind === "message" || kind === "thread") {
    const result = await get(`${kind}s/${encodeURIComponent(id)}`);
    if (!readable(result,projectId) || !readable(result.thread, projectId) ||
        (kind === "thread" && result.thread.id !== id) || (parentId && result.thread.id !== parentId) ||
        !validId(result.thread.id) || (result.connector && !readable(result.connector,projectId))) return null;
    const messages = kind === "message" ? [result.message] : result.messages;
    const threadId = result.thread.id;
    if (!Array.isArray(messages) || !messages.length ||
        !messages.every(item => readable(item,projectId) && validId(item.id) &&
          (kind !== "message" || item.id === id) && (!item.threadId || item.threadId === threadId) &&
          typeof item.bodyText === "string" && item.bodyText.trim())) return null;
    return {
      heading: text(result.thread.subject)[0] ?? sourceLabels[kind],
      passages: messages.map(row => text(row.senderLabel, row.bodyText).join("\n")),
    };
  }
  if (kind === "file" || kind === "subscription") {
    const rows = await get(kind === "file" ? "connectors/google-drive/files?limit=100" : "subscriptions");
    const row = exact(rows,id,projectId);
    if (!row || typeof row.name !== "string") return null;
    if (kind === "subscription") return {heading: row.name, passages: text(row.provider, row.category, row.status)};
    if (row.projectId !== projectId) return null;
    const documentPath = validId(row.documentId) && validId(row.documentVersionId)
      ? `/memory/docs/${encodeURIComponent(row.documentId)}/view?versionId=${encodeURIComponent(row.documentVersionId)}` : undefined;
    return {heading: row.name, passages: text(row.mimeType, row.indexStatus), documentPath};
  }
  if (kind === "connector") {
    const result = await get("editor-connectors/vscode/status");
    const row = readable(result, projectId) ? exact(result.connectors,id,projectId) : null;
    if (!row || row.connectorType !== "vscode" || typeof row.status !== "string") return null;
    return {heading: text(row.label)[0] ?? sourceLabels.connector, passages:[row.status]};
  }
  if (kind === "brainNode" || kind === "brainVersion") {
    const result = await get("brain/graph/current");
    if (!readable(result, projectId) || !readable(result.artifact, projectId)) return null;
    const artifact = result.artifact;
    const versionId = kind === "brainVersion" ? id : parentId;
    if (!validId(artifact.id) || (versionId && artifact.id !== versionId)) return null;
    if (kind === "brainVersion") {
      if (!Array.isArray(result.nodes) || !result.nodes.every(row => readable(row,projectId) && row.artifactVersionId === id)) return null;
      return {heading:sourceLabels.brainVersion, passages:text(...result.nodes.map(row => row.title))};
    }
    const row = exact(result.nodes,id,projectId);
    if (!row || row.artifactVersionId !== artifact.id || typeof row.title !== "string") return null;
    return {heading:row.title, passages:text(row.summary, row.status)};
  }
  if (kind === "codingRequirements") {
    const row = await get("coding-requirements/current");
    if (!readable(row,projectId) || row.id !== id || row.projectId !== projectId || !readable(row.payload, projectId)) return null;
    const modules = row.payload.modules;
    if (!Array.isArray(modules) || !modules.every(item => readable(item,projectId))) return null;
    return {heading:sourceLabels.codingRequirements, passages:[...text(row.reviewStatus), ...modules.map(item =>
      text(item.name, item.title, item.description).join("\n")).filter(Boolean)]};
  }
  const routes = {context:"context", diagram:"diagrams", responsibility:"responsibilities"};
  if (kind !== "context" && kind !== "diagram" && kind !== "responsibility") return null;
  const row = await get(routes[kind] + "/" + encodeURIComponent(id));
  if (!readable(row,projectId) || row.id !== id || row.projectId !== projectId || typeof row.title !== "string") return null;
  const passages = kind === "context" ? text(row.body) : kind === "diagram" ? text(row.description,row.mermaidSource)
    : text(row.assigneeName,row.description,row.status);
  return {heading:row.title,passages};
}
