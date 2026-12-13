import { describe, expect, it, vi } from "vitest";
import { TimelineService } from "../src/modules/communications/timeline.service.js";
import { ImpactResolverService } from "../src/modules/communications/impact-resolver.service.js";
import { MessageInsightsService } from "../src/modules/communications/message-insights.service.js";
import { ThreadInsightsService } from "../src/modules/communications/thread-insights.service.js";
import { installInsightFixture } from "./communication-lineage.fixture.js";

function classifierFixture() {
  const table = () => ({ findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() });
  const db: any = { messageInsight: table(), threadInsight: table() };
  const { messages, thread } = installInsightFixture(db, "test", { messageIds: ["msg-one", "msg-two", "withdrawn"] });
  for (const [i, row] of messages.entries()) {
    Object.assign(row, { senderLabel: "Test", sentAt: new Date(i * 1000), bodyText: "Billing " + row.id });
    Object.assign(row.connector, { credentialsRef: "internal-connector-handle" });
  }
  messages[2].rawMetadataJson = { desktopWithdrawn: true };
  const fullThread = { ...thread, projectId: "project-1", messages };
  db.$transaction = vi.fn(async (work: (tx: any) => Promise<unknown>) => work(db));
  db.communicationMessage.findFirstOrThrow = vi.fn().mockImplementation(async () => ({ ...messages[0], thread: fullThread }));
  db.communicationThread.findFirstOrThrow = vi.fn().mockResolvedValue(fullThread);
  db.artifactVersion = { findFirst: vi.fn().mockResolvedValue(null) };
  db.brainNode = { findMany: vi.fn().mockResolvedValue([]) };
  db.decisionRecord = { findMany: vi.fn().mockResolvedValue([]) };
  db.specChangeProposal = { findMany: vi.fn(async ({ where }: any) => {
    if (where.status === "accepted") return [];
    if (!where.id) return [{ id: "private", title: "Private project chat", summary: "Private recommendation" }];
    return [{ id: "private", sourceMessageCount: 0, links: [],
      lineageJson: { __lineage: { v: 1, refs: [{ kind: "socrates_message", id: "private-chat" }] } } }];
  }) };
  const sections = ["permitted", "hidden"].map(id => ({
    id, documentVersionId: "version-" + id, normalizedText: "Candidate " + id, anchorId: "sec-" + id,
    parseRevision: 1, documentVersion: { parseRevision: 1, document: { title: "Title " + id } }
  }));
  const version = { id: "version-permitted", checksumSha256: "hash-version", parseRevision: 1,
    document: { currentVersionId: "version-permitted" } };
  db.documentSection = { findMany: vi.fn(async ({ where }: any) =>
    sections.filter(row => !where.id || where.id.in.includes(row.id))) };
  db.documentVersion = { findMany: vi.fn().mockResolvedValue([version]) };
  const resolver = new ImpactResolverService(db);
  const provider = { generateObject: vi.fn(async ({ fallback }: any) => fallback()) };
  const service = (kind: "message" | "thread", snapshot: unknown, queuedKey?: string) => {
    const cached = { buildMessageContext: vi.fn().mockResolvedValue(snapshot), buildThreadContext: vi.fn().mockResolvedValue(snapshot) };
    const projects = { ensureProjectTruthApprover: vi.fn() };
    const args = [db, provider as any, projects as any, {} as any, {} as any, cached as any, {} as any, {} as any] as const;
    return kind === "message" ? new MessageInsightsService(...args).classifyMessage("project-1", messages[0].id, "actor", queuedKey)
      : new ThreadInsightsService(...args).classifyThread("project-1", thread.id, null, queuedKey);
  };
  return { db, messages, thread, resolver, provider, service, version };
}

