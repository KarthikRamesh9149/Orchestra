import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeepResearchMinimizedPill, DeepResearchModal } from "./DeepResearch";
import { ApiError } from "../../lib/api/client";
import { http, HttpResponse } from "msw";
import { server } from "../../test/server";

const mocks = vi.hoisted(() => ({
  startDeepResearch: vi.fn(),
  cancelDeepResearchRun: vi.fn(),
  getDeepResearchRun: vi.fn(),
  getDeepResearchUsage: vi.fn(),
  addDeepResearchToMemory: vi.fn(),
  downloadDeepResearchReport: vi.fn(),
  setResearchActionCompletion: vi.fn(),
  getResearchSourcePreview: vi.fn(),
}));
vi.mock("../../lib/api/research", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/research")>()),
  ...mocks,
}));

const runId = "22222222-2222-4222-8222-222222222222";
const contextId = "33333333-3333-4333-8333-333333333333";
const completedRun = {
  id: runId,
  projectId: "project-1",
  status: "completed",
  researchFocus: "release readiness",
  sources: ["docs", "web"],
  outputFormat: "full_report",
  privacyMode: "internal_plus_web",
  webSearchRequested: true,
  webSearchUsed: true,
  webSearchStatus: "used",
  progress: { percent: 100, stage: "completed" },
  results: {
    executiveSummary: "Release evidence is incomplete.",
    findings: [{ category: "RISK", severity: "HIGH", title: "Missing proof", description: "A release check is missing.", sources: `chunk:${contextId}` }],
    marketContext: [],
    expansionOpportunities: [],
    recommendedActions: [{ priority: "IMMEDIATE", action: "Run the missing check.", source: `chunk:${contextId}` }],
    stats: { totalSources: 2, slackMessages: 0, commits: 0, docs: 1, webSources: 1, duration: "3s" },
    sources: [
      { provider: "Documents", label: "Release checklist", kind: "internal", href: "/memory/docs/document-1/view" },
      { provider: "Web", label: "Public release benchmark", kind: "web", href: "https://example.com/release" },
    ],
  },
  error: null,
  createdAt: "2026-08-20T00:00:00.000Z",
  completedAt: "2026-08-20T00:00:03.000Z",
};
const runningRun = { ...completedRun, status: "running", results: null, completedAt: null, webSearchUsed: false, webSearchStatus: null,
  progress: { percent: 40, stage: "retrieving_evidence" } };
const stoppedRun = { ...completedRun, status: "failed", results: null, webSearchUsed: false, webSearchStatus: null,
  progress: { percent: 40, stage: "cancelled" }, error: "Cancelled by the requester." };

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}</output>;
}

function modalView(open = true, minimized = false) {
  return (
    <MemoryRouter initialEntries={["/chat"]}>
      <DeepResearchModal projectId="project-1" open={open} minimized={minimized} onClose={vi.fn()} onMinimize={vi.fn()} onElapsedChange={vi.fn()} />
      <LocationProbe />
    </MemoryRouter>
  );
}
function renderModal() { return render(modalView()); }
async function showResults() {
  const user = userEvent.setup(), view = renderModal();
  await user.type(screen.getByRole("textbox"), "release readiness");
  await user.click(screen.getByRole("button", { name: "Run Research" }));
  await screen.findByText("Deep Research Complete");
  return { user, view };
}

function deferred<T>() {
  let resolve!: (v:T) => void, reject!: (e:Error) => void;
  const promise = new Promise<T>((ok,fail) => { resolve=ok;reject=fail; });
  return {promise,resolve,reject};
}
const actionId = "a".repeat(64);
const linked = {
  ...completedRun, results: { ...completedRun.results,
    findings: [{...completedRun.results.findings[0], sources:"E2 · W1"}],
    recommendedActions:[{...completedRun.results.recommendedActions[0], id:actionId, source:"E1"}],
    sources: [
      { provider:"Slack", label:"Pilot messages", kind:"internal", href:null, ref:"E2", target:{kind:"message",id:contextId} },
      { provider:"Slack", label:"Release thread", kind:"internal", href:null, ref:"E1", target:{kind:"message",id:runId} },
      { ...completedRun.results.sources[1], ref:"W1" }
    ]
  }
};
const viewRun = (id = runId, projectId = "project-1", open = true) =>
  <MemoryRouter><DeepResearchModal existingRunId={id} projectId={projectId} open={open} minimized={false}
    onClose={vi.fn()} onMinimize={vi.fn()} onElapsedChange={vi.fn()} /></MemoryRouter>;

