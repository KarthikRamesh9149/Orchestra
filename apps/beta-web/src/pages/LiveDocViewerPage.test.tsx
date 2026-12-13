import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api/client";
import * as desktop from "../lib/desktop";
import { chatDraftKey, useChatStore } from "../store/chatStore";
import { useWorkspaceStore } from "../store/workspaceStore";
import { LiveDocViewerPage } from "./LiveDocViewerPage";

const mocks = vi.hoisted(() => ({ getDocViewer: vi.fn(), getDocFileBlob: vi.fn(), getDocumentStatus: vi.fn() }));
vi.mock("../lib/api/documents", () => mocks);
vi.mock("../lib/api/memory", () => ({getDocumentStatus: mocks.getDocumentStatus}));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const readyViewer = (id = "current") => ({
  document: { id: "doc", projectId: "project", title: "Source PDF" },
  version: { id, parseRevision: 2, status: "ready", mimeType: "application/pdf" },
  sections: [{ sectionId: "s-one", anchorId: "one", pageNumber: 1, text: "Extracted evidence", citationLabel: "Page one" }],
});
beforeEach(() => {
  useWorkspaceStore.setState({ activeProjectId: "project" });
  useChatStore.setState({ projectId: "project", sourceQuestion: null, drafts: {} });
  mocks.getDocumentStatus.mockReset();
  mocks.getDocViewer.mockReset().mockImplementation(async (_project, _doc, target) => readyViewer(target?.versionId));
  mocks.getDocFileBlob.mockReset();
});

it("[R11] distinguishes extracted pages from original evidence and reports download failure", async () => {
  mocks.getDocFileBlob.mockRejectedValue(new Error("Original file unavailable"));
  render(<MemoryRouter initialEntries={["/memory/docs/doc/view"]}><Routes><Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} /></Routes></MemoryRouter>);
  await screen.findByText("Extracted evidence");
  expect(screen.queryByRole("button", { name: "PDF preview" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Paged extracted text" }));
  expect(screen.getByText("Extracted evidence")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Download original" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Original file unavailable");
  expect(mocks.getDocFileBlob).toHaveBeenCalledWith("project", "doc", "current", expect.any(AbortSignal));
});

it("dispatches only one authorized read when strict mode discards an initial mount", async () => {
  render(<StrictMode><MemoryRouter initialEntries={["/memory/docs/doc/view?versionId=reviewed&anchor=one"]}>
    <Routes><Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage/>}/></Routes>
  </MemoryRouter></StrictMode>);
  expect(await screen.findByText("Viewing the cited revision.")).toBeVisible();
  expect(mocks.getDocViewer).toHaveBeenCalledTimes(1);
  expect(mocks.getDocViewer.mock.calls[0][3].aborted).toBe(false);
});

it("honours anchor query links from Socrates without scrolling to the first page", async () => {
  render(<MemoryRouter initialEntries={["/memory/docs/doc/view?versionId=reviewed&anchor=one"]}><Routes>
    <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
  </Routes></MemoryRouter>);
  await screen.findByText("Viewing the cited revision.");
  expect(mocks.getDocViewer).toHaveBeenCalledWith("project","doc",{versionId:"reviewed",anchorId:"one"},expect.any(AbortSignal));
  expect(screen.getByRole("article", {name: "Cited passage"})).toHaveFocus();
  fireEvent.click(screen.getByRole("button", {name: "Paged extracted text"}));
  expect(screen.getByRole("region", {name: "Cited passage"})).toHaveFocus();
});

it("opens the cited version and section without offering the latest file as that revision", async () => {
  render(<MemoryRouter initialEntries={["/memory/docs/doc/view?versionId=cited-revision#one"]}><Routes>
    <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
  </Routes></MemoryRouter>);
  await screen.findByText("Viewing the cited revision.");
  expect(mocks.getDocViewer).toHaveBeenCalledWith("project", "doc", { versionId: "cited-revision", anchorId: "one" }, expect.any(AbortSignal));
  expect(screen.getByRole("button", { name: "Paged extracted text" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Download original" })).not.toBeInTheDocument();
});

function showViewer(entry: string | { pathname: string; state: object }) {
  return render(<MemoryRouter initialEntries={[entry]}><Routes>
    <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
  </Routes></MemoryRouter>);
}

it("waits for a new upload to be readable and opens partial text without requesting an unfinished viewer", async () => {
  vi.useFakeTimers();
  mocks.getDocumentStatus.mockResolvedValueOnce({ status: "processing" }).mockResolvedValueOnce({ status: "partial" });
  showViewer({ pathname: "/memory/docs/doc/view", state: { checkProcessing: true } });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByRole("status")).toHaveTextContent(/processing/i);
  expect(mocks.getDocViewer).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByText("Extracted evidence")).toBeVisible();
  expect(mocks.getDocViewer).toHaveBeenCalledTimes(1);
  expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(2);
});

it("distinguishes a permanent viewer error from loading and retries the exact cited revision", async () => {
  mocks.getDocViewer.mockRejectedValueOnce(new Error("Access denied"));
  showViewer("/memory/docs/doc/view?versionId=earlier#one");
  expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
  expect(screen.queryByText(/Loading the parsed/)).toBeNull();
  expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Extracted evidence")).toBeVisible();
  expect(mocks.getDocViewer.mock.calls.map((args) => args[2])).toEqual([
    { versionId: "earlier", anchorId: "one" }, { versionId: "earlier", anchorId: "one" }
  ]);
  expect(screen.queryByRole("button", { name: "Download original" })).toBeNull();
});

it("aborts a processing check and ignores its late completion when leaving the viewer", async () => {
  let finish!: (value: { status: string }) => void;
  mocks.getDocumentStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = showViewer({ pathname: "/memory/docs/doc/view", state: { checkProcessing: true } });
  await waitFor(() => expect(mocks.getDocumentStatus).toHaveBeenCalledOnce());
  const signal = mocks.getDocumentStatus.mock.calls[0][2] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ status: "ready" }));
  expect(mocks.getDocViewer).not.toHaveBeenCalled();
});

