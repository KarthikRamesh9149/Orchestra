import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api/client";
import { ChatPage } from "../../pages/ChatPage";
import { useChatStore } from "../../store/chatStore";

const runId = "22222222-2222-4222-8222-222222222222";
const run = {
  id: runId, projectId: "alpha", status: "running", createdAt: "2026-09-01T10:00:00Z",
  progress: { percent: 40, stage: "synthesizing_report" }, results: null,
};
const api = vi.hoisted(() => ({
  getDeepResearchRun: vi.fn(), getDeepResearchUsage: vi.fn(), startDeepResearch: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  user: { id: "owner", orgId: "org" }, activeProject: { id: "alpha", projectRole: "manager" },
}));

vi.mock("../../context/AuthContext", () => ({ useAuth: () => auth }));
vi.mock("../../lib/api/research", async (load) => ({
  ...await load<typeof import("../../lib/api/research")>(), ...api,
}));
vi.mock("../../lib/api/socrates", async (load) => ({
  ...await load<typeof import("../../lib/api/socrates")>(),
  listSocratesSessions: async () => [],
  getSocratesHistory: async () => [],
  prewarmSocratesV1: async () => undefined,
}));

function ChatRoutes() {
  const { pathname, search } = useLocation();
  return <>
    <output data-testid="path">{pathname}</output>
    <output data-testid="search">{search}</output>
    <Link to="/chat/thread-b?keep=1">Switch chat</Link>
    <Routes><Route path="/chat/*" element={<ChatPage />} /></Routes>
  </>;
}
const chat = (path = "/chat/thread-a?keep=1") => <MemoryRouter initialEntries={[path]}><ChatRoutes /></MemoryRouter>;
const researchButton = () => screen.getByRole("button", { name: /^Deep Research$/i });