describe("[FIX-22] Deep Research truthful UI", () => {
  it("shows the modal and minimized status immediately when motion is reduced", async () => {
    const original = window.matchMedia;
    const media = original("(prefers-reduced-motion: reduce)");
    Object.defineProperty(media, "matches", { value: true });
    window.matchMedia = query => query === media.media ? media : original(query);
    try {
      const { unmount } = renderModal();
      const dialog = screen.getByRole("dialog");
      expect(dialog).toBeVisible();
      expect(dialog.style.transform).not.toMatch(/translate|scale/);
      unmount();
      const pill = render(<DeepResearchMinimizedPill visible elapsedSeconds={24} onView={vi.fn()} />);
      const status = screen.getByRole("status");
      expect(status).toBeVisible();
      expect(status.parentElement?.style.transform).not.toContain("translate");
      pill.unmount();
      expect(media.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function));
    } finally {
      window.matchMedia = original;
    }
  });
  it.each([["preview",409], ["toggle",403], ["save",404], ["download",401]] as const)(
    "withdraws the report and all sibling work after a denied %s", async (operation,status) => {
      const user = userEvent.setup();
      mocks.getDeepResearchRun.mockResolvedValue(linked);
      mocks.getResearchSourcePreview.mockResolvedValueOnce({title:"Pilot", detail:null,text:"Private preview"});
      const pending=deferred<unknown>();
      const denied = new ApiError({status,code:"source_access_changed",message:"Private source withdrawn"});
      const blocked = operation === "download" ? mocks.addDeepResearchToMemory : mocks.downloadDeepResearchReport;
      const target = {preview:mocks.getResearchSourcePreview,toggle:mocks.setResearchActionCompletion,
        save:mocks.addDeepResearchToMemory,download:mocks.downloadDeepResearchReport}[operation];
      blocked.mockReturnValueOnce(pending.promise);
      target.mockRejectedValueOnce(denied);
      render(viewRun());
      await user.click(await screen.findByRole("button",{name:/Pilot messages/}));
      await waitFor(() => expect(screen.getByText("Private preview")).toBeVisible());
      await user.click(screen.getAllByRole("button",{name:operation==="download"?"Add to Memory":"Download Report"})[0]);
      const label={preview:/Release thread/,toggle:/Run the missing check/,save:/Add to Memory/,download:/Download Report/}[operation];
      await user.click(screen.getAllByRole("button",{name:label})[0]);
      expect(await screen.findByRole("alert")).toHaveTextContent(/can no longer verify access/);
      expect(screen.queryByText(/Private preview|Release evidence is incomplete|Missing proof|Private source withdrawn/)).toBeNull();
      expect(screen.queryByRole("link",{name:/Public release/})).toBeNull();
      expect(screen.queryByRole("button",{name:/Download Report|Add to Memory|Run the missing check/})).toBeNull();
      expect(blocked.mock.calls[0].slice(-1)[0]).toMatchObject({ aborted:true });
      await act(async()=>pending.resolve({destination:{route:"/stale"}}));
      expect(screen.queryByText(/Open saved report/)).toBeNull();
      expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
      await user.click(screen.getByRole("button",{name:"Check access again"}));
      expect(await screen.findByRole("button",{name:/Pilot messages/})).toBeInTheDocument();
      expect(screen.queryByText("Private preview")).toBeNull();
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(2);
    });
  it("recovers Tab and Shift+Tab after focus leaves the dialog and returns to the opener on close", async () => {
    const user=userEvent.setup();
    const outside=render(<button>Open research</button>);
    const trigger=screen.getByRole("button",{name:"Open research"});
    trigger.focus();
    const view=render(viewRun());
    await screen.findByText("Deep Research Complete");
    trigger.focus();
    await user.tab();
    expect(screen.getByLabelText("Close Deep Research")).toHaveFocus();
    trigger.focus();
    await user.tab({shift:true});
    expect(screen.getByRole("button",{name:"Close"})).toHaveFocus();
    view.rerender(viewRun(runId,"project-1",false));
    expect(trigger).toHaveFocus();
    outside.unmount();
  });
  it("links each finding and recommendation to its own source without toggling it", async () => {
    const user = userEvent.setup();
    mocks.getDeepResearchRun.mockResolvedValue(linked);
    render(viewRun());
    for (const [ref, role, source] of [["E2","button",/Pilot messages/],["W1","link",/Public release benchmark/],["E1","button",/Release thread/]] as const) {
      const jump = await screen.findByRole("button",{name:"Go to source "+ref});
      jump.focus(); await user.keyboard("{Enter}");
      expect(screen.getByRole(role,{name:source})).toHaveFocus();
    }
    expect(mocks.setResearchActionCompletion).not.toHaveBeenCalled();
  });
  it("makes each claim's inline citations reachable without opening a preview or updating an action", async () => {
    const user = userEvent.setup();
    mocks.getDeepResearchRun.mockResolvedValueOnce({...completedRun, results:{
      ...completedRun.results,
      executiveSummary: "Check Friday [E1, w1 · E1]. Check Monday [E1][E2].",
      marketContext: [{ title: "Delivery", body: "Public benchmark [ W1 ]." }],
      expansionOpportunities: ["Consider a second pilot [e2]."],
      sources: [
        { ...linked.results.sources[0], ref: "E1", refs: ["E1", "E2"] },
        linked.results.sources[2]
      ]
    }});
    render(viewRun());
    const summary = within(await screen.findByText(/Check Friday/));
    const thread = screen.getByRole("button", { name: /Pilot messages/ });
    const web = screen.getByRole("link", { name: /Public release benchmark/ });
    const market = within(screen.getByText(/Public benchmark/));
    const opportunity = within(screen.getByText(/Consider a second pilot/));
    expect(summary.getAllByRole("button", { name: "Go to source E1" })).toHaveLength(2);
    for (const [jump, destination] of [
      ...summary.getAllByRole("button", { name: "Go to source E1" }).map(jump => [jump, thread]),
      [summary.getByRole("button", { name: "Go to source E2" }), thread],
      [summary.getByRole("button", { name: "Go to source W1" }), web],
      [market.getByRole("button", { name: "Go to source W1" }), web],
      [opportunity.getByRole("button", { name: "Go to source E2" }), thread]
    ]) {
      expect(jump).toHaveAttribute("aria-controls", destination.id);
      jump.focus();
      await user.keyboard("{Enter}");
      expect(destination).toHaveFocus();
    }
    expect(mocks.getResearchSourcePreview).not.toHaveBeenCalled();
    expect(mocks.setResearchActionCompletion).not.toHaveBeenCalled();
  });

  it("never guesses missing or ambiguous inline destinations, including for source previews", async () => {
    mocks.getDeepResearchRun.mockResolvedValueOnce({...completedRun, results:{
      ...completedRun.results,
      executiveSummary: `Uncertain [E1, W9]. Ordinary E2 prose [E3x]. Old reference [chunk:${contextId}].`,
      marketContext: [{ title: "Only a label", body: "Unavailable [W9]." }],
      sources: [
        { ...linked.results.sources[0], ref: "E1" },
        { ...linked.results.sources[1], ref: "E1" }
      ]
    }});
    render(viewRun());
    await waitFor(() => expect(screen.getByText("[E1 unavailable]")).toBeVisible());
    expect(screen.getAllByText("[W9 unavailable]")).toHaveLength(2);
    expect(screen.getByText("[Source unavailable]")).toBeVisible();
    expect(screen.getByText(/Ordinary E2 prose/)).toHaveTextContent("Ordinary E2 prose [E3x].");
    expect(screen.queryByRole("button", { name: /Go to source|Pilot messages|Release thread/ })).toBeNull();
    expect(document.body.textContent).not.toContain(contextId);
    expect(mocks.getResearchSourcePreview).not.toHaveBeenCalled();
  });

  it.each(["close","run","project","unmount"])("cancels private operations on %s and ignores old settlements",async change=>{
    const user=userEvent.setup(), transfer=deferred<void>(), store=deferred<unknown>();
    mocks.getDeepResearchRun.mockImplementation(async (projectId,id)=>({...linked,id,projectId}));
    mocks.downloadDeepResearchReport.mockReturnValueOnce(transfer.promise);
    mocks.addDeepResearchToMemory.mockReturnValueOnce(store.promise);
    const view=render(viewRun());
    await user.click(await screen.findByRole("button",{name:"Download Report"}));
    await user.click(screen.getAllByRole("button",{name:"Add to Memory"})[0]);
    if (change==="unmount") view.unmount();
    else view.rerender(viewRun(change==="run"?contextId:runId,change==="project"?"project-2":"project-1",change!=="close"));
    for(const method of [mocks.downloadDeepResearchReport,mocks.addDeepResearchToMemory])
      expect(method.mock.calls[0].slice(-1)[0]).toMatchObject({aborted:true});
    await act(async()=>{transfer.reject(new Error("Stale download"));store.resolve({destination:{route:"/stale"}});});
    expect(screen.queryByText(/Stale download|Open saved report/)).toBeNull();
  });
  it("does not let a delayed preview denial withdraw a different report",async()=>{
    const user=userEvent.setup(), stale=deferred<unknown>();
    mocks.getDeepResearchRun.mockImplementation(async(projectId,id)=>({...linked,id,projectId,
      results:{...linked.results,executiveSummary:id===runId?"Earlier report":"Allowed replacement"}}));
    mocks.getResearchSourcePreview.mockReturnValueOnce(stale.promise);
    const view=render(viewRun());
    await user.click(await screen.findByRole("button",{name:/Pilot messages/}));
    view.rerender(viewRun(contextId));
    await screen.findByText("Allowed replacement");
    await act(async()=>stale.reject(new ApiError({status:403,code:"source_access_changed",message:"Stale withdrawal"})));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Allowed replacement")).toBeInTheDocument();
  });
  it("rejects a mismatched project or run response before displaying its report",async()=>{
    mocks.getDeepResearchRun.mockResolvedValue({...completedRun,projectId:"project-2",id:contextId});
    render(viewRun());
    expect(await screen.findByRole("alert")).toHaveTextContent(/can no longer verify access/);
    expect(screen.queryByText("Deep Research Complete")).toBeNull();
  });
  it("ignores start and poll settlements after close",async()=>{
    const start=deferred<unknown>(), poll=deferred<unknown>(), onRunOpened=vi.fn();
    const view=(open:boolean,id?:string)=><MemoryRouter><DeepResearchModal projectId="project-1" existingRunId={id}
      open={open} minimized={false} onClose={vi.fn()} onMinimize={vi.fn()} onElapsedChange={vi.fn()}
      onRunOpened={onRunOpened} /></MemoryRouter>;
    mocks.startDeepResearch.mockReturnValueOnce(start.promise);
    const user=userEvent.setup(), modal=render(view(true));
    await user.type(screen.getByRole("textbox"),"Deployment plan");
    await user.click(screen.getByRole("button",{name:"Run Research"}));
    modal.rerender(view(false));
    await act(async()=>start.resolve(linked));
    expect(onRunOpened).not.toHaveBeenCalled();
    mocks.getDeepResearchRun.mockReturnValueOnce(poll.promise);
    modal.rerender(view(true,runId));
    modal.rerender(view(false));
    expect(mocks.getDeepResearchRun.mock.calls[0].slice(-1)[0]).toMatchObject({aborted:true});
    await act(async()=>poll.reject(new Error("Obsolete poll")));
    modal.rerender(view(true));
    await waitFor(() => expect(screen.getByRole("textbox")).toBeVisible());
    expect(screen.queryByText("Obsolete poll")).toBeNull();
  });
  it.each(["results","failed"] as const)("retains elapsed time across route adoption and publishes minimized %s",async terminal=>{
      const elapsed=vi.fn(), phase=vi.fn(), opened=vi.fn(), pending=deferred<unknown>();
      mocks.getDeepResearchRun.mockReturnValueOnce(pending.promise);
      const node = (existingRunId?:string,minimized=false)=><MemoryRouter><DeepResearchModal projectId="project-1" open
        existingRunId={existingRunId} onRunOpened={opened} minimized={minimized} onClose={vi.fn()} onMinimize={vi.fn()}
        onElapsedChange={elapsed} onPhaseChange={phase}/></MemoryRouter>;
      const user=userEvent.setup(), view=render(node());
      await user.type(screen.getByRole("textbox"),"Deployment plan");
      await user.click(screen.getByRole("button",{name:"Run Research"}));
      expect(opened).toHaveBeenCalledWith(runId);
      expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
      const seconds = () => elapsed.mock.calls.slice(-1)[0][0] as number;
      await waitFor(()=>expect(seconds()).toBeGreaterThan(0),{timeout:3500});
      const before = seconds();
      view.rerender(node(runId,true));
      expect(seconds()).toBe(before);
      await waitFor(()=>expect(seconds()).toBeGreaterThan(before),{timeout:3500});
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(1);
      await act(async()=>pending.resolve(terminal==="results"?linked:{...linked,status:"failed",error:"Failed",results:null}));
      expect(phase).toHaveBeenLastCalledWith(terminal);
      const pill=render(<DeepResearchMinimizedPill visible phase={terminal} elapsedSeconds={3} onView={vi.fn()}/>);
      expect(screen.getByRole("status")).toHaveTextContent(terminal==="results"?"Research report ready":"Deep Research failed");
      expect(screen.queryByText(/Research running/i)).toBeNull();
      pill.unmount();
      view.rerender(node(runId));
      expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  });

  afterEach(() => vi.unstubAllGlobals());
  it("reopens a report and restores the correct recommendation after a confirmed save", async () => {
    const actionId = "a".repeat(64);
    let checked = false;
    mocks.getDeepResearchRun.mockImplementation(async (_projectId, requestedRun) => ({
      ...completedRun, id: requestedRun,
      results: { ...completedRun.results, recommendedActions: [{
        ...completedRun.results.recommendedActions[0], id: actionId, completed: requestedRun === runId && checked
      }] },
    }));
    mocks.setResearchActionCompletion.mockImplementation(async (_project, id, action, completed) => {
      expect(id).toBe(runId); expect(action).toBe(actionId); checked = completed;
      return { actionId, completed };
    });
    const show = (id: string) => render(<MemoryRouter><DeepResearchModal projectId="project-1" existingRunId={id}
      open minimized={false} onClose={vi.fn()} onMinimize={vi.fn()} onElapsedChange={vi.fn()} /></MemoryRouter>);
    const user = userEvent.setup();
    const first = show(runId);
    const action = await screen.findByRole("button", { name: /Run the missing check/ });
    expect(action).toHaveAttribute("aria-pressed", "false");
    await user.click(action);
    expect(action).toHaveAttribute("aria-pressed", "true");
    first.unmount();
    const reopened = show(runId);
    expect(await screen.findByRole("button", { name: /Run the missing check/ })).toHaveAttribute("aria-pressed", "true");
    reopened.unmount();
    show(contextId);
    expect(await screen.findByRole("button", { name: /Run the missing check/ })).toHaveAttribute("aria-pressed", "false");
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();
  });

  it("opens the selected message in the report rather than navigating to Memory", async () => {
    mocks.getDeepResearchRun.mockResolvedValue({
      ...completedRun, results: { ...completedRun.results, sources: [
        { provider: "Slack", label: "Release conversation", kind: "internal", href: null,
          target: { kind: "message", id: contextId }, ref: "E2" }
      ] }
    });
    mocks.getResearchSourcePreview.mockResolvedValue({ title: "Release conversation", detail: "Launch coordinator", text: "The final gate is Thursday." });
    const { user } = await showResults();
    await user.click(screen.getByRole("button", { name: /Release conversation/ }));
    expect(await screen.findByText("The final gate is Thursday.")).toBeVisible();
    expect(mocks.getResearchSourcePreview).toHaveBeenCalledWith("project-1", runId, "E2", expect.any(AbortSignal));
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/chat");
  });
  it("labels the combined engineering count as GitHub records in an existing report", async () => {
    mocks.getDeepResearchRun.mockResolvedValue({
      ...completedRun, results: { ...completedRun.results, stats: { ...completedRun.results.stats, commits: 2 } },
    });
    await showResults();
    expect(screen.getByText(/2 GitHub records/)).toBeVisible();
    expect(screen.getByText("Analyzed 2 sources · 0 messages · 2 GitHub records · 1 doc · 1 web source")).toBeVisible();
    expect(screen.queryByText(/2 commits/)).not.toBeInTheDocument();
  });

  it("uses singular labels for one message and one GitHub record", async () => {
    mocks.getDeepResearchRun.mockResolvedValue({
      ...completedRun, webSearchUsed: false, webSearchStatus: "no_results", results: { ...completedRun.results, stats: {
        ...completedRun.results.stats, slackMessages: 1, commits: 1, docs: 0, webSources: 0,
      } },
    });
    await showResults();
    expect(screen.getByText("Analyzed 2 sources · 1 message · 1 GitHub record · 0 docs · 0 web sources")).toBeVisible();
  });

  it("sends recorded decisions as an explicit research source", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.type(screen.getByRole("textbox"), "Which launch decision is recorded?");
    await user.click(screen.getByRole("button", { name: /Recorded decisions/ }));
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(mocks.startDeepResearch).toHaveBeenCalledWith("project-1", expect.objectContaining({
      sources: ["docs", "decisions"], webSearchEnabled: false,
    }), expect.any(AbortSignal));
    expect(await screen.findByText("Deep Research Complete")).toBeVisible();
  });
  it('lets the native backend validate configured AI instead of blocking every desktop request', async () => {
    vi.stubGlobal('orchestra', {});
    const user = userEvent.setup(); renderModal();
    await user.type(screen.getByRole('textbox'), 'synthetic desktop research');
    await user.click(screen.getByRole('button', {name: 'Run Research'}));
    expect(mocks.startDeepResearch).toHaveBeenCalledWith('project-1', expect.objectContaining({researchFocus:'synthetic desktop research',webSearchEnabled:false}), expect.any(AbortSignal));
    expect(await screen.findByText('Deep Research Complete')).toBeVisible();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDeepResearchUsage.mockResolvedValue({ used: 0, limit: 20, resetLabel: "Sep 1", webSearch: { available: true, reason: null } });
    mocks.startDeepResearch.mockResolvedValue({ ...runningRun, progress: { percent: 10, stage: "retrieving_evidence" } });
    mocks.getDeepResearchRun.mockResolvedValue(completedRun);
    mocks.downloadDeepResearchReport.mockReset().mockResolvedValue(undefined);
  });

  it("pairs each severity and usage failure with a readable text color on its tint", async () => {
    mocks.getDeepResearchUsage.mockRejectedValueOnce(new Error("Usage is unavailable."));
    mocks.getDeepResearchRun.mockResolvedValueOnce({ ...completedRun, results: { ...completedRun.results, findings: [
      completedRun.results.findings[0], { ...completedRun.results.findings[0], title: "Check timing", severity: "MEDIUM" },
    ] } });
    const user = userEvent.setup();
    renderModal();
    expect(await screen.findByRole("alert")).toHaveClass("text-[var(--amber-text)]", "bg-[var(--tint-amber)]");
    expect(screen.getByRole("button", { name: /Internal \+ public web/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Use public web search/ })).toHaveAccessibleDescription(/could not be verified/);
    await user.type(screen.getByRole("textbox"), "release timing");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    for (const [level, color] of [["HIGH", "red"], ["MEDIUM", "amber"]]) {
      const badge = await screen.findByText(level);
      expect(badge.style.color).toBe(`var(--${color}-text)`);
      expect(badge.style.background).toBe(`var(--tint-${color})`);
    }
  });

  it.each([
    [{ available: false, reason: "disabled" }, /turned off/],
    [{ available: false, reason: "provider_unavailable" }, /provider is unavailable/],
    [{ available: false, reason: "pricing_unconfigured" }, /query budget that covers all planned searches/],
    [undefined, /could not be verified/],
    [{ available: "true", reason: null }, /could not be verified/],
    [{ available: true }, /could not be verified/],
    [{ available: true, reason: "disabled" }, /turned off/],
  ] as const)("blocks unconfirmed web capability %j and keeps internal sources available", async (webSearch, reason) => {
    mocks.getDeepResearchUsage.mockResolvedValueOnce({ used: 0, limit: 5, resetLabel: "Sunday", webSearch });
    const user = userEvent.setup();
    renderModal();
    await waitFor(() => expect(screen.getByText(reason)).toBeVisible());
    for (const name of [/Internal \+ public web/, /Use public web search/]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(reason);
      await user.click(button);
      expect(button).toHaveAttribute("aria-pressed", "false");
    }
    await user.type(screen.getByRole("textbox"), "Check the pilot");
    await user.click(screen.getByRole("button", { name: /Recorded decisions/ }));
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(mocks.startDeepResearch).toHaveBeenCalledWith("project-1", expect.objectContaining({
      sources: ["docs", "decisions"], privacyMode: "internal_only", webSearchEnabled: false,
    }), expect.any(AbortSignal));
  });

  it("waits for availability and requires a separate web opt-in even after allowing public queries", async () => {
    const usage = deferred<unknown>();
    mocks.getDeepResearchUsage.mockReturnValueOnce(usage.promise);
    const user = userEvent.setup();
    renderModal();
    const allow = screen.getByRole("button", { name: /Internal \+ public web/ });
    const toggle = screen.getByRole("button", { name: /Use public web search/ });
    expect(allow).toBeDisabled();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription(/Checking public web search/);
    await user.type(screen.getByRole("textbox"), "Check the pilot");
    await user.click(screen.getByRole("button", { name: /Uploaded docs/ }));
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Select at least one internal source.");
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    await act(async () => usage.resolve({ used: 0, limit: 5, resetLabel: "Sunday", webSearch: { available: true, reason: null } }));
    await user.click(allow);
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Uploaded docs/ }));
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(mocks.startDeepResearch).toHaveBeenCalledWith("project-1", expect.objectContaining({
      sources: ["docs"], privacyMode: "internal_only", webSearchEnabled: false,
    }), expect.any(AbortSignal));
  });

  it.each(["deep_research_web_unavailable", "deep_research_web_cost_unconfigured"])(
    "keeps the draft and withdraws public consent on a %s preflight refusal without retrying", async code => {
      mocks.startDeepResearch.mockRejectedValueOnce(new ApiError({ status: 409, code, message: "Web unavailable. No research slot was used." }));
      const user = userEvent.setup();
      renderModal();
      await user.type(screen.getByRole("textbox"), "Review the pilot");
      await user.click(screen.getByRole("button", { name: /Uploaded docs/ }));
      await user.click(screen.getByRole("button", { name: /Internal \+ public web/ }));
      await user.click(screen.getByRole("button", { name: /Use public web search/ }));
      await user.click(screen.getByRole("button", { name: "Run Research" }));
      expect(mocks.startDeepResearch).toHaveBeenCalledWith("project-1", expect.objectContaining({
        sources: ["web"], privacyMode: "internal_plus_web", webSearchEnabled: true,
      }), expect.any(AbortSignal));
      expect(await screen.findByRole("alert")).toHaveTextContent("Web unavailable. No research slot was used.");
      expect(screen.getByRole("textbox")).toHaveValue("Review the pilot");
      expect(screen.getByRole("button", { name: /Internal only/ })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: /Internal \+ public web/ })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Use public web search/ })).toHaveAttribute("aria-pressed", "false");
      await user.click(screen.getByRole("button", { name: "Run Research" }));
      expect(screen.getByRole("alert")).toHaveTextContent("Select at least one internal source.");
      expect(mocks.startDeepResearch).toHaveBeenCalledOnce();
      expect(mocks.getDeepResearchRun).not.toHaveBeenCalled();
    });

  it.each([
    ["no_results", "Public web search returned no usable sources."],
    ["not_requested", "Public web search was off for this run."],
    [null, "Public web search was requested. Its outcome was not recorded."],
    [undefined, "Public web search was requested. Its outcome was not recorded."],
  ] as const)("explains a zero web source count with server outcome %s", async (webSearchStatus, notice) => {
    mocks.getDeepResearchRun.mockResolvedValueOnce({
      ...completedRun, webSearchRequested: webSearchStatus !== "not_requested", webSearchUsed: false, webSearchStatus,
      results: { ...completedRun.results, sources: [completedRun.results.sources[0]],
        stats: { ...completedRun.results.stats, totalSources: 1, webSources: 0 } },
    });
    await showResults();
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.queryByText(/web search failed/i)).toBeNull();
  });

  it.each([null, undefined])("does not treat older web links as search confirmation when the receipt is %s", async webSearchStatus => {
    mocks.getDeepResearchRun.mockResolvedValueOnce({ ...completedRun, webSearchStatus });
    await showResults();
    expect(screen.getByText(/This older report lists web references.*can’t verify that a public web search completed/)).toBeVisible();
    expect(screen.getByRole("link", { name: /Public release benchmark/ })).toBeVisible();
    expect(screen.queryByText(/web search failed|returned no usable sources/i)).toBeNull();
  });

  it("keeps a confirmed public search distinct from unverified historical references", async () => {
    await showResults();
    expect(screen.getByText(/1 web source/)).toBeVisible();
    expect(screen.queryByText(/older report|outcome was not recorded|web search failed/i)).toBeNull();
  });

  it("keeps a failed web search out of the completed report view", async () => {
    mocks.getDeepResearchRun.mockResolvedValueOnce({
      ...completedRun, status: "failed", results: null, webSearchUsed: false, webSearchStatus: "failed", error: null,
    });
    const user = userEvent.setup();
    renderModal();
    await user.type(screen.getByRole("textbox"), "Check the pilot");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Public web search failed.");
    expect(screen.queryByText("Deep Research Complete")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add to Memory" })).toBeNull();
  });

  it("keeps the public-query explanation readable without enabling web search", async () => {
    const user = userEvent.setup();
    renderModal();
    const toggle = screen.getByRole("button", { name: /Use public web search/ });
    const explanation = screen.getByText(/Internal evidence text is never sent to web search/);
    await waitFor(() => expect(explanation).toBeVisible());
    expect(toggle).toHaveAccessibleDescription(explanation.textContent!);
    expect(toggle).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /Internal \+ public web/ }));
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.click(explanation);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    toggle.focus();
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: /Internal only/ }));
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(explanation).toBeVisible();
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();
  });

  it("rejects blank focus and sends explicit source, privacy, and web choices", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("specific research focus");
    expect(screen.getByRole("alert")).toHaveClass("text-[var(--red-text)]", "bg-[var(--tint-red)]");
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();

    await user.type(screen.getByPlaceholderText(/auth flow reliability/i), "  release readiness  ");
    await user.click(screen.getByRole("button", { name: /Internal \+ public web/i }));
    await user.click(screen.getByRole("button", { name: /Use public web search/i }));
    await user.click(screen.getByRole("button", { name: "Run Research" }));

    expect(mocks.startDeepResearch).toHaveBeenCalledWith("project-1", expect.objectContaining({
      researchFocus: "release readiness",
      sources: ["docs", "web"],
      privacyMode: "internal_plus_web",
      webSearchEnabled: true,
    }), expect.any(AbortSignal));
    expect(await screen.findByText("Deep Research Complete")).toBeVisible();
    expect(screen.getByRole("link", { name: /Release checklist/i })).toHaveAttribute("href", "/memory/docs/document-1/view");
    expect(screen.getByRole("link", { name: /Public release benchmark/i })).toHaveAttribute("href", "https://example.com/release");
    expect(screen.queryByText(new RegExp(contextId))).not.toBeInTheDocument();
  });
  it("shows all citation aliases for one document without duplicating its source link", async () => {
    mocks.getDeepResearchRun.mockResolvedValue({ ...completedRun, results: { ...completedRun.results, sources: [
      { ...completedRun.results.sources[0], ref: "E1", refs: ["E1", "E2", "E3"] },
      { ...completedRun.results.sources[1], ref: "W1" }
    ] } });
    const user = userEvent.setup();
    renderModal();
    await user.type(screen.getByRole("textbox"), "Release readiness");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    expect(await screen.findByText("Deep Research Complete")).toBeVisible();
    expect(screen.getByRole("link", { name: /Release checklist/i })).toHaveTextContent("E1 · E2 · E3 — Documents");
    expect(screen.getAllByRole("link", { name: /Release checklist/i })).toHaveLength(1);
    expect(screen.getByRole("link", { name: /Public release benchmark/i })).toHaveTextContent("W1 — Web");
  });

  it("starts exactly one run while the backend request is in flight", async () => {
    const user = userEvent.setup();
    let resolveStart!: (value: unknown) => void;
    mocks.startDeepResearch.mockReturnValueOnce(new Promise((resolve) => { resolveStart = resolve; }));
    renderModal();
    await user.type(screen.getByPlaceholderText(/auth flow reliability/i), "release readiness");

    const runButton = screen.getByRole("button", { name: "Run Research" });
    await user.click(runButton);
    expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Starting…" }));
    expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);

    resolveStart({ ...runningRun, progress: { percent: 10, stage: "retrieving_evidence" } });
    expect(await screen.findByText("Deep Research Complete")).toBeVisible();
  });

  it("shows save and download failures, then exposes the authoritative saved destination", async () => {
    const user = userEvent.setup();
    mocks.addDeepResearchToMemory.mockRejectedValueOnce(new Error("Manager access required"));
    mocks.downloadDeepResearchReport.mockRejectedValueOnce(new Error("Report export unavailable"));
    renderModal();
    await user.type(screen.getByPlaceholderText(/auth flow reliability/i), "release readiness");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    await screen.findByText("Deep Research Complete");

    await user.click(screen.getAllByRole("button", { name: "Add to Memory" })[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Manager access required");
    expect(screen.getByRole("alert")).toHaveClass("text-[var(--red-text)]", "bg-[var(--tint-red)]");
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Report export unavailable");

    mocks.addDeepResearchToMemory.mockResolvedValue({ success: true, memoryEntryId: contextId, createdAt: "2026-08-20T00:00:00.000Z", destination: { type: "project_context", route: `/memory/context/${contextId}`, apiPath: `/v1/projects/project-1/context/${contextId}` } });
    await user.click(screen.getAllByRole("button", { name: "Add to Memory" })[0]);
    expect(await screen.findByText(/Saved to Project Memory as a generated research note/i)).toBeVisible();
    expect(screen.getByText(/not accepted Product Brain truth/i)).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: "Open saved report" })[0]);
    expect(screen.getByLabelText("Current route")).toHaveTextContent(`/memory/context/${contextId}`);
  });

  it.each(["pdf", "markdown"] as const)("downloads the selected %s report format", async (format) => {
    const { user } = await showResults();
    const selector = screen.getByRole("combobox", { name: "Report format" });
    expect(selector).toHaveValue("pdf");
    expect(screen.getByRole("option", { name: "PDF (.pdf)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Markdown (.md)" })).toBeInTheDocument();
    await user.selectOptions(selector, format);
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(mocks.downloadDeepResearchReport).toHaveBeenCalledExactlyOnceWith("project-1", runId, format, expect.any(AbortSignal));
  });

  it("prevents duplicate exports and format changes while a download is pending", async () => {
    let resolveDownload!: () => void;
    mocks.downloadDeepResearchReport.mockReturnValueOnce(new Promise<void>((resolve) => { resolveDownload = resolve; }));
    const { user } = await showResults();
    await user.selectOptions(screen.getByRole("combobox", { name: "Report format" }), "markdown");
    const button = screen.getByRole("button", { name: "Download Report" });
    act(() => { button.click(); button.click(); });
    expect(mocks.downloadDeepResearchReport).toHaveBeenCalledExactlyOnceWith("project-1", runId, "markdown", expect.any(AbortSignal));
    expect(screen.getByRole("button", { name: "Downloading…" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Report format" })).toBeDisabled();
    await act(async () => resolveDownload());
    expect(screen.getByRole("button", { name: "Download Report" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Report format" })).toBeEnabled();
  });

  it("offers explicit Markdown recovery for unsupported PDF characters without exposing renderer details", async () => {
    mocks.downloadDeepResearchReport.mockRejectedValueOnce(new ApiError({ status: 422, code: "report_pdf_unsupported_characters", message: "Internal renderer detail U+1234" }));
    const { user } = await showResults();
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose Markdown (.md) to download the complete report");
    expect(screen.queryByText(/Internal renderer detail/)).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Report format" })).toHaveValue("pdf");
    expect(mocks.downloadDeepResearchReport).toHaveBeenCalledTimes(1);
    await user.selectOptions(screen.getByRole("combobox", { name: "Report format" }), "markdown");
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(mocks.downloadDeepResearchReport).toHaveBeenLastCalledWith("project-1", runId, "markdown", expect.any(AbortSignal));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves format while minimized and resets it for a new research run", async () => {
    const { user, view } = await showResults();
    await user.selectOptions(screen.getByRole("combobox", { name: "Report format" }), "markdown");
    view.rerender(modalView(true, true));view.rerender(modalView());
    expect(screen.getByRole("combobox", { name: "Report format" })).toHaveValue("markdown");
    const nextRunId = "44444444-4444-4444-8444-444444444444";
    mocks.startDeepResearch.mockResolvedValue({ ...completedRun, id: nextRunId });
    mocks.getDeepResearchRun.mockResolvedValue({ ...completedRun, id: nextRunId });
    view.rerender(modalView(false));view.rerender(modalView());
    await user.type(screen.getByRole("textbox"), "new research focus");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    await screen.findByText("Deep Research Complete");
    expect(screen.getByRole("combobox", { name: "Report format" })).toHaveValue("pdf");
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(mocks.downloadDeepResearchReport).toHaveBeenLastCalledWith("project-1", nextRunId, "pdf", expect.any(AbortSignal));
  });

  it("keeps one export in flight across reopening and ignores an old run's late download error", async () => {
    let rejectDownload!: (reason: Error) => void;
    mocks.downloadDeepResearchReport.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectDownload = reject; }));
    const { user, view } = await showResults();
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    const nextRunId = "55555555-5555-4555-8555-555555555555";
    mocks.startDeepResearch.mockResolvedValue({ ...completedRun, id: nextRunId });
    mocks.getDeepResearchRun.mockResolvedValue({ ...completedRun, id: nextRunId });
    view.rerender(modalView(false));view.rerender(modalView());
    await user.type(screen.getByRole("textbox"), "different research focus");
    await user.click(screen.getByRole("button", { name: "Run Research" }));
    await screen.findByText("Deep Research Complete");
    expect(screen.getByRole("button", { name: "Downloading…" })).toBeDisabled();
    expect(mocks.downloadDeepResearchReport).toHaveBeenCalledTimes(1);
    await act(async () => rejectDownload(new Error("Old run export failed")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Report" })).toBeEnabled();
    await user.selectOptions(screen.getByRole("combobox", { name: "Report format" }), "markdown");
    await user.click(screen.getByRole("button", { name: "Download Report" }));
    expect(mocks.downloadDeepResearchReport).toHaveBeenLastCalledWith("project-1", nextRunId, "markdown", expect.any(AbortSignal));
  });

  it("renders an unsafe provider source as inert text", async () => {
    const user = userEvent.setup();
    mocks.getDeepResearchRun.mockResolvedValue({
      ...completedRun,
      results: {
        ...completedRun.results,
        sources: [
          ...completedRun.results.sources,
          { provider: "Web", label: "Unsafe source", kind: "web", href: "javascript:alert(1)" },
        ],
      },
    });
    renderModal();
    await user.type(screen.getByPlaceholderText(/auth flow reliability/i), "release readiness");
    await user.click(screen.getByRole("button", { name: "Run Research" }));

    expect(await screen.findByText("Unsafe source")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Unsafe source" })).not.toBeInTheDocument();
  });

  it("pauses after repeated status errors and checks the same run without a replacement request", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      mocks.getDeepResearchRun.mockRejectedValue(new Error("Status endpoint unavailable"));
      renderModal();
      await user.type(screen.getByRole("textbox"), "release readiness");
      await user.click(screen.getByRole("button", { name: "Run Research" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByRole("dialog", { name: "Research updates paused" })).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent("Status endpoint unavailable");
      expect(screen.getByText(/may still be running/i)).toBeVisible();
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(4);
      expect(screen.queryByText(/could not complete|Try again|Run Research/)).toBeNull();
      expect(screen.getByRole("button", {name:"Check status"})).toHaveFocus();
      mocks.getDeepResearchRun.mockResolvedValue(completedRun);
      await user.keyboard("{Enter}");
      expect(await screen.findByText("Deep Research Complete")).toBeInTheDocument();
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(5);
      expect(mocks.getDeepResearchRun).toHaveBeenLastCalledWith("project-1", runId, expect.any(AbortSignal));
      expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("bounds a long-running check, remains paused while minimized, and resumes by ID", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const phase = vi.fn(), close = vi.fn(), minimize = vi.fn();
      const renderRun = (minimized: boolean) => <MemoryRouter>
        <DeepResearchModal existingRunId={runId} projectId="project-1" open minimized={minimized}
          onClose={close} onMinimize={minimize} onElapsedChange={vi.fn()} onPhaseChange={phase} />
      </MemoryRouter>;
      mocks.getDeepResearchRun.mockResolvedValue({ ...runningRun,
        progress: { percent: 55, stage: "synthesizing_report" } });
      const view = render(renderRun(false));
      await act(async () => { await vi.advanceTimersByTimeAsync(301_000); });
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(120);
      expect(phase).toHaveBeenLastCalledWith("paused");
      expect(screen.getByRole("dialog", {name:"Research updates paused"})).toBeVisible();
      expect(screen.getByText(/may still be running/i)).toBeVisible();
      await user.keyboard("{Escape}");
      expect(minimize).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      view.rerender(renderRun(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(120);
      expect(mocks.getDeepResearchRun.mock.calls[0][2].aborted).toBe(false);
      view.rerender(renderRun(false));
      const status = screen.getByRole("button", {name:"Check status"});
      expect(status).toHaveFocus();
      await user.keyboard(" ");
      expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(121);
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "55");
      mocks.getDeepResearchRun.mockResolvedValue(completedRun);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
      expect(screen.getByText("Deep Research Complete")).toBeInTheDocument();
      expect(mocks.getDeepResearchRun.mock.calls.every(([project, id]) => project === "project-1" && id === runId)).toBe(true);
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("keeps a confirmed server failure terminal and never resubmits on its own", async () => {
    mocks.getDeepResearchRun.mockResolvedValue({ ...runningRun, status:"failed", error:"The worker stopped." });
    render(viewRun());
    expect(await screen.findByRole("alert")).toHaveTextContent("The worker stopped.");
    expect(screen.getByRole("dialog", { name: "Deep Research failed" })).toBeInTheDocument();
    expect(screen.queryByRole("button", {name:"Check status"})).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", {name:"Set up a new run"}));
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(1);
    expect(mocks.startDeepResearch).not.toHaveBeenCalled();
  });

  it.each([
    [0, "timeout"], [503, "service_unavailable"]
  ] as const)("warns about a lost start receipt (%s) and never automatically resubmits", async (status, code) => {
    const user = userEvent.setup();
    mocks.startDeepResearch.mockRejectedValueOnce(new ApiError({status,code,message:"Please try again."}));
    renderModal();
    await user.type(screen.getByRole("textbox"), "Review the pilot");
    await user.click(screen.getByRole("button", {name:"Run Research"}));
    expect(await screen.findByRole("alert")).toHaveTextContent(/may already have started/);
    expect(screen.queryByText(/please try again/i)).toBeNull();
    await user.click(screen.getByRole("button", {name:"Review settings"}));
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
    expect(mocks.getDeepResearchRun).not.toHaveBeenCalled();
  });

  it.each([
    ["ai_not_configured", 409], ["research_embeddings_required", 409], ["ai_pricing_unconfigured", 503]
  ] as const)("shows the server's %s preflight refusal without suggesting a report exists", async (code, status) => {
    const user = userEvent.setup();
    mocks.startDeepResearch.mockRejectedValueOnce(new ApiError({status,code,message:"Check AI settings. No run was created."}));
    renderModal();
    await user.type(screen.getByRole("textbox"), "Review the pilot");
    await user.click(screen.getByRole("button", {name:"Run Research"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Check AI settings. No run was created.");
    expect(screen.getByRole("textbox")).toHaveValue("Review the pilot");
    expect(mocks.startDeepResearch).toHaveBeenCalledOnce();
    expect(mocks.getDeepResearchRun).not.toHaveBeenCalled();
  });

  it("minimizes while waiting for the run ID and refuses to publish a stale report on restore", async () => {
    const user = userEvent.setup(), start = deferred<unknown>(), poll = deferred<unknown>();
    const onClose = vi.fn(), onMinimize = vi.fn(), onRunOpened = vi.fn(), onRememberRun = vi.fn();
    const node = (minimized:boolean, existingRunId?:string) => <MemoryRouter>
      <DeepResearchModal projectId="project-1" open minimized={minimized} onRunOpened={onRunOpened} onRememberRun={onRememberRun}
        existingRunId={existingRunId} onClose={onClose} onMinimize={onMinimize} onElapsedChange={vi.fn()} />
    </MemoryRouter>;
    mocks.startDeepResearch.mockReturnValueOnce(start.promise);
    mocks.getDeepResearchRun.mockReturnValueOnce(poll.promise);
    const view = render(node(false));
    await user.type(screen.getByRole("textbox"), "release readiness");
    await user.click(screen.getByRole("button", {name:"Run Research"}));
    await user.keyboard("{Escape}");
    expect(onMinimize).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.startDeepResearch.mock.calls[0][2].aborted).toBe(false);
    view.rerender(node(true));
    await act(async () => start.resolve({...runningRun, status:"queued"}));
    expect(onRunOpened).toHaveBeenCalledWith(runId);
    expect(onRememberRun).toHaveBeenCalledWith(runId);
    view.rerender(node(true,runId));
    await act(async () => poll.resolve(completedRun));
    const check = deferred<unknown>();
    mocks.getDeepResearchRun.mockReturnValueOnce(check.promise);
    view.rerender(node(false,runId));
    expect(screen.queryByText(/Release evidence is incomplete/)).toBeNull();
    expect(mocks.getDeepResearchRun).toHaveBeenCalledTimes(2);
    await act(async () => check.reject(new ApiError({status:403,code:"forbidden",message:"Private detail"})));
    expect(screen.getByRole("alert")).toHaveTextContent(/no longer verify access/);
    expect(onRememberRun).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText(/Private detail|Release evidence is incomplete|may still be running/)).toBeNull();
    expect(mocks.startDeepResearch).toHaveBeenCalledOnce();
  });

  describe("server-backed cancellation", () => {
    it("sends only the scoped cancellation with CSRF and shows the confirmed stop on a later GET", async () => {
      const actual = await vi.importActual<typeof import("../../lib/api/research")>("../../lib/api/research");
      const requests: Array<{csrf: string | null; body: unknown}> = [];
      server.use(http.post(`http://localhost:3000/v1/projects/project-1/deep-research/${runId}/cancel`, async ({request}) => {
        requests.push({csrf: request.headers.get("X-CSRF-Token"), body: await request.json()});
        return HttpResponse.json({data: stoppedRun, meta: null, error: null});
      }));
      mocks.cancelDeepResearchRun.mockImplementationOnce(actual.cancelDeepResearchRun);
      mocks.getDeepResearchRun.mockResolvedValueOnce(runningRun).mockResolvedValueOnce(stoppedRun);
      const user = userEvent.setup(), view = render(viewRun());
      await screen.findByRole("progressbar");
      const stop = screen.getByRole("button", {name:"Stop research"});
      expect(stop).toHaveAccessibleDescription(/provider.*charges/i);
      stop.focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("dialog", {name:"Deep Research stopped"})).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(/provider.*charges/i);
      expect(requests).toEqual([{csrf:"test-csrf-token",body:{}}]);
      expect(screen.queryByText(/Deep Research failed|refunded/)).toBeNull();
      view.unmount();
      render(viewRun());
      expect(await screen.findByRole("dialog", {name:"Deep Research stopped"})).toBeInTheDocument();
      expect(screen.queryByRole("button", {name:"Stop research"})).toBeNull();
      expect(mocks.cancelDeepResearchRun).toHaveBeenCalledTimes(1);
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    });

    it("locks duplicate stops, drops an old poll and keeps a pending stop alive through Escape", async () => {
      const user = userEvent.setup(), stale = deferred<unknown>(), receipt = deferred<unknown>();
      const minimized = vi.fn(), closed = vi.fn(), phase = vi.fn();
      const node = (hidden:boolean) => <MemoryRouter>
        <DeepResearchModal projectId="project-1" existingRunId={runId} open minimized={hidden}
          onClose={closed} onMinimize={minimized} onPhaseChange={phase} onElapsedChange={vi.fn()} />
      </MemoryRouter>;
      mocks.getDeepResearchRun.mockReturnValueOnce(stale.promise);
      mocks.cancelDeepResearchRun.mockReturnValueOnce(receipt.promise);
      const view = render(node(false));
      const stop = screen.getByRole("button",{name:"Stop research"});
      act(() => { stop.click(); stop.click(); });
      expect(mocks.cancelDeepResearchRun).toHaveBeenCalledTimes(1);
      expect(mocks.cancelDeepResearchRun).toHaveBeenCalledWith("project-1",runId,expect.any(AbortSignal));
      expect(mocks.getDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
      expect(screen.getByRole("status")).toHaveTextContent(/waiting for confirmation/i);
      expect(screen.queryByText("Deep Research stopped")).toBeNull();
      await user.keyboard("{Escape}");
      expect(minimized).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      view.rerender(node(true));
      expect(mocks.cancelDeepResearchRun.mock.calls[0][2].aborted).toBe(false);
      await act(async () => receipt.resolve(stoppedRun));
      await act(async () => stale.resolve(completedRun));
      expect(phase).toHaveBeenLastCalledWith("stopped");
      view.rerender(node(false));
      expect(screen.getByRole("dialog",{name:"Deep Research stopped"})).toBeInTheDocument();
      expect(screen.queryByText("Release evidence is incomplete.")).toBeNull();
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    });

    it.each(["completed", "failed"] as const)("honors a %s result that won the race with Stop", async outcome => {
      const user = userEvent.setup();
      mocks.getDeepResearchRun.mockResolvedValueOnce(runningRun);
      mocks.cancelDeepResearchRun.mockResolvedValueOnce(outcome === "completed"
        ? completedRun : { ...runningRun, status:"failed", error:"The worker stopped.",progress:{percent:40,stage:"failed"} });
      render(viewRun());
      await screen.findByRole("progressbar");
      await user.click(screen.getByRole("button",{name:"Stop research"}));
      if (outcome === "completed") {
        await screen.findByText("Release evidence is incomplete.");
        expect(screen.getByRole("status")).toHaveTextContent(/finished before/i);
        expect(screen.getByRole("button",{name:"Download Report"})).toBeEnabled();
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent("The worker stopped.");
        expect(screen.getByRole("dialog",{name:"Deep Research failed"})).toBeInTheDocument();
      }
      expect(screen.queryByText("Deep Research stopped")).toBeNull();
      expect(mocks.cancelDeepResearchRun).toHaveBeenCalledTimes(1);
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    });

    it("retries an unconfirmed stop from a disconnected run, then reconciles the same ID by GET", async () => {
      vi.useFakeTimers({shouldAdvanceTime:true});
      try {
        const user = userEvent.setup({advanceTimers:vi.advanceTimersByTime});
        mocks.getDeepResearchRun.mockRejectedValue(new Error("Offline"));
        mocks.cancelDeepResearchRun.mockRejectedValueOnce(new Error("No reply")).mockResolvedValueOnce(runningRun);
        renderModal();
        await user.type(screen.getByRole("textbox"), "Research timeline");
        await user.click(screen.getByRole("button",{name:"Run Research"}));
        await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
        expect(screen.getByRole("dialog",{name:"Research updates paused"})).toBeInTheDocument();
        await user.click(screen.getByRole("button",{name:"Stop research"}));
        expect(screen.getByRole("alert")).toHaveTextContent(/may still be running/i);
        expect(screen.getByRole("button",{name:"Check status"})).toHaveFocus();
        await user.click(screen.getByRole("button",{name:"Retry stop"}));
        expect(screen.getByRole("dialog",{name:"Stop not confirmed"})).toBeInTheDocument();
        expect(screen.queryByText("Deep Research stopped")).toBeNull();
        expect(mocks.cancelDeepResearchRun).toHaveBeenCalledTimes(2);
        expect(mocks.cancelDeepResearchRun.mock.calls.every(([project,id]) => project === "project-1" && id === runId)).toBe(true);
        mocks.getDeepResearchRun.mockResolvedValueOnce(stoppedRun);
        await user.keyboard(" ");
        expect(screen.getByRole("dialog",{name:"Deep Research stopped"})).toBeInTheDocument();
        expect(mocks.getDeepResearchRun).toHaveBeenLastCalledWith("project-1",runId,expect.any(AbortSignal));
        expect(mocks.cancelDeepResearchRun).toHaveBeenCalledTimes(2);
        expect(mocks.startDeepResearch).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it.each(["denied","different run","different workspace"])("withdraws the shortcut on a %s cancellation response", async failure => {
      const user = userEvent.setup(), remember = vi.fn();
      mocks.getDeepResearchRun.mockResolvedValueOnce(runningRun);
      if (failure === "denied") mocks.cancelDeepResearchRun.mockRejectedValueOnce(
        new ApiError({status:404,code:"not_found",message:"Sensitive denial"}));
      else mocks.cancelDeepResearchRun.mockResolvedValueOnce({ ...completedRun,
        ...(failure === "different run" ? {id:contextId} : {projectId:"project-2"}) });
      render(<MemoryRouter><DeepResearchModal existingRunId={runId} projectId="project-1" open minimized={false}
        onRememberRun={remember} onClose={vi.fn()} onMinimize={vi.fn()} onElapsedChange={vi.fn()} /></MemoryRouter>);
      await screen.findByRole("progressbar");
      await user.click(screen.getByRole("button",{name:"Stop research"}));
      expect(await screen.findByRole("alert")).toHaveTextContent(/no longer verify access/);
      expect(remember).toHaveBeenLastCalledWith(null);
      expect(screen.queryByText(/Sensitive denial|Release evidence is incomplete|Deep Research stopped|Retry stop/)).toBeNull();
      expect(mocks.cancelDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    });

    it("aborts a pending stop on replacement and ignores its late outcome", async () => {
      const user = userEvent.setup(), receipt = deferred<unknown>();
      mocks.getDeepResearchRun.mockResolvedValueOnce(runningRun).mockResolvedValueOnce({...completedRun,id:contextId});
      mocks.cancelDeepResearchRun.mockReturnValueOnce(receipt.promise);
      const view = render(viewRun());
      await screen.findByRole("progressbar");
      await user.click(screen.getByRole("button",{name:"Stop research"}));
      view.rerender(viewRun(contextId));
      await screen.findByText("Deep Research Complete");
      expect(mocks.cancelDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
      await act(async () => receipt.resolve(stoppedRun));
      expect(screen.getByText("Release evidence is incomplete.")).toBeInTheDocument();
      expect(screen.queryByText(/Deep Research stopped|finished before/i)).toBeNull();
    });

    it("withdraws a pending stop when a sibling access check fails and ignores a buffered completed report", async () => {
      const user = userEvent.setup(), permission = deferred<unknown>(), receipt = deferred<unknown>();
      mocks.getDeepResearchUsage.mockReturnValueOnce(permission.promise);
      mocks.getDeepResearchRun.mockResolvedValueOnce(runningRun);
      mocks.cancelDeepResearchRun.mockReturnValueOnce(receipt.promise);
      render(viewRun());
      await screen.findByRole("progressbar");
      await user.click(screen.getByRole("button",{name:"Stop research"}));
      await act(async () => permission.reject(new ApiError({status:403,code:"forbidden",message:"Access revoked"})));
      expect(mocks.cancelDeepResearchRun.mock.calls[0][2].aborted).toBe(true);
      await act(async () => receipt.resolve(completedRun));
      expect(screen.getByRole("alert")).toHaveTextContent(/no longer verify access/);
      expect(screen.queryByText(/Research stopped|Release evidence is incomplete|Download Report|Retry stop/)).toBeNull();
      expect(mocks.startDeepResearch).not.toHaveBeenCalled();
    });
  });
});