it("stops checking a failed upload and offers a way back to source actions", async () => {
  mocks.getDocumentStatus.mockResolvedValue({ status: "failed" });
  showViewer({ pathname: "/memory/docs/doc/view", state: { checkProcessing: true } });
  expect(await screen.findByRole("alert")).toHaveTextContent(/processing failed/i);
  expect(screen.getByRole("link", { name: "Open source list" })).toHaveAttribute("href", "/memory?view=sources");
  expect(mocks.getDocumentStatus).toHaveBeenCalledOnce();
  expect(mocks.getDocViewer).not.toHaveBeenCalled();
});

it("bounds status checks when an import never completes", async () => {
  vi.useFakeTimers();
  mocks.getDocumentStatus.mockResolvedValue({ status: "processing" });
  showViewer({ pathname: "/memory/docs/doc/view", state: { checkProcessing: true } });
  await act(async () => { await vi.advanceTimersByTimeAsync(180000); });
  expect(screen.getByRole("alert")).toHaveTextContent(/taking longer/);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(60);
  expect(mocks.getDocViewer).not.toHaveBeenCalled();
});

it.each([true, false])("polls a direct desktop 409 only for an unversioned link (pinned = %s)", async pinned => {
  const spy = vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
  try {
    mocks.getDocumentStatus.mockResolvedValue({ status: "ready" });
    mocks.getDocViewer.mockRejectedValueOnce(new ApiError({
      code: "document_version_not_viewable", status: 409, message: "Cannot view this version",
    }));
    showViewer("/memory/docs/doc/view" + (pinned ? "?versionId=exact" : ""));
    if (pinned) {
      expect(await screen.findByRole("alert")).toHaveTextContent(/Cannot view/);
      expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
      expect(mocks.getDocViewer).toHaveBeenCalledOnce();
    } else {
      expect(await screen.findByText("Extracted evidence")).toBeVisible();
      expect(mocks.getDocumentStatus).toHaveBeenCalledOnce();
      expect(mocks.getDocViewer).toHaveBeenCalledTimes(2);
    }
  } finally {
    spy.mockRestore();
  }
});

