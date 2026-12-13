import { vi } from "vitest";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";

// Only the named fixture rows exist. The production resolver still validates
// source membership, source hashes, connector identities and graph traversal.
export function installInsightFixture(db: any, suffix: string, options: {
  thread?: boolean; messageIds?: string[]; insightId?: string; provider?: string; connectorId?: string
} = {}) {
  const provider = options.provider ?? "manual_import";
  const connectorId = options.connectorId ?? "connector-1";
  const thread = { id: "thread-" + suffix, subject: "Example", connectorId, provider };
  const ids = options.messageIds ?? (options.thread ? ["message-a", "message-b"] : ["message-" + suffix]);
  const messages = ids.map(id => ({
    id, bodyHash: id.replace(/^message-/, "hash-"), provider, connectorId, threadId: thread.id,
    projectId: "project-1", isDeletedByProvider: false, thread: { ...thread, projectId: "project-1" },
    connector: { provider, status: "connected", projectId: "project-1", configJson: {} }, rawMetadataJson: {}
  }));
  const lineage = { v: 1 as const, refs: [
    { kind: "thread_subject", id: thread.id, hash: lineageDigest(thread) },
    ...messages.map(row => ({ kind: "message", id: row.id, hash: row.bodyHash }))
  ] };
  const insight = {
    id: options.insightId ?? (options.thread ? "thread-insight-" : "insight-") + suffix, provider, connectorId,
    threadId: thread.id, thread: { ...thread, projectId: "project-1" }, evidenceJson: { __lineage: lineage },
    ...(options.thread ? { sourceMessageIdsJson: ids } : { messageId: ids[0], bodyHash: messages[0].bodyHash })
  };
  db.project ??= {};
  db.project.findUnique ??= vi.fn().mockResolvedValue({ orgId: "org-1" });
  db.projectMember ??= {};
  db.projectMember.findFirst = vi.fn().mockResolvedValue({ project: { orgId: "org-1" }, projectRole: "manager" });
  db.communicationThread ??= {};
  const originalThreads = db.communicationThread.findMany;
  db.communicationThread.findMany = vi.fn(async (args) => {
    if (!args.where.id?.in) return originalThreads?.(args) ?? [];
    if (!args.where.id.in.includes(thread.id)) return [];
    return args.select?.messages ? [{ ...thread, messages }] : [thread];
  });
  db.communicationMessage ??= {};
  db.communicationMessage.findMany = vi.fn(async ({where}) => messages.filter(message => where.id.in.includes(message.id)));
  const table = db[options.thread ? "threadInsight" : "messageInsight"];
  const originalInsights = table.findMany;
  table.findMany = vi.fn(async (args) => {
    if (!args.where.id?.in) return originalInsights?.(args) ?? [];
    return args.where.id.in.includes(insight.id) ? [insight] : [];
  });
  return { lineage, messages, thread, insight };
}

export function installProposalInputs(db: any) {
  const version = { id: "v1", document: { currentVersionId: "v1" }, checksumSha256: "v1-hash", parseRevision: 1 };
  db.documentVersion = { findMany: vi.fn().mockResolvedValue([version]) };
  db.documentSection.findMany = vi.fn().mockResolvedValue([{ id: "sec-1", documentVersionId: "v1", parseRevision: 1 }]);
  db.brainNode.findMany = vi.fn().mockResolvedValue([{ id: "node-1", artifactVersionId: "graph-1", sectionLinks: [] }]);
  db.artifactVersion = { findMany: vi.fn().mockResolvedValue([
    { id: "graph-1", status: "accepted", payloadJson: { __lineage: { v: 1, refs: [] } } }
  ]) };
}

