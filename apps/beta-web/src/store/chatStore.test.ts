import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatDraftKey, suggestQuestion, useChatStore, type Conversation } from "./chatStore";

const conversation: Conversation = {
  id: "session-1",
  title: "Pilot readiness",
  preview: "Decision: controlled pilot",
  timestamp: "2026-08-22T00:00:00.000Z",
  messageCount: 2,
  hasArtifacts: false,
  messages: [
    { id: "user-1", role: "user", content: "Are we ready?", timestamp: "2026-08-22T00:00:00.000Z" },
    { id: "assistant-1", role: "assistant", content: "Run a controlled pilot.", timestamp: "2026-08-22T00:00:01.000Z" },
  ],
};

describe("chat continuity cache", () => {
  beforeEach(() => {
    sessionStorage.clear();
    useChatStore.setState({ projectId: null, conversations: [], activeId: null, drafts: {}, lastActiveByProject: {} });
  });

  it("restores the active conversation ID without persisting server-owned text", async () => {
    useChatStore.setState({ projectId: "project-1", conversations: [conversation], activeId: conversation.id });
    const persisted = sessionStorage.getItem("orchestra_chat_continuity_v1");
    expect(persisted).toContain("session-1");
    expect(persisted).not.toContain("Run a controlled pilot.");
    expect(persisted).not.toContain("Pilot readiness");
    expect(persisted).not.toContain("Decision: controlled pilot");

    useChatStore.setState({ projectId: null, conversations: [], activeId: null });
    sessionStorage.setItem("orchestra_chat_continuity_v1", persisted!);
    await useChatStore.persist.rehydrate();

    expect(useChatStore.getState()).toMatchObject({
      projectId: "project-1",
      activeId: "session-1",
      conversations: [],
    });
  });

  it("keeps an oversized or cross-project source handoff out of both drafts", () => {
    useChatStore.setState({projectId:"project-1", activeId:conversation.id, sourceQuestion:null});
    const chat = useChatStore.getState();
    chat.setDraft("project-1", conversation.id, "Current draft");
    chat.setDraft("project-1", null, "x".repeat(7994));
    expect(suggestQuestion("project-2","hello","All")).toMatch(/Reopen/);
    expect(suggestQuestion("project-1","hello","All")).toMatch(/Shorten/);
    const state = useChatStore.getState();
    expect(state.sourceQuestion).toBeNull();
    expect(state.activeId).toBe(conversation.id);
    expect(state.drafts[chatDraftKey("project-1",conversation.id)]).toBe("Current draft");
    expect(state.drafts[chatDraftKey("project-1",null)]).toHaveLength(7994);
  });

  it("migrates a legacy tab by purging old messages while retaining the selected session for server recovery", async () => {
    const name = "orchestra_chat_continuity_v1";
    sessionStorage.setItem(name, JSON.stringify({ version: 0, state: {
      identityKey: "local:owner", projectId: "project-1", activeId: conversation.id, conversations: [conversation], lastActiveByProject: { "project-1": conversation.id },
    } }));
    await useChatStore.persist.rehydrate();
    expect(useChatStore.getState()).toMatchObject({ activeId: "session-1", conversations: [], lastActiveByProject: { "project-1": "session-1" } });
    expect(sessionStorage.getItem(name)).not.toContain("Run a controlled pilot.");
  });

  it("drops render caches and invalidates pending work on a same-project role change", () => {
    useChatStore.getState().setProject("project-1", "manager");
    useChatStore.setState({conversations: [conversation], activeId: conversation.id, sourceQuestion: { projectId: "project-1", text: "Sensitive excerpt" }});
    const generation = useChatStore.getState().generation;
    useChatStore.getState().setProject("project-1", "dev");
    expect(useChatStore.getState()).toMatchObject({
      projectId: "project-1", activeId: conversation.id, generation: generation + 1, conversations: [], sourceQuestion: null,
    });
  });

  it("[R07] draft typing does not serialize or rewrite unrelated transcript text", () => {
    useChatStore.setState({ projectId: "project-1", conversations: [conversation], activeId: conversation.id });
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      useChatStore.getState().setDraft("project-1", conversation.id, "a");
      useChatStore.getState().setDraft("project-1", conversation.id, "ab");
      window.dispatchEvent(new Event("pagehide"));
      expect(write.mock.calls.some(([, value]) => value.includes("Run a controlled pilot."))).toBe(false);
      expect(write.mock.calls.some(([, value]) => value.includes('"ab"'))).toBe(true);
    } finally { write.mockRestore(); }
  });

  it("[R07] storage quota errors cannot break typing or identity cleanup", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
    try {
      expect(() => useChatStore.getState().setDraft("project-1", null, "Recover this text")).not.toThrow();
      window.dispatchEvent(new Event("pagehide"));
      expect(useChatStore.getState().drafts["project-1:new"]).toBe("Recover this text");
      expect(() => useChatStore.getState().resetContinuity()).not.toThrow();
      expect(useChatStore.getState().drafts).toEqual({});
    } finally { write.mockRestore(); }
  });

  it("[R07] prioritizes the latest edited draft when checkpoint space is bounded", () => {
    for (let i = 0; i < 10; i++) useChatStore.getState().setDraft("project-1", `session-${i}`, "x".repeat(8000));
    useChatStore.getState().setDraft("project-1", "session-0", "Latest edit" + "x".repeat(7989));
    window.dispatchEvent(new Event("pagehide"));
    const saved = JSON.parse(sessionStorage.getItem("orchestra_chat_drafts_v1")!);
    expect(saved.drafts["project-1:session-0"]).toContain("Latest edit");
  });

  it("resets the source selection when a session is cleared", () => {
    useChatStore.getState().setSourceScope("Docs");
    useChatStore.getState().resetContinuity();
    expect(useChatStore.getState().sourceScope).toBe("All");
  });
});