it.each(["denied", "replaced", "withdrawn"] as const)("keeps a %s source out of the composer and removes the open text", async cause => {
  mocks.getDocViewer.mockResolvedValueOnce({
    document: { id:"doc", projectId:"project", title: "Private source" }, version: readyViewer("v1").version, sections: [{ anchorId: "one", text: "Prior text" }],
  });
  showViewer("/memory/docs/doc/view");
  await screen.findByText("Prior text");
  if (cause === "denied") mocks.getDocViewer.mockRejectedValueOnce(new Error("Forbidden"));
  else mocks.getDocViewer.mockResolvedValueOnce({
    document: { id:"doc", projectId:"project", title: "Private source" }, version: readyViewer(cause === "replaced" ? "v2" : "v1").version,
    sections: cause === "withdrawn" ? [] : [{ anchorId: "one", text: "Current text" }],
  });
  fireEvent.click(screen.getByRole("button", {name: "Ask Socrates"}));
  expect(await screen.findByRole("alert")).toHaveTextContent(/access has changed/);
  expect(screen.queryByText("Prior text")).not.toBeInTheDocument();
  expect(screen.queryByText("Private source")).not.toBeInTheDocument();
  expect(useChatStore.getState().sourceQuestion).toBeNull();
});

it.each(["newer", null])("keeps a historical source readable without offering to quote it when the current version is %s", async currentVersionId => {
  const old = readyViewer("older");
  mocks.getDocViewer.mockResolvedValueOnce({...old,document:{...old.document,currentVersionId},version:{...old.version,isCurrent:false}});
  showViewer("/memory/docs/doc/view?versionId=older&anchor=one");
  await screen.findByText("Extracted evidence");
  expect(screen.getByText(/Only the current document can be quoted/)).toBeVisible();
  if (currentVersionId) expect(screen.getByRole("link",{name:"Open current document"})).toHaveAttribute("href","/memory/docs/doc/view");
  else expect(screen.getByText("The current document is unavailable.")).toBeVisible();
  expect(screen.queryByRole("button",{name:/Quote passage/})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Paged extracted text"}));
  expect(screen.queryByRole("button",{name:/Quote passage/})).toBeNull();
});

it("lets a keyboard user select, cancel, recheck, retry and quote the exact passage", async () => {
  const user = userEvent.setup();
  const route = "/memory/docs/doc/view?versionId=reviewed&anchor=one";
  render(<MemoryRouter initialEntries={[route]}><Routes>
    <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
    <Route path="/chat" element={<p>Composer</p>} />
  </Routes></MemoryRouter>);
  const trigger = await screen.findByRole("button",{name:/Quote passage/});
  expect(screen.getByRole("article",{name:"Cited passage"})).toHaveFocus();
  await user.tab();
  expect(trigger).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("textbox",{name:"Text to quote"})).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  await user.keyboard("{Enter}");
  mocks.getDocViewer.mockRejectedValueOnce(new Error("Access lost"));
  await user.tab();
  expect(screen.getByRole("button",{name:"Add to chat"})).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("button",{name:"Try again"})).toHaveFocus();
  expect(screen.queryByText("Extracted evidence")).toBeNull();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("article",{name:"Cited passage"})).toHaveFocus();
  await user.tab();
  await user.keyboard("{Enter}");
  const excerpt = screen.getByRole("textbox",{name:"Text to quote"}) as HTMLTextAreaElement;
  excerpt.setSelectionRange(10,18);
  fireEvent.select(excerpt);
  await user.tab();
  await user.keyboard("{Enter}");
  await screen.findByText("Composer");
  expect(useChatStore.getState().sourceQuestion?.questionSource).toEqual({
    kind:"document",documentId:"doc",versionId:"reviewed",parseRevision:2,title:"Source PDF",anchorId:"one",quote:"evidence",
  });
});

it("preserves the user's draft and avoids copying a source question into persisted storage", async () => {
  useChatStore.getState().setDraft("project", null, "Please check this");
  render(<MemoryRouter initialEntries={["/memory/docs/doc/view"]}><Routes>
    <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
    <Route path="/chat" element={<p>Open composer</p>} />
  </Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name: "Add question to draft"}));
  await screen.findByText("Open composer");
  expect(mocks.getDocViewer).toHaveBeenCalledTimes(2);
  expect(useChatStore.getState().sourceQuestion?.text).toContain("Source PDF");
  expect(useChatStore.getState().sourceQuestion?.questionSource).toEqual({
    kind:"document",documentId:"doc",versionId:"current",parseRevision:2,title:"Source PDF",
  });
  expect(useChatStore.getState().drafts[chatDraftKey("project", null)]).toBe("Please check this");
  window.dispatchEvent(new Event("pagehide"));
  expect(sessionStorage.getItem("orchestra_chat_continuity_v1")).not.toContain("Source PDF");
  expect(sessionStorage.getItem("orchestra_chat_drafts_v1")).not.toContain("Source PDF");
});