export function installTimelineFixture(db: any) {
  const threadQuery = db.communicationThread.findMany;
  const proposalQuery = db.specChangeProposal.findMany;
  const snapshots = new Map<string, any>();
  const messages = new Map<string, any>();
  db.projectMember = { findFirst: vi.fn().mockResolvedValue({ project: { orgId: "org-1" }, projectRole: "manager" }) };
  db.communicationThread.findMany = vi.fn(async (args) => {
    if (args.where.id?.in) return args.where.id.in.flatMap((id: string) => {
      const thread = snapshots.get(id);
      if (!thread) return [];
      const { subject, provider, connectorId } = thread;
      return [args.select.messages ? { id, connectorId, messages: thread.messages } : { id, subject, connectorId, provider }];
    });
    const rows = await threadQuery(args);
    for (const thread of rows) {
      const { connectorId, provider } = thread;
      const projectId = args.where.projectId;
      snapshots.set(thread.id, thread);
      for (const message of thread.messages) {
        Object.assign(message, { projectId, provider, connectorId, threadId: thread.id, bodyHash: "hash-" + message.id,
          isDeletedByProvider: message.isDeletedByProvider ?? false,
          connector: { projectId, provider, status: "connected", configJson: null, credentialsRef: null },
          thread: { projectId, provider, connectorId } });
        messages.set(message.id, message);
      }
    }
    return rows;
  });
  db.communicationMessage = { findMany: vi.fn(async ({where}) =>
    [...messages.values()].filter(row =>
      (!where.id?.in || where.id.in.includes(row.id)) &&
      (!where.threadId?.in || where.threadId.in.includes(row.threadId)) &&
      (!where.bodyText || row.bodyText.toLowerCase().includes(where.bodyText.contains.toLowerCase())) &&
      (!where.rawMetadataJson || row.rawMetadataJson?.sourceSubType === where.rawMetadataJson.equals) &&
      !row.isDeletedByProvider)) };
  const insights = new Map<string, any>();
  const originalInsights = db.threadInsight?.findMany;
  db.threadInsight = { ...db.threadInsight, findMany: vi.fn(async (args) => args.where.id?.in
    ? args.where.id.in.flatMap((id: string) => insights.has(id) ? [insights.get(id)] : [])
    : originalInsights ? originalInsights(args) : []) };
  db.specChangeProposal.findMany = vi.fn(async (args) => {
    const records = await proposalQuery(args);
    return records.filter((row: any) => !args.where.id || args.where.id.in.includes(row.id))
      .map((row: any) => {
        const thread = snapshots.get(row.links.find((link: any) => link.linkType === "thread")?.linkRefId);
        if (!thread) return { ...row, sourceMessageCount: 0, lineageJson: null };
        const { id, subject, provider, connectorId } = thread;
        const parents = thread.messages.map((message: any) => ({kind: "message", id: message.id, hash: message.bodyHash}));
        parents.push({kind: "thread_subject", id, hash: lineageDigest({id, subject, provider, connectorId})});
        const insight = {id: "origin-" + id, threadId: id, connectorId, provider,
          sourceMessageIdsJson: thread.messages.map((message: any) => message.id),
          thread: thread.messages[0].thread, evidenceJson: {__lineage: {v: 1, refs: parents}}};
        insights.set(insight.id, insight);
        const refs = [{kind: "thread", id}, {kind: "thread_insight", id: insight.id, hash: lineageDigest(insight)}];
        return {...row, sourceMessageCount: 0, lineageJson: {__lineage: {v: 1, refs}}};
      });
  });
  db.messageInsight.findMany = vi.fn(async (args) => {
    const row = messages.get("message-slack");
    if (!row) return [];
    const thread = snapshots.get(row.threadId);
    const subject = { id: thread.id, subject: thread.subject, provider: thread.provider, connectorId: thread.connectorId };
    return [{ id: "insight-slack", status: "detected", insightType: "requirement_change", provider: row.provider,
      messageId: row.id, bodyHash: row.bodyHash, connectorId: row.connectorId, threadId: row.threadId, thread: row.thread,
      evidenceJson: { __lineage: { v: 1, refs: [
        { kind: "message", id: row.id, hash: row.bodyHash },
        { kind: "thread_subject", id: thread.id, hash: lineageDigest(subject) }
      ] } }
    }];
  });
}