describe("Deep Research route recovery", () => {
  beforeEach(() => {
    auth.user.id = "owner";
    auth.activeProject = { id: "alpha", projectRole: "manager" };
    useChatStore.getState().resetContinuity();
    api.getDeepResearchUsage.mockResolvedValue({ used: 1, limit: 5, resetLabel: "Sunday" });
    api.startDeepResearch.mockResolvedValue(run);
    api.getDeepResearchRun.mockResolvedValue(run);
  });

  it("retains the run URL on dismissal and reopens its ID across threads without repeating the POST", async () => {
    const user = userEvent.setup();
    render(chat());
    await user.click(researchButton());
    await user.type(screen.getByRole("textbox", { name: /Research focus/i }), "Review the pilot");
    await user.click(screen.getByRole("button", {name:"Run Research"}));
    await screen.findByRole("progressbar");
    await user.keyboard("{Escape}");
    const view = screen.getByRole("button", {name:"View"});
    expect(view).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("search").textContent).toBe("?keep=1&researchRun=" + runId);
    expect(api.getDeepResearchRun.mock.calls[0][2].aborted).toBe(false);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", {name:"Minimize Deep Research"})).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("link", {name:"Switch chat"}));
    expect(api.getDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
    expect(screen.getByTestId("search").textContent).toBe("?keep=1");
    await user.click(researchButton());
    api.getDeepResearchRun.mockResolvedValueOnce({ ...run, status: "failed", error: "Research stopped." });
    await user.click(screen.getByRole("button", {name:"Reopen last run"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Research stopped.");
    expect(screen.getByTestId("search").textContent).toBe("?keep=1&researchRun=" + runId);
    expect(api.getDeepResearchRun).toHaveBeenLastCalledWith("alpha",runId,expect.any(AbortSignal));
    await user.click(screen.getByRole("button", {name:"Set up a new run"}));
    expect(screen.getByTestId("search").textContent).toBe("?keep=1");
    expect(screen.getByRole("textbox", {name:/Research focus/i})).toHaveValue("");
    expect(api.startDeepResearch).toHaveBeenCalledTimes(1);
  });

  it("keeps a run link through automatic chat restoration while its first status request is pending", async () => {
    useChatStore.getState().setProject("alpha", "manager");
    useChatStore.getState().setActiveId("prior-thread");
    let finish!: (value: unknown) => void;
    api.getDeepResearchRun.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(chat("/chat?researchRun=" + runId));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/chat/prior-thread"));
    expect(screen.getByTestId("search").textContent).toBe("?researchRun=" + runId);
    await screen.findByRole("progressbar");
    expect(api.getDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
    expect(api.getDeepResearchRun).toHaveBeenLastCalledWith("alpha",runId,expect.any(AbortSignal));
    await act(async () => finish({ ...run, status:"failed", error:"Stale reply" }));
    expect(screen.queryByText("Stale reply")).toBeNull();
    expect(api.startDeepResearch).not.toHaveBeenCalled();
  });

  it.each(["actor", "workspace", "role", "session"] as const)("clears the last-run shortcut on a change of %s", async change => {
    api.getDeepResearchRun.mockResolvedValueOnce({ ...run, status: "failed", error: "Private worker detail" });
    const user = userEvent.setup();
    const initial = "/chat/thread-a?keep=1&researchRun=" + runId;
    const view = render(chat(initial));
    await screen.findByText("Private worker detail");
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("search").textContent).toBe("?keep=1");
    await user.click(researchButton());
    expect(screen.getByRole("button", {name:"Reopen last run"})).toBeInTheDocument();
    if (change === "actor") auth.user.id = "other";
    if (change === "workspace") auth.activeProject.id = "beta";
    if (change === "role") auth.activeProject.projectRole = "dev";
    if (change === "session") act(() => useChatStore.getState().resetContinuity());
    view.rerender(chat(initial));
    await user.click(researchButton());
    expect(screen.getByRole("dialog", {name:"Configure your Deep Research"})).toBeInTheDocument();
    expect(screen.queryByText(/Reopen last run|Private worker detail/)).toBeNull();
    expect(api.getDeepResearchRun).toHaveBeenCalledTimes(1);
    expect(api.startDeepResearch).not.toHaveBeenCalled();
  });

  it("returns keyboard focus to the composer trigger after viewing a minimized run", async () => {
    const user = userEvent.setup();
    let settle!: (value: unknown) => void;
    api.getDeepResearchRun.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    render(chat());
    await user.click(researchButton());
    await user.type(screen.getByRole("textbox", {name:/Research focus/i}), "Review the pilot");
    await user.click(screen.getByRole("button", {name:"Run Research"}));
    await screen.findByRole("progressbar");
    await user.keyboard("{Escape}");
    await act(async () => settle({ ...run, status:"failed", error:"The worker stopped." }));
    expect(screen.getByRole("button", {name:"View"})).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", {name:"Deep Research failed"})).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    expect(researchButton()).toHaveFocus();
    expect(api.startDeepResearch).toHaveBeenCalledTimes(1);
  });

  it("ignores a withdrawn run's late response and removes the shortcut on a denied recheck", async () => {
    const user = userEvent.setup();
    let settle!: (value: unknown) => void;
    api.getDeepResearchRun.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const initial = "/chat/thread-a?researchRun=" + runId;
    const view = render(chat(initial));
    await waitFor(() => expect(api.getDeepResearchRun).toHaveBeenCalledTimes(1));
    const signal = api.getDeepResearchRun.mock.calls[0][2];
    auth.activeProject.id = "beta";
    api.getDeepResearchRun.mockRejectedValueOnce(new ApiError({status:403,code:"forbidden",message:"Sensitive denial"}));
    view.rerender(chat(initial));
    expect(signal.aborted).toBe(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(/no longer verify access/);
    await act(async () => settle({ ...run, status: "failed", error: "Private worker detail" }));
    expect(screen.queryByText(/Sensitive denial|Private worker detail/)).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(researchButton());
    expect(screen.queryByText("Reopen last run")).toBeNull();
    expect(api.startDeepResearch).not.toHaveBeenCalled();
  });

  it.each(["not-a-run", runId + "&researchRun=" + runId])("ignores malformed or ambiguous run links (%s)", async param => {
    render(chat("/chat/thread-a?researchRun=" + param));
    await waitFor(() => expect(researchButton()).toBeEnabled());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.getDeepResearchRun).not.toHaveBeenCalled();
    expect(api.startDeepResearch).not.toHaveBeenCalled();
  });
});