it("never substitutes a newer document for a pinned revision", async () => {
  mocks.getDocViewer.mockResolvedValueOnce({ document: { id: "doc", title: "Replacement" },
    version: { id: "new" }, sections: [{anchorId:"one", text:"Later text"}] });
  showViewer("/memory/docs/doc/view?versionId=old");
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
  expect(screen.queryByText("Later text")).not.toBeInTheDocument();
  expect(screen.queryByText("Viewing the cited revision.")).not.toBeInTheDocument();
});

it.each(["?versionId=", "?versionId=v1&versionId=v2", "?anchor=one#two", "?anchorId=", "#%xx", "#..", "?anchor=bad%2Fpath"])(
  "rejects a malformed or ambiguous target before requesting a substitute (%s)", async suffix => {
    showViewer("/memory/docs/doc/view" + suffix);
    expect(await screen.findByRole("alert")).toHaveTextContent("invalid revision or passage");
    expect(mocks.getDocViewer).not.toHaveBeenCalled();
  }
);

it.each([
  {document: {projectId: "project"}}, {document: {id: "doc", projectId: "another"}},
  {document: {...readyViewer().document,available:false}}, {version:{...readyViewer("v1").version,withheld:true}},
  {version: {status:"ready"}}, {version:"ready"}, {withheld:true},
  {sections: [{anchorId:"other",text:"Wrong text"}]}, {sections: [...readyViewer().sections, ...readyViewer().sections]},
  {sections: [{anchorId:"one",text:"Wrong text",withheld:true}]},
  {selected: {sectionId:"s-two", anchorId:"one"}}, {selected: {sectionId:"s-one", anchorId:"one", documentVersionId:"v2"}},
])("rejects mismatched identity, ambiguity or withheld text on cited reads (%j)", async fields => {
  mocks.getDocViewer.mockResolvedValueOnce({...readyViewer("v1"), ...fields});
  showViewer("/memory/docs/doc/view?versionId=v1#one");
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
  expect(screen.queryByText(/Viewing the cited revision|Extracted evidence|Wrong text|Source PDF/)).toBeNull();
});

function viewerWindow(page: number, revision = 2) {
  const payload = readyViewer("v1");
  return {
    ...payload, version: {...payload.version, parseRevision:revision},
    sections: page === 1 ? payload.sections : [{anchorId:"two", text:"Later passage"}],
    meta: {page, pageSize:1, totalCount:2, totalPages:2, hasMore:page === 1},
  };
}

