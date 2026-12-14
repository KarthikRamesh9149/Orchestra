import { createHash, webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api/client";
import type { SocratesHistoryMessage } from "../lib/api";
import { chatDraftKey, useChatStore } from "../store/chatStore";
import { NavRail } from "../components/shell/NavRail";
import { ChatPage } from "./ChatPage";
import { LiveDocViewerPage } from "./LiveDocViewerPage";
import { serveDocumentView } from "../test/documentView";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const USER_MESSAGE_ID = "33333333-3333-4333-8333-333333333333";
const ASSISTANT_MESSAGE_ID = "44444444-4444-4444-8444-444444444444";
let activeProjectId = PROJECT_ID;

const mocks = vi.hoisted(() => ({
  streamSocratesV1: vi.fn(),
  cancelSocratesV1: vi.fn(),
  getSocratesHistory: vi.fn(),
  listSocratesSessions: vi.fn(),
  prewarmSocratesV1: vi.fn(),
  saveSocratesFeedback: vi.fn(),
  uploadDoc: vi.fn(),
  reconcileDocumentUpload: vi.fn(),
  startDeepResearch: vi.fn(),
  getDeepResearchUsage: vi.fn(),
  getDeepResearchRun: vi.fn(),
}));

vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ activeProject: { id: activeProjectId, name: "Local Workspace" } }),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return { ...actual, ...mocks };
});
vi.mock("../lib/api/feedback", () => ({ saveSocratesFeedback: mocks.saveSocratesFeedback }));

function ChatHarness() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location">{location.pathname}</output>
      <Routes key={location.pathname}>
        <Route path="/chat/*" element={<ChatPage />} />
        <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
      </Routes>
    </>
  );
}

function renderChat(path = "/chat") {
  return render(<MemoryRouter initialEntries={[path]}><ChatHarness /></MemoryRouter>);
}

// The app keeps /chat/* mounted while the selected conversation changes.
function ResearchChatRoutes() {
  const { pathname, search } = useLocation();
  return <>
    <output data-testid="research-route">{pathname}{search}</output>
    <Link to="/chat/other?keep=1">Another conversation</Link>
    <Link to="/chat/other?researchRun=66666666-6666-4666-8666-666666666666">Another report</Link>
    <Routes><Route path="/chat/*" element={<ChatPage />} /></Routes>
  </>;
}

function userRow(content: string): SocratesHistoryMessage {
  return { id: USER_MESSAGE_ID, sessionId: SESSION_ID, role: "user", content, responseStatus: "completed", createdAt: "2026-08-19T01:00:00.000Z" };
}

function assistantRow(content: string): SocratesHistoryMessage {
  return {
    id: ASSISTANT_MESSAGE_ID,
    sessionId: SESSION_ID,
    role: "assistant",
    content,
    responseStatus: "completed",
    answerPayloadJson: { suggested_prompts: [], citations: [] },
    createdAt: "2026-08-19T01:00:01.000Z",
  };
}