describe("communication classifier authority", () => {
  for (const kind of ["message", "thread"] as const) {
    const build = ({ resolver, messages, thread }: ReturnType<typeof classifierFixture>) => kind === "message"
      ? resolver.buildMessageContext("project-1", messages[0].id)
      : resolver.buildThreadContext("project-1", thread.id);

    it(kind + " omits withdrawn content, private project inputs and connector metadata, and pins uncited context", async () => {
      const fixture = classifierFixture();
      const snapshot = await build(fixture);
      expect(snapshot.threadMessages.map(row => row.id)).toEqual(["msg-one", "msg-two"]);
      expect(snapshot.candidateSections.map(row => row.id)).toEqual(["permitted"]);
      expect(snapshot.unresolvedProposals).toEqual([]);
      expect(JSON.stringify(snapshot)).not.toMatch(/withdrawn|hidden|Private project|internal-connector-handle|credentialsRef|rawMetadataJson/);
      expect(snapshot.lineage.refs).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "message", id: "msg-one", hash: "msg-one" }),
        expect.objectContaining({ kind: "message", id: "msg-two", hash: "msg-two" }),
        expect.objectContaining({ kind: "thread_subject", id: "thread-test", hash: expect.any(String) }),
        expect.objectContaining({ kind: "document_section", id: "permitted", revision: 1 }),
        expect.objectContaining({ kind: "document_version", id: "version-permitted", hash: "hash-version" })
      ]));
    });
    it(kind + " refuses a queued classifier task from an older source revision", async () => {
      const fixture = classifierFixture();
      const snapshot = await build(fixture);
      await expect(fixture.service(kind, snapshot, "expired-input-key")).rejects.toMatchObject({code: "source_access_changed"});
      expect(fixture.provider.generateObject).not.toHaveBeenCalled();
    });

    it(kind + " blocks dispatch when a context message is withdrawn", async () => {
      const fixture = classifierFixture();
      const snapshot = await build(fixture);
      fixture.messages[1].rawMetadataJson = { desktopWithdrawn: true };
      await expect(fixture.service(kind, snapshot)).rejects.toMatchObject({ code: "source_access_changed" });
      expect(fixture.provider.generateObject).not.toHaveBeenCalled();
      expect(fixture.db[kind + "Insight"].upsert).not.toHaveBeenCalled();
    });
    it(kind + " never publishes a result if an uncited input changes during generation", async () => {
      const fixture = classifierFixture();
      const snapshot = await build(fixture);
      fixture.provider.generateObject.mockImplementationOnce(async ({ prompt, fallback }: any) => {
        expect(prompt).toContain("Candidate permitted");
        expect(prompt).not.toMatch(/withdrawn|hidden|Private project|internal-connector-handle/);
        fixture.version.document.currentVersionId = "replacement";
        return fallback();
      });
      await expect(fixture.service(kind, snapshot)).rejects.toMatchObject({ code: "source_access_changed" });
      expect(fixture.provider.generateObject).toHaveBeenCalledOnce();
      expect(fixture.db[kind + "Insight"].upsert).not.toHaveBeenCalled();
    });
  }
});

it("does not let a withdrawn older message surface a different visible reply as a search result", async () => {
  const { db, messages, thread } = classifierFixture();
  const latest = messages[0];
  const older = messages[1];
  const subject = { ...thread, subject: "Other topic" };
  db.communicationThread.findMany = vi.fn(async ({ where }: any) => where.id?.in ? [subject] : [{
    ...subject, connector: { accountLabel: "Manual" }, messages: [latest], participantsJson: [],
    startedAt: new Date(0), lastMessageAt: new Date(1)
  }]);
  db.communicationMessage.findMany = vi.fn(async ({ where }: any) => where.threadId?.in ? [older] :
    messages.filter(row => where.id.in.includes(row.id)));
  db.messageInsight.findMany = vi.fn().mockResolvedValue([]);
  db.specChangeProposal.findMany = vi.fn().mockResolvedValue([]);
  const timeline = new TimelineService(db, { ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
    { record: vi.fn() } as any);
  const list = () => timeline.listThreads("project-1", "actor", { limit: 5, search: "msg-two" });
  expect((await list()).items.map(row => row.threadId)).toEqual([thread.id]);
  older.rawMetadataJson = { desktopWithdrawn: true };
  const result = await list();
  expect(result.items).toEqual([]);
  expect(result.meta).toMatchObject({ hasMore: false, nextCursor: null });
});