it("pages by version and parse revision without resending the cited anchor, then refocuses the exact cited passage", async () => {
  mocks.getDocViewer.mockResolvedValueOnce(viewerWindow(1)).mockResolvedValueOnce(viewerWindow(2))
    .mockResolvedValueOnce(viewerWindow(1)).mockResolvedValueOnce(viewerWindow(2, 3));
  showViewer("/memory/docs/doc/view?versionId=v1#one");
  expect(await screen.findByText("Sections 1–1 of 2")).toBeVisible();
  expect(screen.getByRole("button", {name:"Previous sections"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name:"Next sections"}));
  expect(await screen.findByText("Later passage")).toBeVisible();
  expect(screen.queryByText("Extracted evidence")).toBeNull();
  expect(screen.getByText("Sections 2–2 of 2")).toHaveFocus();
  expect(mocks.getDocViewer.mock.calls[1][2]).toEqual({versionId:"v1",page:2,pageSize:1});
  fireEvent.click(screen.getByRole("button", {name:"Return to cited passage"}));
  expect(await screen.findByRole("article", {name:"Cited passage"})).toHaveFocus();
  expect(mocks.getDocViewer.mock.calls[2][2]).toEqual({versionId:"v1",anchorId:"one"});
  fireEvent.click(screen.getByRole("button", {name:"Next sections"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
  expect(screen.queryByText(/Extracted evidence|Later passage/)).toBeNull();
});

it("keeps the source open for invalid selections but removes it when the passage is withdrawn", async () => {
  const payload = readyViewer();
  mocks.getDocViewer.mockResolvedValueOnce({...payload, sections:[...payload.sections, {anchorId:"two",text:"Other text"}]})
    .mockResolvedValueOnce({...payload, sections:[{anchorId:"different",text:"Extracted evidence"}]});
  showViewer("/memory/docs/doc/view");
  const first = await screen.findByText("Extracted evidence");
  const select = (start: HTMLElement, end: HTMLElement) => {
    const range = document.createRange();
    range.setStart(start.firstChild!, 0);
    range.setEnd(end.firstChild!, 6);
    range.getBoundingClientRect = () => new DOMRect(0, 0, 120, 20);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(end);
  };
  select(screen.getByText("Page one"), first);
  expect(screen.getByRole("status")).toHaveTextContent("within one passage");
  select(first, screen.getByText("Other text"));
  expect(screen.getByRole("status")).toHaveTextContent("within one passage");
  expect(screen.queryByRole("button", {name:"Add to chat"})).toBeNull();
  expect(mocks.getDocViewer).toHaveBeenCalledOnce();
  expect(first).toBeVisible();
  select(first, first);
  fireEvent.click(screen.getByRole("button", {name:"Add to chat"}));
  expect(mocks.getDocViewer.mock.calls[1][2]).toEqual({anchorId:"one"});
  expect(await screen.findByRole("alert")).toHaveTextContent(/access has changed/);
  expect(screen.queryByText("Extracted evidence")).toBeNull();
  expect(useChatStore.getState().sourceQuestion).toBeNull();
});

it.each([401, 403, 404, 409, 410])("offers the same private recovery for a %i response", async status => {
  const user = userEvent.setup();
  mocks.getDocViewer.mockRejectedValueOnce(new ApiError({
    status, code: "resource_unavailable", message: "Removed document Orchid budget, restricted to Finance"
  }));
  showViewer("/memory/docs/doc/view?versionId=earlier&anchor=one");
  expect(await screen.findByRole("heading", {name: "Source unavailable"})).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("Cannot view this link. Check that you’re in the right workspace or choose a source from the list.");
  expect(screen.queryByText(/Orchid|Finance|Uploaded document|Viewing the cited revision/)).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", {name: "Try again"})).toHaveFocus();
  await user.tab();
  const link = screen.getByRole("link", {name: /source list/i});
  expect(link).toHaveFocus();
  expect(link).toHaveAttribute("href", "/memory?view=sources");
  await user.tab({shift:true});
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("article", {name: "Cited passage"})).toHaveFocus();
  expect(mocks.getDocViewer.mock.calls[1][2]).toEqual({versionId: "earlier", anchorId: "one"});
});

it("does not expose a status check denial during processing", async () => {
  mocks.getDocumentStatus.mockRejectedValueOnce(new ApiError({
    status: 404, code: "resource_not_found", message: "Removed Orchid file"
  }));
  showViewer({pathname: "/memory/docs/doc/view", state:{checkProcessing:true}});
  expect(await screen.findByRole("alert")).toHaveTextContent("Check that you’re in the right workspace");
  expect(screen.queryByText(/Orchid/)).toBeNull();
  expect(mocks.getDocViewer).not.toHaveBeenCalled();
});

it("removes open text and cancels a concurrent quote check when downloading is denied", async () => {
  let finish!: (value: ReturnType<typeof readyViewer>) => void;
  mocks.getDocViewer.mockResolvedValueOnce(readyViewer())
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  mocks.getDocFileBlob.mockRejectedValueOnce(new ApiError({
    status: 403, code: "forbidden", message: "The Orchid project is restricted"
  }));
  showViewer("/memory/docs/doc/view");
  fireEvent.click(await screen.findByRole("button", {name:"Ask Socrates"}));
  const signal = mocks.getDocViewer.mock.calls[1][3] as AbortSignal;
  fireEvent.click(screen.getByRole("button", {name:"Download original"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check that you’re in the right workspace");
  expect(signal.aborted).toBe(true);
  await act(async () => finish(readyViewer()));
  expect(screen.queryByText(/Orchid|Extracted evidence|Source PDF/)).toBeNull();
  expect(useChatStore.getState().sourceQuestion).toBeNull();
  expect(screen.getByRole("button", {name:"Try again"})).toHaveFocus();
});

it("ignores a late original-file response after a fresh question check withdraws access", async () => {
  let finish!: (blob: Blob) => void;
  mocks.getDocFileBlob.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  mocks.getDocViewer.mockResolvedValueOnce(readyViewer()).mockRejectedValueOnce(new ApiError({
    status: 403, code: "forbidden", message: "Restricted Orchid project"
  }));
  showViewer("/memory/docs/doc/view");
  fireEvent.click(await screen.findByRole("button", {name:"Download original"}));
  const signal = mocks.getDocFileBlob.mock.calls[0][3] as AbortSignal;
  fireEvent.click(screen.getByRole("button", {name:"Ask Socrates"}));
  expect(await screen.findByRole("alert")).toHaveTextContent(/access has changed/);
  expect(signal.aborted).toBe(true);
  await act(async () => finish(new Blob(["Restricted text"])));
  expect(screen.queryByText(/Orchid|Extracted evidence|Source PDF|Restricted text/)).toBeNull();
  expect(screen.getByRole("button", {name:"Try again"})).toHaveFocus();
});

it("preserves a temporary connection error and lets the user retry", async () => {
  mocks.getDocViewer.mockRejectedValueOnce(new ApiError({
    status: 503, code: "service_unavailable", message: "Connection interrupted. Please retry."
  }));
  showViewer("/memory/docs/doc/view");
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted. Please retry.");
  fireEvent.click(screen.getByRole("button", {name: "Try again"}));
  expect(await screen.findByText("Extracted evidence")).toBeVisible();
});

it.each(["denied", "legacy failure", "missing result", "malformed", "disconnected"])(
  "withdraws the reader and cancels pending quote checks on a %s native save", async reason => {
    const downloadDocument = vi.fn(async () => {
      if (reason === "disconnected") throw new Error("Orchid transport detail");
      if (reason === "legacy failure") return {ok:false,error:{code:"download_failed",message:"Orchid details"}};
      if (reason === "missing result") return undefined;
      if (reason === "malformed") return {ok:true, data:{cancelled:"no"}};
      return {ok:false,error:{code:"source_access_changed", message:"Orchid is private"}};
    });
    vi.stubGlobal("orchestra", { downloadDocument });
    let finish!: (value: ReturnType<typeof readyViewer>) => void;
    mocks.getDocViewer.mockResolvedValueOnce(readyViewer())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    showViewer("/memory/docs/doc/view");
    fireEvent.click(await screen.findByRole("button", {name:"Ask Socrates"}));
    const signal = mocks.getDocViewer.mock.calls[1][3] as AbortSignal;
    fireEvent.click(screen.getByRole("button", {name:"Download original"}));
    await waitFor(() => expect(downloadDocument).toHaveBeenCalledWith("project", "doc", "current"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Check that you’re in the right workspace");
    expect(signal.aborted).toBe(true);
    await act(async () => finish(readyViewer()));
    expect(screen.queryByText(/Orchid|Extracted evidence|Source PDF/)).toBeNull();
    expect(useChatStore.getState().sourceQuestion).toBeNull();
    expect(screen.getByRole("button", {name:"Try again"})).toHaveFocus();
    expect(mocks.getDocFileBlob).not.toHaveBeenCalled();
  });

it("keeps the source readable when a local destination fails without exposing disk details", async () => {
  vi.stubGlobal("orchestra", { downloadDocument: vi.fn(async () => ({
    ok: false, error: {code:"download_destination_failed",message:"Private disk location"}
  })) });
  showViewer("/memory/docs/doc/view");
  fireEvent.click(await screen.findByRole("button", {name:"Download original"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the destination");
  expect(screen.queryByText(/Private disk/)).toBeNull();
  expect(screen.getByText("Extracted evidence")).toBeVisible();
});