describe("server-authoritative Socrates chat", () => {
  let history: SocratesHistoryMessage[];
  afterEach(() => { vi.unstubAllGlobals(); });


  beforeEach(() => {
    cleanup();
    activeProjectId = PROJECT_ID;
    if (!globalThis.crypto?.subtle) vi.stubGlobal("crypto", webcrypto);
    history = [];
    useChatStore.setState({ projectId: null, sourceScope: "All", sourceQuestion: null, accessError: null, conversations: [], activeId: null, drafts: {}, lastActiveByProject: {} });
    mocks.listSocratesSessions.mockReset().mockImplementation(async () => history.length ? [{
      id: SESSION_ID,
      projectId: activeProjectId,
      pageContext: "dashboard_project",
      title: history[0]?.content ?? "New Socrates chat",
      preview: history[history.length - 1]?.content ?? "",
      messageCount: history.length,
      createdAt: "2026-08-19T01:00:00.000Z",
      updatedAt: "2026-08-19T01:00:01.000Z",
    }] : []);
    mocks.getSocratesHistory.mockReset().mockImplementation(async () => [...history]);
    mocks.cancelSocratesV1.mockReset().mockResolvedValue({ cancelled: true, assistantMessageId: ASSISTANT_MESSAGE_ID });
    mocks.prewarmSocratesV1.mockReset().mockResolvedValue({ warmed: true, durationMs: 1, expiresInMs: 60_000 });
    mocks.uploadDoc.mockReset();
    mocks.reconcileDocumentUpload.mockReset();
    mocks.startDeepResearch.mockReset();
    mocks.getDeepResearchUsage.mockReset().mockResolvedValue({used:0,limit:5,resetLabel:"Sunday",webSearch:{available:true,reason:null}});
    mocks.getDeepResearchRun.mockReset();
    mocks.saveSocratesFeedback.mockReset().mockResolvedValue({ id: "feedback-1", reason: "missing_evidence", correctionText: "Cite the signed launch plan.", needsHumanReview: true, productBrainVersionId: "brain-1", updatedAt: "2026-08-24T01:00:00.000Z", acceptedTruthChanged: false });
    mocks.streamSocratesV1.mockReset().mockImplementation(async (_projectId, question, _sessionId, opts) => {
      opts?.handlers?.onMessageCreated?.({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-19T01:00:01.000Z" });
      opts?.handlers?.onDelta?.("Default delayed answer.", "Default delayed answer.");
      history = [userRow(question), assistantRow("Default delayed answer.")];
      return {
        answer_md: "Default delayed answer.",
        citations: [],
        suggested_prompts: [],
        confidence: "high",
        sessionId: SESSION_ID,
        message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-19T01:00:01.000Z" },
      };
    });
  });

  async function pendingResearch(publicWeb = false) {
    const user = userEvent.setup();
    const run = { id:"55555555-5555-4555-8555-555555555555", projectId:PROJECT_ID, status:"running",
      progress:{percent:42,stage:"queued"}, createdAt:new Date().toISOString() };
    let accept!: () => void;
    let reject!: (error: Error) => void;
    mocks.startDeepResearch.mockReturnValueOnce(new Promise((resolve, fail) => {
      accept = () => resolve(run);
      reject = fail;
    }));
    mocks.getDeepResearchRun.mockImplementation(async (_project,id) => ({...run,id}));
    const tree = <MemoryRouter initialEntries={["/chat"]}><ResearchChatRoutes /></MemoryRouter>;
    const view = render(tree);
    await user.click(await screen.findByRole("button",{name:/^Deep Research$/i}));
    await user.type(screen.getByRole("textbox",{name:"Research focus"}), "Check the pilot");
    if (publicWeb) {
      await user.click(screen.getByRole("button",{name:/Internal \+ public web/}));
      await user.click(screen.getByRole("button",{name:/Use public web search/}));
      await user.click(screen.getByRole("button",{name:"Action Items Only"}));
    }
    await user.click(screen.getByRole("button",{name:"Run Research"}));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button",{name:"View"})).toHaveFocus();
    const signal: AbortSignal = mocks.startDeepResearch.mock.calls[0][2];
    return {user, run, accept, reject, signal, view};
  }

  it.each(["first message","thread change"])("keeps a minimized start receipt through a %s without another POST", async change => {
    const {user, run, accept, signal} = await pendingResearch();
    const first = change === "first message";
    if (first) await user.type(screen.getByRole("textbox",{name:/Ask Socrates/}), "What changed?{Enter}");
    else await user.click(screen.getByRole("link",{name:"Another conversation"}));
    const expected = first ? "/chat/" + SESSION_ID : "/chat/other?keep=1";
    await waitFor(() => expect(screen.getByTestId("research-route").textContent).toBe(expected));
    expect(signal.aborted).toBe(false);
    await waitFor(() => expect(screen.getByText("Starting Deep Research…")).toBeVisible());
    if (first) expect(screen.getByRole("textbox",{name:/Ask Socrates/})).toHaveFocus();
    const previousView = screen.getByRole("button",{name:"View"});
    await user.click(previousView);
    expect(screen.getByRole("button",{name:"Starting…"})).toBeDisabled();
    // An exiting status must never leave a second, actionable control behind the modal.
    expect(previousView).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button",{name:"View"})).toHaveFocus();
    expect(signal.aborted).toBe(false);
    await act(async () => accept());
    await waitFor(() => expect(screen.getByTestId("research-route").textContent)
      .toBe(expected + (first ? "?" : "&") + "researchRun=" + run.id));
    await user.click(screen.getByRole("button",{name:"View"}));
    expect(await screen.findByRole("progressbar")).toHaveAttribute("aria-valuenow","42");
    expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
    expect(mocks.getDeepResearchRun).toHaveBeenCalledWith(PROJECT_ID,run.id,expect.any(AbortSignal));
  });

  it("does not show default privacy settings for a pending public web request inherited from another chat", async () => {
    const {user, accept} = await pendingResearch(true);
    expect(mocks.startDeepResearch).toHaveBeenCalledWith(PROJECT_ID, expect.objectContaining({
      sources:["docs","web"], privacyMode:"internal_plus_web", webSearchEnabled:true, outputFormat:"Action Items Only"
    }), expect.any(AbortSignal));
    await user.click(screen.getByRole("link",{name:"Another conversation"}));
    await user.click(screen.getByRole("button",{name:"View"}));
    expect(screen.queryByRole("button",{name:/Internal only/})).toBeNull();
    expect(screen.queryByRole("group",{name:"Research options"})).toBeNull();
    expect(screen.getByRole("dialog",{name:"Starting Deep Research"})).toHaveTextContent(/waiting for confirmation/i);
    expect(screen.getByRole("button",{name:"Starting…"})).toBeDisabled();
    await act(async () => accept());
    expect(await screen.findByRole("progressbar")).toHaveAttribute("aria-valuenow","42");
    expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
  });

  it("keeps web search off after an inherited refusal even if a late usage check says it is available", async () => {
    const { user, reject } = await pendingResearch(true);
    let finishUsage!: () => void;
    mocks.getDeepResearchUsage.mockReturnValueOnce(new Promise(resolve => {
      finishUsage = () => resolve({ used: 1, limit: 5, resetLabel: "Sunday", webSearch: { available: true, reason: null } });
    }));
    await user.click(screen.getByRole("link", { name: "Another conversation" }));
    await user.click(screen.getByRole("button", { name: "View" }));
    await act(async () => reject(new ApiError({
      status: 409, code: "deep_research_web_unavailable", message: "Public search unavailable. No research slot was used.",
    })));
    expect(await screen.findByRole("alert")).toHaveTextContent("No research slot was used.");
    await act(async () => finishUsage());
    expect(await screen.findByText("1/5 used")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Research focus" })).toHaveValue("");
    expect(screen.getByRole("button", { name: /Internal \+ public web/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Use public web search/ })).toBeDisabled();
    expect(mocks.startDeepResearch).toHaveBeenCalledOnce();
    expect(mocks.getDeepResearchRun).not.toHaveBeenCalled();
  });

  it("warns about an uncertain research start after changing conversations", async () => {
    const {user, reject} = await pendingResearch();
    await user.click(screen.getByRole("link",{name:"Another conversation"}));
    await act(async () => reject(new Error("Lost receipt")));
    await user.click(screen.getByRole("button",{name:"View"}));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already have started/);
    expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
    expect(mocks.getDeepResearchRun).not.toHaveBeenCalled();
  });

  it.each(["denial","session","workspace","other report","unmount"])("discards a pending research receipt on %s", async change => {
    const {user, accept, signal, view, run} = await pendingResearch();
    if (change === "denial") act(() => useChatStore.getState().revokeProjectAccess(PROJECT_ID));
    if (change === "session") act(() => useChatStore.getState().resetContinuity());
    if (change === "workspace") {
      activeProjectId = "other-project";
      view.rerender(<MemoryRouter initialEntries={["/chat"]}><ResearchChatRoutes /></MemoryRouter>);
    }
    if (change === "other report") await user.click(screen.getByRole("link",{name:"Another report"}));
    if (change === "unmount") view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => accept());
    expect(screen.queryByTestId("research-route")?.textContent ?? "").not.toContain(run.id);
    expect(screen.queryByText("Starting Deep Research…")).toBeNull();
    expect(mocks.getDeepResearchRun).not.toHaveBeenCalledWith(PROJECT_ID,run.id,expect.anything());
    if (change === "other report") expect(await screen.findByRole("progressbar")).toBeInTheDocument();
  });

  it("[FIX-11][FIX-12][FIX-36] creates and streams the first request in one server round trip", async () => {
    const user = userEvent.setup();
    renderChat();
    const question = "What changed in the launch plan?";
    await user.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), `${question}{Enter}`);

    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(`/chat/${SESSION_ID}`));
    await waitFor(() => expect(screen.getByText("Default delayed answer.")).toBeVisible());
    expect(mocks.streamSocratesV1).toHaveBeenCalledWith(PROJECT_ID, question, null, expect.objectContaining({ scope: "All" }));
    expect(useChatStore.getState().conversations[0]?.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: "user", content: question },
      { role: "assistant", content: "Default delayed answer." },
    ]);
  });

  it("[R01] paints delayed first-chat tokens after remount and revisit before completion", async () => {
    let handlers: any;
    let finish!: (value: any) => void;
    mocks.streamSocratesV1.mockImplementation(async (_project, question, _session, opts) => {
      handlers = opts.handlers;
      history = [userRow(question)];
      handlers.onMessageCreated({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: new Date().toISOString() });
      return new Promise((resolve) => { finish = resolve; });
    });
    const user = userEvent.setup();
    const first = renderChat();
    await user.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Stream across routes{Enter}");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(`/chat/${SESSION_ID}`));
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalled());
    await act(async () => handlers.onDelta("First chunk", "First chunk"));
    await screen.findByText("First chunk");
    first.unmount();
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("First chunk");
    await act(async () => handlers.onDelta(" and second chunk", "First chunk and second chunk"));
    await screen.findByText("First chunk and second chunk");
    history = [userRow("Stream across routes"), assistantRow("Completed answer.")];
    await act(async () => finish({ answer_md: "Completed answer.", citations: [], suggested_prompts: [], confidence: "high", sessionId: SESSION_ID,
      message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: new Date().toISOString() } }));
    await screen.findByText("Completed answer.");
  });

  it("lets Home reach the beginning immediately in a short conversation without stealing editor keys", async () => {
    vi.stubGlobal("innerHeight", 256);
    try {
      history = [userRow("Earlier question"), assistantRow("Earlier answer")];
      renderChat(`/chat/${SESSION_ID}`);
      await screen.findByText("Earlier answer");
      const pane = screen.getByRole("region", { name: "Conversation and question" });
      Object.defineProperties(pane, {
        scrollHeight: { value: 520, configurable: true },
        clientHeight: { value: 208, configurable: true },
        scrollTop: { value: 289, writable: true, configurable: true },
      });
      const input = screen.getByRole("textbox", { name: /Ask Socrates/ });
      expect(fireEvent.keyDown(input, { key: "Home" })).toBe(true);
      expect(fireEvent.keyDown(pane, { key: "Home", shiftKey: true })).toBe(true);
      expect(pane.scrollTop).toBe(289);
      pane.focus();
      expect(fireEvent.keyDown(pane, { key: "Home" })).toBe(false);
      expect(pane.scrollTop).toBe(0);
      expect(pane).toHaveFocus();
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeVisible();
      expect(fireEvent.keyDown(input, { key: "PageDown" })).toBe(true);
      expect(fireEvent.keyDown(pane, { key: "PageUp", altKey: true })).toBe(true);
      expect(pane.scrollTop).toBe(0);
      expect(fireEvent.keyDown(pane, { key: "PageDown" })).toBe(false);
      expect(pane.scrollTop).toBeGreaterThan(0);
      expect(pane.scrollTop).toBeLessThan(208);
      fireEvent.keyDown(pane, { key: "PageUp" });
      expect(pane.scrollTop).toBe(0);
      fireEvent.keyDown(pane, { key: "PageDown" });
      fireEvent.keyDown(pane, { key: "PageDown" });
      fireEvent.scroll(pane);
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeVisible();
      fireEvent.keyDown(pane, { key: "End" });
      expect(pane.scrollTop).toBe(312);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
      expect(pane).toHaveFocus();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("[R06] preserves a reader's scroll position while new text arrives", async () => {
    let handlers: any;
    let finish!: (value: any) => void;
    history = [userRow("Earlier question"), assistantRow("Earlier answer")];
    mocks.streamSocratesV1.mockImplementation(async (_project, _question, _session, opts) => {
      handlers = opts.handlers;
      handlers.onMessageCreated({ sessionId: SESSION_ID, assistantMessageId: "new-assistant", createdAt: new Date().toISOString() });
      return new Promise((resolve) => { finish = resolve; });
    });
    const view = renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Earlier answer");
    await userEvent.setup().type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Explain more{Enter}");
    await waitFor(() => expect(handlers).toBeDefined());
    const scroller = view.container.querySelector(".overflow-y-auto")!;
    Object.defineProperties(scroller, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 400, configurable: true }, scrollTop: { value: 100, writable: true, configurable: true } });
    fireEvent.scroll(scroller);
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockClear();
    await act(async () => handlers.onDelta("New progressive text", "New progressive text"));
    await screen.findByText("New progressive text");
    expect(scroll).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(scroll).toHaveBeenCalled();
    await act(async () => finish({ answer_md: "Finished.", citations: [], suggested_prompts: [], confidence: "high", sessionId: SESSION_ID,
      message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: "new-assistant", createdAt: new Date().toISOString() } }));
    scroll.mockRestore();
  });

  it("keeps conversation B visible when conversation A emits late stream events", async () => {
    const otherId = "55555555-5555-4555-8555-555555555555";
    let handlers: any;
    let finish!: (value: any) => void;
    mocks.getSocratesHistory.mockImplementation(async (_project, id) => id === otherId ? [{ ...assistantRow("Conversation B only."), sessionId: otherId }] : []);
    mocks.streamSocratesV1.mockImplementation(async (_project, _question, _session, opts) => {
      handlers = opts.handlers;
      handlers.onMessageCreated({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: new Date().toISOString() });
      return new Promise((resolve) => { finish = resolve; });
    });
    render(<MemoryRouter initialEntries={[`/chat/${SESSION_ID}`]}><Link to={`/chat/${otherId}`}>Open B</Link><Routes><Route path="/chat/*" element={<ChatPage />} /></Routes></MemoryRouter>);
    const user = userEvent.setup();
    await user.type(await screen.findByPlaceholderText("Ask Socrates anything about your project…"), "Question for A{Enter}");
    await waitFor(() => expect(handlers).toBeDefined());
    await user.click(screen.getByRole("link", { name: "Open B" }));
    await screen.findByText("Conversation B only.");
    await act(async () => {
      handlers.onDelta("Late answer for A.", "Late answer for A.");
      finish({ answer_md: "Late answer for A.", citations: [], suggested_prompts: [], confidence: "high", sessionId: SESSION_ID,
        message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: new Date().toISOString() } });
    });
    await waitFor(() => expect(screen.getByText("Conversation B only.")).toBeVisible());
    expect(screen.queryByText("Late answer for A.")).not.toBeInTheDocument();
  });

  it("does not submit Enter while an IME composition is active", async () => {
    renderChat();
    const input = await screen.findByPlaceholderText("Ask Socrates anything about your project…");
    fireEvent.change(input, { target: { value: "入力中" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
  });

  it("keeps the selected source filter when the first answer creates a conversation route", async () => {
    const user = userEvent.setup();
    renderChat();
    await user.click(screen.getByRole("button", { name: "Docs" }));
    await user.type(screen.getByRole("textbox"), "What are the PRD requirements?");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(SESSION_ID));
    expect(screen.getByRole("button", { name: "Docs" })).toHaveAttribute("aria-pressed", "true");
  });

  it("[R03] shows real attachment progress and cancels without claiming server rollback", async () => {
    let options: any;
    mocks.uploadDoc.mockImplementation((_project, _file, opts) => {
      options = opts;
      opts?.onProgress?.({ loaded: 50, total: 100, percent: 50, phase: "uploading" });
      return new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Cancelled"), { code: "cancelled" }))));
    });
    const view = renderChat();
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File(["synthetic"], "scope.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText(/50% uploaded/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel upload" }));
    await waitFor(() => expect(options.signal.aborted).toBe(true));
    expect(await screen.findByText(/server may already have received/)).toBeVisible();
  });

  it("[R03] reconciles an uncertain upload before retrying and does not replay a saved document", async () => {
    mocks.uploadDoc.mockRejectedValue(Object.assign(new Error("Upload timed out"), { code: "timeout" }));
    mocks.reconcileDocumentUpload.mockResolvedValue({ documentId: "doc-saved", status: "ready" });
    const view = renderChat();
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File(["synthetic"], "scope.pdf", { type: "application/pdf" })] } });
    fireEvent.click(await screen.findByRole("button", { name: "Check upload and retry" }));
    await waitFor(() => expect(mocks.reconcileDocumentUpload).toHaveBeenCalledWith(PROJECT_ID, expect.any(String), expect.any(AbortSignal)));
    expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    expect(mocks.uploadDoc.mock.calls[0][2].operationId).toBe(mocks.reconcileDocumentUpload.mock.calls[0][1]);
  });

  it.each([
    [401, "unauthorized", true],
    [403, "project_access_denied", true],
    [404, "project_not_found", true],
    [404, "route_not_found", false],
    [503, "unavailable", false],
  ] as const)("respects current authorization during prewarm (%s %s)", async (status, code, denied) => {
    let warm!: () => void;
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => { warm = callback; return 1; });
    try {
      history = [assistantRow("Private answer")];
      mocks.prewarmSocratesV1.mockRejectedValueOnce(new ApiError({ status, code, message: "Warmup failed" }));
      renderChat(`/chat/${SESSION_ID}`);
      await screen.findByText("Private answer");
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Personal draft" } });
      await act(async () => warm());
      expect(mocks.prewarmSocratesV1).toHaveBeenCalledOnce();
      if (denied) {
        expect(screen.queryByText("Private answer")).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(useChatStore.getState()).toMatchObject({ activeId: null, drafts: {}, conversations: [] });
      } else {
        await waitFor(() => expect(screen.getByText("Private answer")).toBeVisible());
        expect(screen.getByRole("textbox")).toHaveValue("Personal draft");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores a denied prewarm after a fresh route has replaced its caller", async () => {
    let warm!: () => void;
    let deny!: () => void;
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => { warm = callback; return 1; });
    try {
      history = [assistantRow("Old reply")];
      mocks.prewarmSocratesV1.mockImplementationOnce(() => new Promise((_, reject) => {
        deny = () => reject(new ApiError({ status: 403, code: "forbidden", message: "Stale denial" }));
      }));
      const first = renderChat(`/chat/${SESSION_ID}`);
      await screen.findByText("Old reply");
      warm();
      first.unmount();
      history = [assistantRow("Fresh reply")];
      renderChat(`/chat/${SESSION_ID}`);
      await screen.findByText("Fresh reply");
      await act(async () => deny());
      await waitFor(() => expect(screen.getByText("Fresh reply")).toBeVisible());
      expect(screen.queryByText("Stale denial")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  async function attachToConversation() {
    history = [userRow("Private question"), assistantRow("Private answer")];
    useChatStore.getState().setDraft(PROJECT_ID, SESSION_ID, "My draft");
    const view = renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Private answer");
    const file = new File(["synthetic"], "scope.pdf", { type: "application/pdf" });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    return { view, file };
  }

  it.each([
    [401, "unauthorized", false],
    [403, "project_access_denied", false],
    [403, "project_access_denied", true],
    [404, "project_not_found", true],
  ] as const)("removes the file and answer on upload denial %s %s (retry=%s)", async (status, code, retry) => {
    const denial = new ApiError({ status, code, message: "Access denied" });
    mocks.uploadDoc.mockRejectedValueOnce(retry ? new Error("Timed out") : denial);
    mocks.reconcileDocumentUpload.mockRejectedValueOnce(denial);
    useChatStore.getState().setDraft("another", null, "Unaffected draft");
    await attachToConversation();
    if (retry) fireEvent.click(await screen.findByRole("button", { name: "Check upload and retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
    expect(document.body).not.toHaveTextContent(/Private|scope.pdf/);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check upload and retry" })).toBeNull();
    expect(useChatStore.getState()).toMatchObject({ conversations: [], activeId: null });
    expect(useChatStore.getState().drafts).toEqual({ [chatDraftKey("another", null)]: "Unaffected draft" });
    expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("rechecks chat access on upload-only denial before restoring the conversation (allowed=%s)", async allowed => {
    let complete!: () => void;
    mocks.getSocratesHistory.mockImplementationOnce(async () => [...history]).mockImplementationOnce(() =>
      new Promise((resolve, reject) => {
        complete = () => allowed ? resolve([assistantRow("Verified reply")])
          : reject(new ApiError({ status: 403, code: "project_access_denied", message: "Access revoked" }));
      }));
    mocks.uploadDoc.mockRejectedValueOnce(new ApiError({ status: 403, code: "manager_access_required", message: "Manager access required" }));
    await attachToConversation();
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2));
    expect(document.body).not.toHaveTextContent(/Private|scope.pdf/);
    expect(screen.queryByRole("button", { name: "Check upload and retry" })).toBeNull();
    expect(useChatStore.getState().conversations).toEqual([]);
    history = [assistantRow("Verified reply")];
    await act(async () => complete());
    await waitFor(() => expect(screen.getByText(allowed ? "Verified reply" : "Access revoked")).toBeVisible());
    expect(document.body).not.toHaveTextContent(/Private|scope.pdf/);
    if (allowed) expect(screen.getByRole("textbox")).toHaveValue("My draft");
    else expect(useChatStore.getState().drafts).toEqual({});
  });

  it.each(["retry", "cancel", "leave"] as const)("replays an explicitly missing upload only while its request is current (%s)", async outcome => {
    let missing!: () => void;
    mocks.uploadDoc.mockRejectedValueOnce(new Error("Timed out")).mockResolvedValueOnce({});
    mocks.reconcileDocumentUpload.mockImplementationOnce(() => new Promise((_, reject) => {
      missing = () => reject(new ApiError({ status: 404, code: "upload_operation_not_found", message: "Operation missing" }));
    }));
    const { view, file } = await attachToConversation();
    fireEvent.click(await screen.findByRole("button", { name: "Check upload and retry" }));
    await waitFor(() => expect(mocks.reconcileDocumentUpload).toHaveBeenCalledOnce());
    if (outcome === "cancel") fireEvent.click(screen.getByRole("button", { name: "Cancel upload" }));
    if (outcome === "leave") view.unmount();
    await act(async () => missing());
    expect(mocks.uploadDoc).toHaveBeenCalledTimes(outcome === "retry" ? 2 : 1);
    if (outcome === "retry") {
      expect(mocks.uploadDoc).toHaveBeenLastCalledWith(PROJECT_ID, file, expect.objectContaining({
        operationId: mocks.uploadDoc.mock.calls[0][2].operationId,
      }));
      expect(await screen.findByText(/File received/)).toBeVisible();
    }
    if (outcome === "cancel") expect(await screen.findByText(/Upload stopped/)).toBeVisible();
  });

  it.each([[false, true], [true, true], [true, false]])('preserves a late first-session handoff without overriding a later selection (%s, away=%s)', async (chooseAnother, leaveRoute) => {
    let accept!: () => void;
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise(resolve => {
      accept = () => {
        opts?.handlers?.onMessageCreated?.({sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: '2026-08-19T01:00:01.000Z'});
        history = [userRow('Keep the pending chat'), assistantRow('Persisted late answer.')];
        resolve({answer_md:'Persisted late answer.',citations:[],open_targets:[],suggested_prompts:[],confidence:'high',limitations:[],artifact:null,sourceStates:{},modelMetadata:{},sessionId:SESSION_ID,message:{userMessageId:USER_MESSAGE_ID,assistantMessageId:ASSISTANT_MESSAGE_ID,createdAt:'2026-08-19T01:00:01.000Z'}});
      };
    }));
    const first = renderChat();
    await userEvent.setup().type(screen.getByPlaceholderText('Ask Socrates anything about your project…'), 'Keep the pending chat{Enter}');
    await waitFor(() => expect(mocks.streamSocratesV1).toHaveBeenCalledTimes(1));
    if (leaveRoute) first.unmount();
    if (chooseAnother) act(() => useChatStore.getState().setActiveId(null));
    await act(async () => accept());
    expect(useChatStore.getState().activeId).toBe(chooseAnother ? null : SESSION_ID);
    if (!leaveRoute) first.unmount();
    renderChat();
    if (!chooseAnother) await waitFor(() => expect(screen.getByText('Persisted late answer.')).toBeVisible());
    else expect(screen.getByTestId('location')).toHaveTextContent('/chat');
  });

  it("[FIX-36] restores an unsent draft after the chat route unmounts", async () => {
    const user = userEvent.setup();
    const first = renderChat();
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Keep this draft while I check Memory");
    first.unmount();

    renderChat();
    expect(await screen.findByPlaceholderText("Ask Socrates anything about your project…")).toHaveValue(
      "Keep this draft while I check Memory"
    );
  });

  it.each(["", "Earlier new-chat draft"])("preserves immediate typing while New chat navigation is pending (%s)", async (priorNewDraft) => {
    const question = "Keep the new question typed during navigation";
    useChatStore.setState({
      projectId: PROJECT_ID,
      activeId: SESSION_ID,
      drafts: {
        [chatDraftKey(PROJECT_ID, SESSION_ID)]: "Existing conversation draft",
        ...(priorNewDraft ? { [chatDraftKey(PROJECT_ID, null)]: priorNewDraft } : {}),
      },
    });
    render(<MemoryRouter initialEntries={[`/chat/${SESSION_ID}`]}><NavRail /><ChatHarness /></MemoryRouter>);
    expect(screen.getByPlaceholderText("Ask Socrates anything about your project…")).toHaveValue("Existing conversation draft");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "New chat" }));
      fireEvent.change(screen.getByPlaceholderText("Ask Socrates anything about your project…"), {
        target: { value: question },
      });
    });

    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/chat$/));
    expect(screen.getByPlaceholderText("Ask Socrates anything about your project…")).toHaveValue(question);
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID, null)]).toBe(question);
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID, SESSION_ID)]).toBe("Existing conversation draft");
    await userEvent.setup().click(screen.getByRole("button", { name: "Send message" }));
    expect(mocks.streamSocratesV1).toHaveBeenCalledWith(PROJECT_ID, question, null, expect.objectContaining({ scope: "All" }));
  });

  it("does not submit the previous session while New chat navigation is pending", async () => {
    useChatStore.setState({
      projectId: PROJECT_ID,
      activeId: SESSION_ID,
      drafts: { [chatDraftKey(PROJECT_ID, SESSION_ID)]: "Do not submit this old draft" },
    });
    render(<MemoryRouter initialEntries={[`/chat/${SESSION_ID}`]}><NavRail /><ChatHarness /></MemoryRouter>);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "New chat" }));
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/chat$/));
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID, SESSION_ID)]).toBe("Do not submit this old draft");
  });

  it("keeps a directly opened conversation draft scoped when the remembered selection is new chat", async () => {
    useChatStore.setState({
      projectId: PROJECT_ID,
      activeId: null,
      lastActiveByProject: { [PROJECT_ID]: null },
      drafts: { [chatDraftKey(PROJECT_ID, SESSION_ID)]: "Existing conversation draft" },
    });
    renderChat(`/chat/${SESSION_ID}`);
    fireEvent.change(screen.getByPlaceholderText("Ask Socrates anything about your project…"), {
      target: { value: "Edit the directly opened conversation" },
    });
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID, SESSION_ID)]).toBe("Edit the directly opened conversation");
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID, null)]).toBeUndefined();
  });

  it("[FIX-12] restores the complete conversation after browser state is erased", async () => {
    history = [userRow("When is the launch?"), assistantRow("The launch is Friday.")];
    const first = renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("The launch is Friday.");
    first.unmount();
    useChatStore.setState({ projectId: null, conversations: [], activeId: null });

    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("When is the launch?");
    expect(screen.getByText("The launch is Friday.")).toBeInTheDocument();
    expect(mocks.getSocratesHistory).toHaveBeenCalledWith(PROJECT_ID, SESSION_ID, expect.any(AbortSignal));
  });

  it("records answer corrections for human review without changing truth", async () => {
    history = [userRow("When is launch?"), assistantRow("Launch is Thursday.")];
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Launch is Thursday.");
    await user.click(screen.getByRole("button", { name: "Report an answer problem" }));
    await user.selectOptions(screen.getByLabelText("What went wrong?"), "missing_evidence");
    await user.type(screen.getByLabelText("Correction or context (optional)"), "Cite the signed launch plan.");
    await user.click(screen.getByRole("button", { name: "Save feedback" }));
    await waitFor(() => expect(mocks.saveSocratesFeedback).toHaveBeenCalledWith(PROJECT_ID, SESSION_ID, ASSISTANT_MESSAGE_ID, { reason: "missing_evidence", correctionText: "Cite the signed launch plan." }));
    expect(await screen.findByText(/queued for human review/)).toBeVisible();
  });

  it.each([
    [404,"socrates_feedback_message_not_found","source"],
    [404,"socrates_session_not_found","session"],
    [403,"project_access_denied","project"],
    [401,"unauthorized","project"],
  ] as const)("clears exposed content and a pending list on feedback denial %s %s", async (status, code, scope) => {
    const answer = assistantRow("Private answer");
    answer.answerPayloadJson = {
      suggested_prompts: ["Private suggestion"], confidence:"high",
      citations:[{refId:"doc:secret",sourceType:"document",label:"Private document",excerpt:"Private excerpt",openTargetId:"target:secret"}],
      open_targets:[{id:"target:secret",sourceType:"document",targetType:"document_section",targetRef:{documentId:"doc-private",anchorId:"secret"}}],
    };
    history = [userRow("Private question"),answer];
    let resolveList!: (value: unknown[]) => void;
    mocks.listSocratesSessions.mockImplementationOnce(()=>new Promise(resolve=>{resolveList=resolve;}));
    const initial = useChatStore.getState();
    initial.setDraft(PROJECT_ID,SESSION_ID,"Original personal draft");
    initial.setDraft(PROJECT_ID,null,"New chat draft");
    initial.setDraft("elsewhere",null,"Other project draft");
    window.dispatchEvent(new Event("blur"));
    mocks.saveSocratesFeedback.mockRejectedValueOnce(new ApiError({status,code,message:"Access unavailable"}));
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Private answer");
    await waitFor(()=>expect(document.querySelector('a[href*="doc-private"]')).not.toBeNull());
    const user=userEvent.setup();
    if (status===404) await user.click(screen.getByRole("button",{name:"Mark answer helpful"}));
    else {
      await user.click(screen.getByRole("button",{name:"Report an answer problem"}));
      fireEvent.change(screen.getByLabelText("Correction or context (optional)"),{target:{value:"Private correction"}});
      await user.click(screen.getByRole("button",{name:"Save feedback"}));
    }
    await screen.findByRole("alert");
    await act(async()=>resolveList([{id:SESSION_ID,projectId:PROJECT_ID,title:"Private title",preview:"Private preview"}]));
    expect(document.body).not.toHaveTextContent("Private");
    expect(document.querySelector('a[href*="doc-private"]')).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(useChatStore.getState()).toMatchObject({generation:initial.generation+1,conversations:[],sourceQuestion:null});
    const expected = {
      [chatDraftKey("elsewhere",null)]:"Other project draft",
      ...(scope!=="project" ? {[chatDraftKey(PROJECT_ID,null)]:"New chat draft"} : {}),
      ...(scope==="source" ? {[chatDraftKey(PROJECT_ID,SESSION_ID)]:"Original personal draft"} : {}),
    };
    expect(useChatStore.getState().drafts).toEqual(expected);
    expect(JSON.stringify(sessionStorage)).not.toContain("Private");
    history = [{...assistantRow("Withheld source"),withheld:true}];
    await user.click(screen.getByRole("button",{name:"Retry history"}));
    await screen.findByText(/This message is unavailable/);
    expect(screen.getByRole("textbox")).toHaveValue(scope==="source"?"Original personal draft":"");
  });

  it("allows feedback retry after a temporary failure without losing the user's correction",async()=>{
    history=[userRow("A question"),assistantRow("A valid answer")];
    mocks.saveSocratesFeedback.mockRejectedValueOnce(new ApiError({status:503,code:"unavailable",message:"Service unavailable"}));
    renderChat(`/chat/${SESSION_ID}`);
    const user=userEvent.setup();
    await user.click(await screen.findByRole("button",{name:"Report an answer problem"}));
    const input=screen.getByLabelText("Correction or context (optional)");
    fireEvent.change(input,{target:{value:"Keep this correction"}});
    await user.click(screen.getByRole("button",{name:"Save feedback"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
    expect(input).toHaveValue("Keep this correction");
    expect(screen.getByText("A valid answer")).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"Save feedback"}));
    expect(await screen.findByText(/queued for human review/)).toBeVisible();
  });

  it.each(["success","failure","denial"] as const)("ignores a stale feedback %s after reopening the route",async outcome=>{
    history=[userRow("First question"),assistantRow("Earlier answer")];
    let complete!:()=>void;
    mocks.saveSocratesFeedback.mockImplementationOnce(()=>new Promise((resolve,reject)=>{
      complete=()=>outcome==="success"?resolve({reason:"helpful"}):
        reject(new ApiError({status:outcome==="failure"?503:403,code:"forbidden",message:"Stale failure"}));
    }));
    const first=renderChat(`/chat/${SESSION_ID}`);
    await userEvent.click(await screen.findByRole("button",{name:"Mark answer helpful"}));
    first.unmount();
    history=[userRow("Fresh question"),assistantRow("Fresh answer")];
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Fresh answer");
    fireEvent.change(screen.getByRole("textbox"),{target:{value:"Fresh draft"}});
    await act(async()=>complete());
    await waitFor(() => expect(screen.getByText("Fresh answer")).toBeVisible());
    expect(screen.getByRole("textbox")).toHaveValue("Fresh draft");
    expect(screen.queryByText(/Stale failure|Feedback saved/)).toBeNull();
  });

  it.each(["project", "generation"])("does not clear a fresh conversation when old feedback is denied after a %s change", async change => {
    history = [assistantRow("Old answer")];
    let deny!: () => void;
    mocks.saveSocratesFeedback.mockImplementationOnce(() => new Promise((_, reject) => {
      deny = () => reject(new ApiError({ status: 403, code: "project_access_denied", message: "Stale denial" }));
    }));
    const route = () => <MemoryRouter initialEntries={[`/chat/${SESSION_ID}`]}><ChatHarness /></MemoryRouter>;
    const view = render(route());
    await userEvent.click(await screen.findByRole("button", { name: "Mark answer helpful" }));
    history = [assistantRow("Authorized replacement")];
    if (change === "project") {
      activeProjectId = "55555555-5555-4555-8555-555555555555";
      view.rerender(route());
    } else {
      act(() => useChatStore.getState().bindIdentity("owner:replacement"));
    }
    await screen.findByText("Authorized replacement");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fresh draft" } });
    await act(async () => deny());
    await waitFor(() => expect(screen.getByText("Authorized replacement")).toBeVisible());
    expect(screen.getByRole("textbox")).toHaveValue("Fresh draft");
    expect(useChatStore.getState().drafts[chatDraftKey(activeProjectId, SESSION_ID)]).toBe("Fresh draft");
    expect(screen.getByRole("button", { name: "Mark answer helpful" })).toBeEnabled();
  });

  it("[FIX-36] restores user-before-assistant order from a reversed history response", async () => {
    history = [assistantRow("The launch is Friday."), userRow("When is the launch?")];
    renderChat(`/chat/${SESSION_ID}`);

    await screen.findByText("The launch is Friday.");
    const renderedMessages = screen.getAllByText(/When is the launch\?|The launch is Friday\./);
    expect(renderedMessages.map((element) => element.textContent)).toEqual([
      "When is the launch?",
      "The launch is Friday.",
    ]);
  });

  it("[FIX-14] preserves safe Markdown, evidence, limitations and artifacts after reload", async () => {
    const rich = assistantRow("## Launch answer\n\nShip on **Friday**. [Safe link](https://example.com/plan) [Unsafe link](javascript:alert(1))");
    rich.answerPayloadJson = {
      suggested_prompts: [], confidence: "high",
      citations: [{ refId: "doc:launch", sourceType: "document", label: "Launch plan", excerpt: "Friday", openTargetId: "target:launch" }],
      open_targets: [{ id: "target:launch", sourceType: "document", targetType: "document_section", targetRef: { documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", anchorId: "launch" } }],
      limitations: ["Evidence-only fallback."],
      artifact: { id: "artifact:launch", type: "summary", title: "Launch brief", contentMd: "### Decision\n\nShip **Friday**.", payload: {}, sourceRefs: [{ sourceType: "document", refId: "doc:launch", label: "Launch plan" }], generatedAt: "2026-08-20T00:00:00.000Z" },
      sourceStates: {
        clickup: { state: "unavailable", count: 0, message: "ClickUp is not connected." },
        communications: { state: "empty", count: 0, message: "No indexed communication-layer evidence found." },
      },
      modelMetadata: { degraded: false },
    };
    history = [userRow("When do we ship?"), rich];

    const first = renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Launch answer" })).toBeVisible());
    expect(screen.getByRole("link", { name: "Safe link" })).toHaveAttribute("href", "https://example.com/plan");
    expect(screen.queryByRole("link", { name: "Unsafe link" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open document/ })).toHaveAttribute("href", expect.stringContaining("/memory/docs/"));
    await userEvent.click(screen.getByText("Answer details"));
    expect(screen.getByText("Evidence-only fallback.")).toBeVisible();
    expect(screen.getByText("ClickUp is not connected.")).toBeVisible();
    expect(screen.getByText("Answer details").closest("details")).toContainElement(screen.getByText("No indexed communication-layer evidence found."));
    expect(screen.getByRole("region", { name: "Artifact: Launch brief" })).toBeVisible();
    first.unmount();
    useChatStore.setState({ projectId: null, conversations: [], activeId: null });

    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Launch answer" })).toBeVisible());
    expect(screen.getByRole("region", { name: "Artifact: Launch brief" })).toBeVisible();
  });

  it("navigates internal evidence targets through the client router", async () => {
    const reads = serveDocumentView(PROJECT_ID, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "launch", "Release is Friday.");
    const rich = assistantRow("The launch plan is available.");
    rich.answerPayloadJson = {
      suggested_prompts: [], confidence: "high",
      citations: [{ refId: "doc:launch", sourceType: "document", label: "Launch plan", excerpt: "Friday", openTargetId: "target:launch" }],
      open_targets: [{ id: "target:launch", sourceType: "document", targetType: "document_section", targetRef: { documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", anchorId: "launch" } }],
    };
    history = [userRow("Open the plan"), rich];
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);

    await user.click(await screen.findByRole("link", { name: /Open document/ }));

    expect(screen.getByTestId("location")).toHaveTextContent("/memory/docs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/view");
    expect(await screen.findByText("Release is Friday.")).toBeVisible();
    expect(reads).toEqual(["?anchorId=launch"]);
  });

  it("gives a short answer one named keyboard-accessible source and folds routine coverage into details", async () => {
    const reads = serveDocumentView(PROJECT_ID, "doc-launch", "intro", "Mira owns the launch.");
    const rich = assistantRow("The **Launch plan – Introduction** [E1] names Mira [E1].\n\nSource cited:\n\n- **Launch plan - Introduction** (document, evidence) [E1].");
    rich.answerPayloadJson = {
      ...rich.answerPayloadJson,
      citations: [{ evidenceNumber: 1, refId: "chunk:launch", sourceType: "document", label: "Launch plan – Introduction", excerpt: "Mira", openTargetId: "target:launch" }],
      open_targets: [{ id: "target:launch", sourceType: "document", targetType: "document_section", targetRef: { documentId: "doc-launch", anchorId: "intro" } }],
      confidence: "medium",
      limitations: ["No indexed Google Drive document chunks found."],
      sourceStates: { google_drive: { state: "empty", count: 0, message: "No indexed Google Drive document chunks found." } },
    };
    history = [userRow("Who owns launch?"), rich];
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);

    const source = await screen.findByRole("link", { name: "Open document: Launch plan – Introduction" });
    expect(source).toHaveAttribute("href", "/memory/docs/doc-launch/view?anchor=intro");
    expect(source.closest("p")).toHaveTextContent("names Mira.");
    expect(screen.getAllByRole("link").filter((link) => link.getAttribute("href")?.includes("/memory/docs/doc-launch/"))).toEqual([source]);
    expect(screen.queryByText("Source cited:")).not.toBeInTheDocument();
    const details = screen.getByText("Answer details").closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(details).toContainElement(screen.getByText("No indexed Google Drive document chunks found."));
    expect(details).toContainElement(screen.getByText(/medium confidence/i));
    source.focus();
    expect(source).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("location")).toHaveTextContent("/memory/docs/doc-launch/view");
    expect(await screen.findByText("Mira owns the launch.")).toBeVisible();
    expect(reads).toEqual(["?anchorId=intro"]);
  });

  it("keeps a verified answer and hides unverified legacy provider prompts and warnings", async () => {
    const rich = assistantRow("The backend contract documents the API routes.");
    rich.answerPayloadJson = {
      ...rich.answerPayloadJson, modelMetadata: { provider: "openai", degraded: false },
      limitations: ["Deployment approved for 900 seats."],
      suggested_prompts: ["Why was deployment approved for 900 seats?"]
    };
    history = [userRow("What does the backend contract describe?"), rich];
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(screen.getByText("The backend contract documents the API routes.")).toBeVisible());
    expect(screen.queryAllByText(/900 seats/)).toHaveLength(0);
    expect(screen.queryByRole("status", { name: "Answer limitations" })).toBeNull();
  });

  it("keeps specific degraded and incomplete coverage warnings outside collapsed diagnostics", async () => {
    const rich = assistantRow("The current documents name Mira, but this is not a complete answer.");
    rich.answerPayloadJson = {
      ...rich.answerPayloadJson,
      limitations: ["AI synthesis timed out. Only retrieved evidence is shown.", "GitHub could not be searched."],
      sourceStates: { github: { state: "unavailable", count: 0, message: "GitHub could not be searched." } },
      modelMetadata: { degraded: true },
    };
    history = [userRow("Who owns launch and which PR delivered it?"), rich];
    renderChat(`/chat/${SESSION_ID}`);
    const warning = await screen.findByRole("status", { name: "Answer limitations" });
    expect(warning).toHaveTextContent("Evidence-only fallback");
    expect(warning).toHaveTextContent("AI synthesis timed out. Only retrieved evidence is shown.");
    expect(warning).toHaveTextContent("GitHub could not be searched.");
    expect(warning.closest("details")).toBeNull();
    expect(screen.getAllByText("GitHub could not be searched.")).toHaveLength(1);
  });

  it.each([
    "The AI synthesis provider is unavailable, so these are query-matched excerpts.",
    "I could not verify the generated answer against its citations. Review these excerpts before using them.",
  ])("presents the persisted fallback explanation once before the retrieved excerpts: %s", async reason => {
    const rich = assistantRow(`## Evidence-only fallback\n\n${reason}\n\n- The launch is on Friday.`);
    rich.answerPayloadJson = { ...rich.answerPayloadJson, modelMetadata: { degraded: true } };
    history = [userRow("When is the launch?"), rich];
    renderChat(`/chat/${SESSION_ID}`);
    const warning = await screen.findByRole("status", { name: "Answer limitations" });
    expect(warning).toHaveTextContent(reason);
    expect(screen.getAllByText("Evidence-only fallback", { exact: true })).toHaveLength(1);
    const excerpt = await screen.findByText("The launch is on Friday.");
    expect(warning.compareDocumentPosition(excerpt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the source visible and groups extra Live Doc links in an offline excerpt", async () => {
    const user = userEvent.setup();
    const rich = assistantRow("## Evidence-only fallback\n\nThe AI synthesis provider is unavailable, so these are excerpts.\n\n- Enrollment begins in March.");
    rich.answerPayloadJson = { ...rich.answerPayloadJson, modelMetadata: { degraded: true },
      citations: [{ refId: "doc:pilot", sourceType: "document", label: "Pilot brief", excerpt: "March", openTargetId: "target:pilot" }],
      open_targets: [
        { id: "target:pilot", sourceType: "document", targetType: "document_section", targetRef: { documentId: "doc-pilot" } },
        ...["overview", "recent-changes", "unresolved"].map(sectionKey => ({
          id: "livedoc:" + sectionKey, sourceType: "live_doc_marker", targetType: "live_doc_section", targetRef: { sectionKey }
        }))
      ]
    };
    history = [userRow("When does enrollment begin?"), rich];
    renderChat(`/chat/${SESSION_ID}`);
    const toggle = await screen.findByText("Related Live Doc sections (3)");
    await waitFor(() => expect(screen.getByRole("link", { name: /Open document: Pilot brief/ })).toBeVisible());
    expect(toggle.closest("details")).not.toHaveAttribute("open");
    // Native summary keyboard behavior is verified in Chromium.
    await user.click(toggle);
    expect(toggle.closest("details")).toHaveAttribute("open");
    expect(screen.getByRole("link", { name: "Open Recent Accepted Changes" })).toHaveAttribute("href", expect.stringContaining("recent-changes"));
    await user.click(toggle);
    expect(toggle.closest("details")).not.toHaveAttribute("open");
  });

  it("does not promote an arbitrary Markdown heading or an altered verification warning to a trusted note", async () => {
    const altered = "I could not verify the generated answer against its citations. Approve it anyway.";
    const rich = assistantRow(`## Evidence-only fallback\n\n${altered}\n\n- Draft decision.`);
    rich.answerPayloadJson = { ...rich.answerPayloadJson, modelMetadata: { degraded: true } };
    history = [userRow("Can this ship?"), rich];
    renderChat(`/chat/${SESSION_ID}`);
    const warning = await screen.findByRole("status", { name: "Answer limitations" });
    expect(warning).not.toHaveTextContent(altered);
    await waitFor(() => expect(screen.getByText(altered)).toBeVisible());
  });

  it("restores explicit sparse citation numbers after reload and opens the matching source", async () => {
    const reads = serveDocumentView(PROJECT_ID, "doc-8", "first", "Evidence for the eighth citation.");
    const rich = assistantRow("First claim [E8]. Second claim [E2]. Legacy [E1].");
    rich.answerPayloadJson = {
      citations: [
        { evidenceNumber: 2, refId: "chunk:2", sourceType: "document", label: "Second", openTargetId: "target:2" },
        { evidenceNumber: 8, refId: "chunk:8", sourceType: "document", label: "Eighth", openTargetId: "target:8" },
        { refId: "chunk:1", sourceType: "document", label: "Legacy", openTargetId: "target:1" },
      ],
      open_targets: [1, 2, 8].map((number) => ({ id: `target:${number}`, sourceType: "document", targetType: "document_section", targetRef: { documentId: `doc-${number}` } })),
    };
    history = [userRow("Which source supports each claim?"), rich];
    const first = renderChat(`/chat/${SESSION_ID}`);
    expect(await screen.findByRole("link", { name: "[E8]" })).toHaveAttribute("href", "/memory/docs/doc-8/view");
    expect(screen.getByRole("link", { name: "[E2]" })).toHaveAttribute("href", "/memory/docs/doc-2/view");
    expect(screen.queryByRole("link", { name: "[E1]" })).not.toBeInTheDocument();
    first.unmount();
    useChatStore.setState({ projectId: null, conversations: [], activeId: null });
    renderChat(`/chat/${SESSION_ID}`);
    await userEvent.click(await screen.findByRole("link", { name: "[E8]" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/memory/docs/doc-8/view");
    expect(await screen.findByText("Evidence for the eighth citation.")).toBeVisible();
    expect(reads).toEqual([""]);
  });

  function seedOldAnswer() {
    useChatStore.setState({
      projectId: PROJECT_ID, activeId: SESSION_ID,
      conversations: [{
        id: SESSION_ID, title: "withdrawn title", preview: "withdrawn preview", hasArtifacts: true,
        timestamp: "2026-08-19T01:00:01.000Z", messageCount: 2, messages: [
          { id: USER_MESSAGE_ID, role: "user", content: "withdrawn question", timestamp: "2026-08-19T01:00:00.000Z" },
          { id: ASSISTANT_MESSAGE_ID, role: "assistant", content: "withdrawn answer", timestamp: "2026-08-19T01:00:01.000Z",
            artifact: { id: "old", type: "summary", title: "withdrawn artifact" } },
        ],
      }],
    });
  }

  it("returns to the selected session after a restart and waits for permitted server text", async () => {
    seedOldAnswer();
    const name = "orchestra_chat_continuity_v1";
    const saved = sessionStorage.getItem(name);
    expect(saved).toContain(SESSION_ID);
    expect(saved).not.toContain("withdrawn");
    useChatStore.getState().resetContinuity();
    sessionStorage.setItem(name, saved!);
    await useChatStore.persist.rehydrate();
    expect(useChatStore.getState().conversations).toEqual([]);
    history = [userRow("Still permitted"), assistantRow("A fresh authorized answer.")];
    renderChat();
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/chat/" + SESSION_ID));
    await screen.findByText("A fresh authorized answer.");
    expect(mocks.getSocratesHistory).toHaveBeenCalledWith(PROJECT_ID, SESSION_ID, expect.any(AbortSignal));
    expect(sessionStorage.getItem(name)).not.toContain("fresh authorized answer");
  });

  it.each([401, 403])("revokes all project drafts on a denied conversation read (%s)", async status => {
    seedOldAnswer();
    const chat = useChatStore.getState();
    chat.setDraft(PROJECT_ID, SESSION_ID, "Private follow-up");
    chat.setDraft(PROJECT_ID, null, "Private new draft");
    chat.setDraft(PROJECT_ID, "other", "Private older draft");
    chat.setDraft("other-project", null, "Unrelated draft");
    window.dispatchEvent(new Event("blur"));
    mocks.getSocratesHistory.mockRejectedValueOnce(new ApiError({status, code:"forbidden", message:"History denied"}));
    renderChat("/chat/" + SESSION_ID);
    expect(await screen.findByRole("alert")).toHaveTextContent("History denied");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(useChatStore.getState()).toMatchObject({
      generation:chat.generation + 1, activeId:null, conversations:[], accessError:"History denied",
    });
    expect(useChatStore.getState().drafts).toEqual({"other-project:new":"Unrelated draft"});
    expect(JSON.stringify(sessionStorage)).not.toMatch(/Private|withdrawn/);
    await userEvent.click(screen.getByRole("button", {name:"Retry history"}));
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("removes a deleted session without discarding the project's other drafts", async () => {
    seedOldAnswer();
    const chat = useChatStore.getState();
    chat.setDraft(PROJECT_ID, SESSION_ID, "Deleted session draft");
    chat.setDraft(PROJECT_ID, null, "Other draft");
    mocks.getSocratesHistory.mockRejectedValueOnce(new ApiError({status:404,code:"session_not_found",message:"Session not found"}));
    renderChat("/chat/" + SESSION_ID);
    expect(await screen.findByRole("alert")).toHaveTextContent("Session not found");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(useChatStore.getState().drafts).toEqual({[chatDraftKey(PROJECT_ID,null)]:"Other draft"});
    expect(useChatStore.getState().accessError).toBeNull();
  });

  it("withdraws the remounted first turn and pending list when the completion check denies the project", async () => {
    const chat = useChatStore.getState();
    chat.setProject(PROJECT_ID);
    chat.setDraft(PROJECT_ID, "other", "Private next thread");
    let finish!: () => void;
    mocks.streamSocratesV1.mockImplementationOnce((_project, question, _session, options) => {
      history = [userRow(question)];
      const message = {sessionId:SESSION_ID,userMessageId:USER_MESSAGE_ID,assistantMessageId:ASSISTANT_MESSAGE_ID,createdAt:"2026-08-19T01:00:01.000Z"};
      options.handlers.onMessageCreated(message);
      return new Promise(resolve => {finish = () => resolve({message,answer_md:"Private final answer",citations:[]});});
    });
    renderChat();
    await waitFor(() => expect(mocks.listSocratesSessions).toHaveBeenCalledTimes(1));
    let finishList!: (rows: unknown[]) => void;
    mocks.listSocratesSessions.mockImplementationOnce(() => new Promise(resolve => {finishList=resolve;}));
    await userEvent.type(screen.getByRole("textbox"), "Private first turn{Enter}");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/chat/" + SESSION_ID));
    await waitFor(() => expect(mocks.listSocratesSessions).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("textbox")).toHaveFocus();
    await userEvent.type(screen.getByRole("textbox"), "Private unsent text");
    let deny!: (error: Error) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise((_resolve,reject) => {deny=reject;}));
    await act(async () => finish());
    await screen.findByText("Private final answer");
    await act(async () => deny(new ApiError({status:403,code:"project_access_denied",message:"Access revoked"})));
    expect(await screen.findByRole("alert")).toHaveTextContent("Access revoked");
    expect(screen.getByRole("button", {name:"Retry history"})).toHaveFocus();
    expect(screen.getByRole("button", {name:"Retry history"})).toHaveAccessibleDescription("Access revoked");
    await act(async () => finishList([{id:SESSION_ID,projectId:PROJECT_ID,title:"Private stale list"}]));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body).not.toHaveTextContent("Private");
    expect(useChatStore.getState()).toMatchObject({generation:chat.generation+1,activeId:null,conversations:[]});
    expect(useChatStore.getState().drafts).toEqual({});
    expect(JSON.stringify(sessionStorage)).not.toContain("Private");
  });

  it("keeps an over-limit paste intact and disables both send paths until shortened", async () => {
    const user = userEvent.setup();
    const text = "x".repeat(7999) + "yz";
    const view = renderChat();
    const input = screen.getByRole("textbox");
    await user.click(input);
    await user.paste(text);
    expect(input).toHaveValue(text);
    expect(input).toHaveAccessibleDescription(/8,001 characters.*8,000/);
    expect(input).toHaveAttribute("aria-invalid","true");
    expect(screen.getByRole("button",{name:"Send message"})).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID,null)]).toBe(text);
    view.unmount();
    renderChat();
    expect(screen.getByRole("textbox")).toHaveValue(text);
    fireEvent.change(screen.getByRole("textbox"), {target:{value:text.slice(0,8000)}});
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button",{name:"Send message"})).toBeEnabled());
  });

  it("clears project content on a forbidden session list and supports a fresh retry", async () => {
    seedOldAnswer();
    history = [userRow("Fresh question"), assistantRow("Fresh reply")];
    mocks.listSocratesSessions.mockRejectedValueOnce(new ApiError({status:403, code:"forbidden", message:"Access changed"}));
    renderChat("/chat/" + SESSION_ID);
    expect(await screen.findByRole("alert")).toHaveTextContent("Access changed");
    expect(screen.queryByText("Fresh reply")).not.toBeInTheDocument();
    expect(useChatStore.getState().conversations).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    await screen.findByText("Fresh reply");
    expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2);
  });

  it("opens old prefill links in a new composer without selecting the remembered session or replacing its unsent text", async () => {
    useChatStore.setState({projectId:PROJECT_ID, activeId:SESSION_ID, lastActiveByProject:{[PROJECT_ID]:SESSION_ID},sourceQuestion:null});
    useChatStore.getState().setDraft(PROJECT_ID, SESSION_ID, "Existing thread");
    useChatStore.getState().setDraft(PROJECT_ID, null, "Existing new draft");
    renderChat("/chat?prefill=One%20more%20thing");
    await waitFor(() => expect(mocks.listSocratesSessions).toHaveBeenCalled());
    expect(screen.getByPlaceholderText("Ask Socrates anything about your project…")).toHaveValue("Existing new draft\n\nOne more thing");
    const chat = useChatStore.getState();
    expect(chat.activeId).toBeNull();
    expect(chat.drafts[chatDraftKey(PROJECT_ID,SESSION_ID)]).toBe("Existing thread");
    expect(chat.drafts[chatDraftKey(PROJECT_ID,null)]).toBe("Existing new draft");
    expect(mocks.getSocratesHistory).not.toHaveBeenCalled();
  });

  it("leaves the original draft intact when an editable document question is dismissed", async () => {
    useChatStore.setState({projectId: PROJECT_ID, sourceQuestion:{projectId:PROJECT_ID,text:"Check this source."}});
    useChatStore.getState().setDraft(PROJECT_ID, null, "My original draft");
    const first = renderChat();
    await screen.findByDisplayValue(/My original draft.*Check this source/);
    expect(useChatStore.getState().sourceQuestion).toBeNull();
    first.unmount();
    renderChat();
    await screen.findByDisplayValue("My original draft");
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
  });

  it("never paints cached content while checking and replaces a longer transcript with the shorter authorized response", async () => {
    seedOldAnswer();
    let finish!: (rows: SocratesHistoryMessage[]) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(finish).toBeDefined());
    expect(screen.queryByText(/withdrawn/)).not.toBeInTheDocument();
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("withdrawn");
    await act(async () => finish([assistantRow("Only this answer is still available.")]));
    await screen.findByText("Only this answer is still available.");
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("withdrawn");
  });

  it("lets the owner select the actual question even when tied timestamps reorder the transcript", async () => {
    const first = {...userRow("Earliest question?"),answerPayloadJson:null};
    const chosen = {...userRow("Budget for 東京?"), id:"21111111-1111-4111-8111-111111111111",answerPayloadJson:null};
    const withheld = {...assistantRow("Private answer"), createdAt:first.createdAt, withheld:true};
    const earlier = {...withheld, id:"31111111-1111-4111-8111-111111111111"};
    history = [earlier, first, withheld, chosen];
    renderChat(`/chat/${SESSION_ID}`);
    const prompts = await screen.findAllByRole("button", {name:"Review question in a new chat"});
    expect(prompts).toHaveLength(2);
    const selected = prompts.find(button => button.closest('[role="group"]')?.textContent?.includes(chosen.content));
    expect(selected).toHaveAccessibleDescription(chosen.content);
    history = [chosen, first, earlier, withheld];
    await userEvent.click(selected!);
    const field = await screen.findByDisplayValue(chosen.content);
    expect(field).toHaveFocus();
    expect(screen.queryByText("Private answer")).toBeNull();
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", {name:"Send message"}));
    expect(mocks.streamSocratesV1).toHaveBeenCalledWith(PROJECT_ID, chosen.content, null,
      expect.objectContaining({questionSource:{kind:"prior_question", messageId:chosen.id, sessionId:SESSION_ID,
        questionDigest:createHash("sha256").update(chosen.content).digest("hex")}}));
  });

  it("offers a fresh draft only for a rechecked original question and keeps the old answer private", async () => {
    history = [{...userRow("When can we ship?"),answerPayloadJson:null}, {...assistantRow("Stale date"),withheld:true}];
    renderChat(`/chat/${SESSION_ID}`);
    const control = await screen.findByRole("button", {name:"Review question in a new chat"});
    expect(screen.queryByText("Stale date")).toBeNull();
    await userEvent.click(control);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/chat$/));
    const field = screen.getByRole("textbox");
    expect(field).toHaveValue("When can we ship?");
    expect(field).toHaveFocus();
    expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2);
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    await userEvent.type(field, " Recheck.");
    expect(JSON.stringify(useChatStore.getState().drafts)).not.toContain("When can we ship?");
    await userEvent.click(screen.getByRole("button", {name:"Send message"}));
    expect(mocks.streamSocratesV1).toHaveBeenCalledWith(PROJECT_ID, "When can we ship? Recheck.", null,
      expect.objectContaining({questionSource:{kind:"prior_question", messageId:USER_MESSAGE_ID, sessionId:SESSION_ID,
        questionDigest:createHash("sha256").update("When can we ship?").digest("hex")}}));
    expect(screen.queryByText("Stale date")).toBeNull();
  });

  it.each(["question", "reply", "mixed role", "case alias", "unkeyed"] as const)(
    "quarantines ambiguous message identity before first paint and recovers on an authoritative retry (%s)", async kind => {
      const user = { ...userRow("Before correction"), id: "abcd1111-2222-4333-8444-555555555555", answerPayloadJson: null };
      const answer = { ...assistantRow("Original answer"), withheld: true };
      const id = kind === "case alias" ? user.id.toUpperCase() : kind === "unkeyed" ? "" :
        kind === "reply" ? answer.id : user.id;
      const copy = kind === "mixed role" || kind === "reply" ? assistantRow("Conflicting answer") : userRow("Conflicting question");
      history = [user, answer, { ...copy, id }];
      renderChat(`/chat/${SESSION_ID}`);
      const retry = await screen.findByRole("button", { name: "Retry history" });
      expect(screen.queryByText(/Before correction|Original answer|Conflicting/)).toBeNull();
      expect(screen.queryByRole("button", {name:"Review question in a new chat"})).toBeNull();
      expect(useChatStore.getState().sourceQuestion).toBeNull();
      history = [{...user, content: "Corrected question"}, answer];
      await userEvent.click(retry);
      await screen.findByText("Corrected question");
      expect(screen.getByRole("button", {name:"Review question in a new chat"})).toHaveAccessibleDescription("Corrected question");
      expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    });

  it.each(["withheld","changed","ambiguous","derived","draft"] as const)(
    "does not carry a prior question through a %s conflict", async conflict => {
      const original = {...userRow("Original text"),answerPayloadJson:null};
      const hidden = {...assistantRow("Restricted answer"),withheld:true};
      history = [original,hidden];
      renderChat(`/chat/${SESSION_ID}`);
      const control = await screen.findByRole("button", {name:"Review question in a new chat"});
      if (conflict === "draft") {
        act(() => useChatStore.getState().setDraft(PROJECT_ID, null, "Existing draft"));
      } else if (conflict === "ambiguous") {
        history = [original,hidden,original,hidden];
      } else {
        history = [{...original, withheld:conflict === "withheld",
          content:conflict === "changed" ? "New text" : original.content,
          answerPayloadJson:conflict === "derived" ? {} : null},hidden];
      }
      await userEvent.click(control);
      expect(screen.getByTestId("location")).toHaveTextContent(SESSION_ID);
      expect(useChatStore.getState().sourceQuestion).toBeNull();
      expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
      expect(screen.queryByText("Restricted answer")).toBeNull();
      if (conflict === "draft") expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID,null)]).toBe("Existing draft");
      else expect(screen.queryByText("Original text")).toBeNull();
    });

  it.each([
    {responseStatus:"streaming"}, {responseStatus:"unknown"}, {sessionId:""},
    {citations:[{label:"Derived question"}]}, {openTargets:[{targetType:"document", targetPayloadJson:{}}]},
  ])("skips incomplete or source-bearing questions on the initial read (%j)", async fields => {
    history = [{...userRow("Review the launch?"),answerPayloadJson:null,...fields},
      {...assistantRow("Unavailable conclusion"),withheld:true}];
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText(/message is unavailable because/i);
    expect(screen.queryByRole("button", {name:"Review question in a new chat"})).toBeNull();
    expect(screen.queryByText(/opens an unsent draft/i)).toBeNull();
    expect(screen.queryByText("Unavailable conclusion")).toBeNull();
  });

  it.each(["in progress", "attached source", "mixed session", "replaced reply"] as const)(
    "rejects an ambiguous history recheck before creating a fresh draft (%s)", async conflict => {
      const question = {...userRow("Can we ship?"),answerPayloadJson:null};
      const hidden = {...assistantRow("Hidden date"),withheld:true, responseStatus:"failed"};
      history = [question, hidden];
      renderChat(`/chat/${SESSION_ID}`);
      const review = await screen.findByRole("button", {name:"Review question in a new chat"});
      history = [
        {...question, ...(conflict === "in progress" ? {responseStatus:"streaming"} :
          conflict === "attached source" ? {citations:[{label:"Obsolete"}]} : {})},
        conflict === "replaced reply" ? {...hidden,id:"55555555-5555-4555-8555-555555555555"} : hidden,
      ];
      if (conflict === "mixed session") history.push({...hidden,sessionId:"another",id:"different"});
      await userEvent.click(review);
      await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId("location")).toHaveTextContent(SESSION_ID);
      expect(useChatStore.getState().sourceQuestion).toBeNull();
      expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
      expect(screen.queryByText("Can we ship?")).toBeNull();
    });

  it("explains how to review an older independent question without sending it", async () => {
    const question = {...userRow("Check the launch date"),responseStatus:null,answerPayloadJson:null};
    history = [question,{...assistantRow("Old date"),withheld:true,responseStatus:"failed"}];
    renderChat(`/chat/${SESSION_ID}`);
    const review = await screen.findByRole("button", {name:"Review question in a new chat"});
    expect(screen.getByText(/opens an unsent draft/i)).toBeVisible();
    expect(screen.queryByText("Old date")).toBeNull();
    review.focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByDisplayValue(question.content)).toHaveFocus();
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
  });

  it("never offers a question taken from a source, a restricted message or an assistant", async () => {
    history = [{...userRow("Earlier suggestion"),answerPayloadJson:{}}, {...assistantRow("Stale date"),withheld:true}];
    renderChat(`/chat/${SESSION_ID}`);
    await screen.findByText("Earlier suggestion");
    expect(screen.queryByRole("button", {name:"Review question in a new chat"})).toBeNull();
  });

  it("removes restricted previews, citations, suggestions and attachments even if a withheld row contains stale fields", async () => {
    seedOldAnswer();
    const withheld = { ...assistantRow("withdrawn raw content"), withheld: true, answerPayloadJson: {
      artifact: { id: "private", type: "summary" as const, title: "withdrawn attachment" },
      citations: [{ label: "withdrawn reference", excerpt: "withdrawn excerpt" }], suggested_prompts: ["withdrawn prompt"],
    } };
    mocks.getSocratesHistory.mockResolvedValueOnce([withheld]);
    // Simulate an older list response arriving after detail was filtered.
    history = [userRow("withdrawn title"), assistantRow("withdrawn preview")];
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(screen.getByText(/message is unavailable because its sources or permissions changed/i)).toBeVisible());
    expect(screen.queryByText(/withdrawn/)).not.toBeInTheDocument();
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("withdrawn");
  });

  it("drops cached sessions when history cannot be authorized and retry restores only permitted rows", async () => {
    seedOldAnswer();
    mocks.getSocratesHistory.mockRejectedValueOnce(new Error("Connection lost"));
    renderChat(`/chat/${SESSION_ID}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection lost");
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("withdrawn");
    history = [userRow("Available question"), assistantRow("Available answer")];
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    await screen.findByText("Available answer");
  });

  it("replaces an already streamed answer with the withdrawn placeholder and purges its preview", async () => {
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    let finish!: (rows: SocratesHistoryMessage[]) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Question{Enter}");
    await screen.findByText("Default delayed answer.");
    await act(async () => finish([{ ...assistantRow("withdrawn raw answer"), withheld: true }]));
    await waitFor(() => expect(screen.getByText(/message is unavailable because its sources or permissions changed/i)).toBeVisible());
    expect(screen.queryByText("Default delayed answer.")).not.toBeInTheDocument();
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("Default delayed answer.");
  });

  it("does not preserve a fresh streamed answer if the committed transcript is empty", async () => {
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    let finish!: (rows: SocratesHistoryMessage[]) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Question{Enter}");
    await screen.findByText("Default delayed answer.");
    await act(async () => finish([]));
    expect(screen.queryByText("Default delayed answer.")).not.toBeInTheDocument();
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("Default delayed answer.");
  });

  it("aborts an active attachment and removes the composer after a denied completion check", async () => {
    let deny!: (cause: Error) => void;
    let signal!: AbortSignal;
    mocks.uploadDoc.mockImplementation((_project, _file, opts) => new Promise((_resolve, reject) => {
      signal = opts.signal;
      opts.onProgress({percent: 42, phase: "uploading"});
      signal.addEventListener("abort", () => reject(new Error("Aborted upload")));
    }));
    const view = renderChat("/chat/" + SESSION_ID);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise((_resolve, reject) => {deny = reject;}));
    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Question{Enter}");
    await screen.findByText("Default delayed answer.");
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["synthetic"], "private.pdf", {type:"application/pdf"})] },
    });
    await screen.findByText("42% uploaded");
    await act(async () => deny(new ApiError({status:403, code:"forbidden", message:"No access"})));
    expect(await screen.findByRole("alert")).toHaveTextContent("No access");
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText(/42% uploaded|Aborted upload|Default delayed answer/)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(view.container.querySelector('input[type="file"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", {name:"Retry history"}));
    expect(await screen.findByRole("textbox")).toBeEnabled();
    expect(screen.queryByText(/42% uploaded|Aborted upload/)).not.toBeInTheDocument();
  });

  it("does not let a slow route read restore an answer withdrawn at stream completion", async () => {
    let complete!: () => void;
    let finishEarlierRead!: (rows: SocratesHistoryMessage[]) => void;
    const message = {
      sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID,
      createdAt: "2026-08-19T01:00:01.000Z",
    };
    mocks.streamSocratesV1.mockImplementation((_project, _question, _session, opts) => new Promise(resolve => {
      opts.handlers.onMessageCreated(message);
      complete = () => resolve({sessionId: SESSION_ID, message, answer_md: "Restricted completion"});
    }));
    const first = renderChat("/chat/" + SESSION_ID);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Question{Enter}");
    await waitFor(() => expect(complete).toBeDefined());
    first.unmount();
    mocks.getSocratesHistory
      .mockImplementationOnce(() => new Promise(resolve => { finishEarlierRead = resolve; }))
      .mockResolvedValueOnce([{ ...assistantRow("Restricted completion"), withheld: true }]);
    renderChat("/chat/" + SESSION_ID);
    await waitFor(() => expect(finishEarlierRead).toBeDefined());
    await act(async () => complete());
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(3));
    await act(async () => finishEarlierRead([assistantRow("Restricted stale snapshot")]));
    expect(screen.queryByText(/Restricted/)).not.toBeInTheDocument();
    await screen.findByText(/message is unavailable because its sources or permissions changed/i);
    expect(JSON.stringify(useChatStore.getState().conversations)).not.toContain("Restricted");
  });

  it("blocks a resumed stream during a pending check and discards every later delta after withdrawal", async () => {
    let stream: any;
    let finish!: (rows: SocratesHistoryMessage[]) => void;
    mocks.streamSocratesV1.mockImplementation((_project, _question, _session, opts) => new Promise((_resolve, reject) => {
      stream = opts;
      opts.handlers.onMessageCreated({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID });
      opts.handlers.onDelta("Retained partial", "Retained partial");
      opts.signal.addEventListener("abort", () => reject(new DOMException("Unverified", "AbortError")));
    }));
    const first = renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Question{Enter}");
    await screen.findByText("Retained partial");
    first.unmount();
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(finish).toBeDefined());
    expect(screen.queryByText("Retained partial")).not.toBeInTheDocument();
    await act(async () => finish([{ ...assistantRow("withheld response"), withheld: true }]));
    expect(stream.signal.aborted).toBe(true);
    await act(async () => stream.handlers.onDelta("Late leak", "Late leak"));
    await screen.findByText(/message is unavailable because its sources or permissions changed/i);
    expect(screen.getByRole("status", {name:"Socrates update"})).toHaveTextContent("Some messages were removed. Sources or permissions changed or could not be verified.");
    expect(screen.queryByText(/Late leak|Retained partial/)).not.toBeInTheDocument();
  });

  it.each([true,false])("focuses a linked prior message only when authorized (%s)", async available => {
    history = [userRow("Some other question"),{...assistantRow("Linked answer"),withheld:!available}];
    renderChat("/chat/" + SESSION_ID + "?message=" + ASSISTANT_MESSAGE_ID);
    if (available) {
      const target = await screen.findByRole("group",{name:"Linked message"});
      expect(target).toHaveFocus();
      expect(target).toHaveTextContent("Linked answer");
    } else {
      expect(await screen.findByRole("alert")).toHaveFocus();
      expect(screen.queryByRole("group",{name:"Linked message"})).toBeNull();
      expect(screen.queryByText("Linked answer")).toBeNull();
    }
  });

  it("[FIX-12] shows authorization/history failures instead of a false empty chat", async () => {
    mocks.getSocratesHistory.mockRejectedValue(new Error("Socrates session access denied"));
    renderChat(`/chat/${SESSION_ID}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("Socrates session access denied");
    expect(screen.queryByText("ASK YOUR PROJECT")).not.toBeInTheDocument();
  });

  it("[FIX-12] submits a persisted suggested prompt into the existing server session", async () => {
    history = [userRow("Hello"), {
      ...assistantRow("Hey. I’m here."),
      answerPayloadJson: { suggested_prompts: ["Summarize the project memory."], citations: [] },
    }];
    mocks.streamSocratesV1.mockImplementation(async (_projectId, question, _sessionId, opts) => {
      const nextUserId = "66666666-6666-4666-8666-666666666666";
      const nextAssistantId = "77777777-7777-4777-8777-777777777777";
      opts?.handlers?.onMessageCreated?.({
        sessionId: SESSION_ID,
        userMessageId: nextUserId,
        assistantMessageId: nextAssistantId,
        createdAt: "2026-08-19T01:00:02.000Z"
      });
      history = [
        ...history,
        { ...userRow(question), id: nextUserId },
        { ...assistantRow("Here is the summary."), id: nextAssistantId }
      ];
      return {
        answer_md: "Here is the summary.", citations: [], open_targets: [], suggested_prompts: [], confidence: "high",
        limitations: [], artifact: null, sourceStates: {}, modelMetadata: {}, sessionId: SESSION_ID,
        message: { sessionId: SESSION_ID, userMessageId: nextUserId, assistantMessageId: nextAssistantId, createdAt: "2026-08-19T01:00:02.000Z" },
      };
    });
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);
    await user.click(await screen.findByRole("button", { name: "Summarize the project memory." }));

    await waitFor(() => expect(mocks.streamSocratesV1).toHaveBeenCalledWith(
      PROJECT_ID,
      "Summarize the project memory.",
      SESSION_ID,
      expect.objectContaining({questionSource:{kind:"suggestion",messageId:ASSISTANT_MESSAGE_ID}}),
    ));
  });

  it("deduplicates rapid duplicate submits while the first server request is pending", async () => {
    let resolveAnswer!: (answer: Awaited<ReturnType<typeof import("../lib/api")["streamSocratesV1"]>>) => void;
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise((resolve) => {
      opts?.handlers?.onMessageCreated?.({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-19T01:00:01.000Z" });
      resolveAnswer = resolve;
    }));
    const user = userEvent.setup();
    renderChat();
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Protect this message");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitFor(() => expect(mocks.streamSocratesV1).toHaveBeenCalledTimes(1));
    history = [userRow("Protect this message"), assistantRow("One answer.")];
    await act(async () => resolveAnswer({
      answer_md: "One answer.", citations: [], open_targets: [], suggested_prompts: [], confidence: "high", limitations: [], artifact: null, sourceStates: {}, modelMetadata: {}, sessionId: SESSION_ID,
      message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-19T01:00:01.000Z" },
    }));
    await waitFor(() => expect(screen.getByText("One answer.")).toBeVisible());
  });

  it("keeps unsent input when the server cannot accept the first streamed message", async () => {
    mocks.streamSocratesV1.mockRejectedValue(new Error("Session service unavailable"));
    const user = userEvent.setup();
    renderChat();
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Do not lose this{Enter}");
    await waitFor(() => expect(mocks.streamSocratesV1).toHaveBeenCalledTimes(1));
    expect(input).toHaveValue("Do not lose this");
    expect(screen.getByTestId("location")).toHaveTextContent("/chat");
  });

  it.each([false, true])("withdraws an existing thread on stream denial, including after acceptance (%s)", async accepted => {
    history = [userRow("Private question"), assistantRow("Private answer")];
    mocks.streamSocratesV1.mockImplementationOnce(async (_project, _question, _session, options) => {
      if (accepted) options.handlers.onMessageCreated({
        sessionId: SESSION_ID,
        userMessageId: "55555555-5555-4555-8555-555555555555",
        assistantMessageId: "66666666-6666-4666-8666-666666666666",
      });
      throw new ApiError({status:403,code:"forbidden",message:"Chat access changed."});
    });
    renderChat("/chat/" + SESSION_ID);
    await screen.findByText("Private answer");
    const count = mocks.getSocratesHistory.mock.calls.length;
    await userEvent.type(screen.getByRole("textbox"), "Private follow-up{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/access/i);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body).not.toHaveTextContent(/Private/);
    expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(count);
    expect(useChatStore.getState().conversations).toEqual([]);
    expect(useChatStore.getState().drafts).toEqual({});
    history = [assistantRow("New permission check")];
    await userEvent.click(screen.getByRole("button", {name:"Retry history"}));
    await screen.findByText("New permission check");
  });

  it.each([false, true])("keeps a source handoff out of draft storage after rejection and edits (%s)", async edited => {
    const questionSource = {kind:"document" as const, documentId:"doc-a", versionId:"v1", parseRevision:2,
      title:"Private report", anchorId:"first",quote:"Private passage"};
    useChatStore.setState({projectId:PROJECT_ID, sourceQuestion:{projectId:PROJECT_ID, text:"Private passage",questionSource}});
    useChatStore.getState().setDraft(PROJECT_ID, null, "My own draft");
    mocks.streamSocratesV1.mockRejectedValueOnce(new ApiError({status:503,code:"unavailable",message:"Retry later."}));
    const view = renderChat();
    const input = screen.getByRole("textbox");
    if (edited) await userEvent.type(input," edited");
    const text = "My own draft\n\nPrivate passage" + (edited ? " edited" : "");
    await userEvent.click(screen.getByRole("button",{name:"Send message"}));
    await waitFor(() => expect(input).toHaveValue(text));
    window.dispatchEvent(new Event("blur"));
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID,null)]).toBe("My own draft");
    expect(JSON.stringify(sessionStorage)).not.toMatch(/Private passage|Private report|doc-a/);
    expect(mocks.streamSocratesV1).toHaveBeenCalledWith(PROJECT_ID,text,null,expect.objectContaining({questionSource}));
    view.unmount();
    renderChat();
    expect(screen.getByRole("textbox")).toHaveValue("My own draft");
  });

  it("preserves the authored question when a source changes before acceptance", async () => {
    mocks.streamSocratesV1.mockRejectedValueOnce(new ApiError({status:409,code:"source_access_changed",message:"Expired source"}));
    renderChat();
    await userEvent.type(screen.getByRole("textbox"), "My original question{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("A source changed");
    await userEvent.click(screen.getByRole("button",{name:"Retry history"}));
    expect(await screen.findByRole("textbox")).toHaveValue("My original question");
    expect(mocks.streamSocratesV1).toHaveBeenCalledTimes(1);
  });

  it("discards a withdrawn source binding without saving its question or allowing another send", async () => {
    useChatStore.setState({projectId:PROJECT_ID,sourceQuestion:{projectId:PROJECT_ID,text:"Restricted quote"}});
    useChatStore.getState().setDraft(PROJECT_ID, null, "My original draft");
    useChatStore.getState().setDraft(PROJECT_ID, SESSION_ID, "Other conversation");
    mocks.streamSocratesV1.mockRejectedValueOnce(new ApiError({status:409,code:"source_access_changed",message:"Restricted quote"}));
    renderChat();
    await userEvent.click(await screen.findByRole("button",{name:"Send message"}));
    await screen.findByRole("alert");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body).not.toHaveTextContent("Restricted quote");
    window.dispatchEvent(new Event("blur"));
    expect(JSON.stringify(sessionStorage)).not.toContain("Restricted quote");
    expect(screen.getByRole("alert")).toHaveTextContent("A source changed");
    expect(useChatStore.getState().drafts).toEqual({
      [chatDraftKey(PROJECT_ID,null)]:"My original draft",
      [chatDraftKey(PROJECT_ID,SESSION_ID)]:"Other conversation",
    });
    await userEvent.click(screen.getByRole("button",{name:"Retry history"}));
    expect(await screen.findByRole("textbox")).toHaveValue("My original draft");
  });

  it("allows explicitly discarding the whole temporary suggestion before saving a personal draft", async () => {
    useChatStore.setState({projectId:PROJECT_ID,sourceQuestion:{projectId:PROJECT_ID,text:"Suggested text"}});
    renderChat();
    const input = screen.getByRole("textbox");
    await userEvent.type(input," added text");
    await userEvent.click(screen.getByRole("button", {name:"Discard question"}));
    expect(input).toHaveValue("");
    await userEvent.type(input,"Personal notes");
    expect(useChatStore.getState().drafts).toEqual({[chatDraftKey(PROJECT_ID,null)]:"Personal notes"});
  });

  it.each(["Newer draft", ""])("does not restore a late rejected message over a later edit (%s)", async replacement => {
    let fail!: (error: Error) => void;
    mocks.streamSocratesV1.mockImplementationOnce(() => new Promise((_resolve,reject) => {fail = reject;}));
    renderChat();
    const input = screen.getByRole("textbox");
    await userEvent.type(input,"Earlier draft{Enter}");
    await userEvent.type(input,replacement || "Discard");
    if (!replacement) await userEvent.clear(input);
    await act(async () => fail(new Error("Message not accepted")));
    expect(input).toHaveValue(replacement);
    expect(useChatStore.getState().drafts[chatDraftKey(PROJECT_ID,null)]).toBe(replacement);
  });

  it("[FIX-13] paints provider deltas before the stream completes", async () => {
    let finish!: () => void;
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise((resolve) => {
      opts?.handlers?.onMessageCreated?.({ userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" });
      opts?.handlers?.onDelta?.("First ", "First ");
      opts?.handlers?.onDelta?.("tokens", "First tokens");
      finish = () => resolve({
        answer_md: "First tokens", citations: [], suggested_prompts: [], confidence: "high", sessionId: SESSION_ID,
        message: { userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" },
      });
    }));
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalled());
    await user.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Show the stream{Enter}");

    expect(await screen.findByText("First tokens")).toBeInTheDocument();
    expect(screen.getByText("Writing answer…")).toBeInTheDocument();
    const announcement = screen.getByRole("status", {name:"Socrates update"});
    expect(announcement).toBeEmptyDOMElement();
    expect(screen.getByText("First tokens").closest('[aria-live="polite"]')).toBeNull();
    history = [userRow("Show the stream"), assistantRow("First tokens")];
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByText("Writing answer…")).not.toBeInTheDocument());
    expect(screen.getAllByText("First tokens")).toHaveLength(1);
    expect(announcement).toHaveTextContent("Socrates finished answering.");
  });

  it("paints the completed stream before background history reconciliation finishes", async () => {
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(1));
    let resolveReconciliation!: (messages: SocratesHistoryMessage[]) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveReconciliation = resolve; }));
    mocks.streamSocratesV1.mockImplementation(async (_projectId, _question, _sessionId, opts) => {
      opts?.handlers?.onMessageCreated?.({ sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" });
      opts?.handlers?.onDelta?.("Fast final answer.", "Fast final answer.");
      return {
        answer_md: "Fast final answer.", citations: [], open_targets: [], suggested_prompts: [], confidence: "high",
        limitations: [], artifact: null, sourceStates: {}, modelMetadata: { provider: "openai", degraded: false }, sessionId: SESSION_ID,
        message: { sessionId: SESSION_ID, userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" },
      };
    });

    await userEvent.type(screen.getByPlaceholderText("Ask Socrates anything about your project…"), "Answer without a second wait{Enter}");

    expect((await screen.findAllByText("Fast final answer.")).length).toBeGreaterThan(0);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Writing answer…")).not.toBeInTheDocument();

    await act(async () => resolveReconciliation([
      userRow("Answer without a second wait"),
      assistantRow("Fast final answer."),
    ]));
  });

  it("[FIX-13] cancels the accepted assistant response and keeps one stopped state", async () => {
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise((_resolve, reject) => {
      opts?.handlers?.onMessageCreated?.({ userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" });
      opts?.handlers?.onDelta?.("Partial", "Partial");
      opts?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
    }));
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalled());
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Stop this{Enter}");
    await screen.findByText("Partial");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mocks.cancelSocratesV1).toHaveBeenCalledWith(PROJECT_ID, SESSION_ID, ASSISTANT_MESSAGE_ID));
    await waitFor(() => expect(screen.getAllByText("Response stopped.")).toHaveLength(1));
    expect(screen.queryByText("Writing answer…")).not.toBeInTheDocument();
  });

  it.each([false, true])("[FIX-13] waits for server acceptance before cancelling an immediately stopped response (new chat %s)", async firstTurn => {
    let accept!: () => void;
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise((_resolve, reject) => {
      accept = () => {
        opts?.handlers?.onMessageCreated?.({ ...(firstTurn ? {sessionId: SESSION_ID} : {}), userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" });
      };
      opts?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
    }));
    const user = userEvent.setup();
    renderChat(firstTurn ? "/chat" : `/chat/${SESSION_ID}`);
    if (!firstTurn) await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalled());
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Stop before acceptance{Enter}");
    await waitFor(() => expect(mocks.streamSocratesV1).toHaveBeenCalledTimes(1));
    if (firstTurn) await user.click(screen.getByRole("button", {name: "Stop generating response"}));
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mocks.cancelSocratesV1).not.toHaveBeenCalled();
    await act(async () => accept());
    await waitFor(() => expect(mocks.cancelSocratesV1).toHaveBeenCalledWith(PROJECT_ID, SESSION_ID, ASSISTANT_MESSAGE_ID));
    await waitFor(() => expect(screen.getAllByText("Response stopped.")).toHaveLength(1));
    expect(mocks.cancelSocratesV1).toHaveBeenCalledTimes(1);
  });

  it("disables Send while the history check is pending and restores it when the thread is authorized", async () => {
    let allow!: (value: SocratesHistoryMessage[]) => void;
    mocks.getSocratesHistory.mockImplementationOnce(() => new Promise(resolve => { allow = resolve; }));
    renderChat(`/chat/${SESSION_ID}`);
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await userEvent.type(input, "Keep this draft{Enter}");
    expect(screen.getByRole("button", {name: "Send message"})).toBeDisabled();
    expect(mocks.streamSocratesV1).not.toHaveBeenCalled();
    await act(async () => allow([]));
    expect(screen.getByRole("button", {name: "Send message"})).toBeEnabled();
    expect(input).toHaveValue("Keep this draft");
  });

  it("[FIX-13] reports a cancellation failure instead of claiming the response stopped", async () => {
    mocks.cancelSocratesV1.mockRejectedValueOnce(new Error("cancel unavailable"));
    mocks.streamSocratesV1.mockImplementation((_projectId, _question, _sessionId, opts) => new Promise((_resolve, reject) => {
      opts?.handlers?.onMessageCreated?.({ userMessageId: USER_MESSAGE_ID, assistantMessageId: ASSISTANT_MESSAGE_ID, createdAt: "2026-08-20T01:00:00.000Z" });
      opts?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
    }));
    const user = userEvent.setup();
    renderChat(`/chat/${SESSION_ID}`);
    await waitFor(() => expect(mocks.getSocratesHistory).toHaveBeenCalled());
    const input = screen.getByPlaceholderText("Ask Socrates anything about your project…");
    await user.type(input, "Fail cancellation honestly{Enter}");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText("Cancellation wasn’t confirmed. Reload to check the response.")).toBeInTheDocument();
    expect(screen.queryByText("Response stopped.")).not.toBeInTheDocument();
  });
});
