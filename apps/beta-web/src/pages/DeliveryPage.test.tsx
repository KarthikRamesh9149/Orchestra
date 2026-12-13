import { createHash, webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../test/server";
import { DeliveryPage } from "./DeliveryPage";

const mocks = vi.hoisted(() => ({ getDeliveryOverview: vi.fn(), generateWeeklyBrief: vi.fn(), generateAgentPreflight: vi.fn(), generateAgentPostflight: vi.fn(), toast: vi.fn(), activeProject: { id: "project-1", name: "Orchestra" } as { id: string; name: string; projectRole?: string; organizationId?: string } }));
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({
  activeProject: mocks.activeProject, user: { id: "owner", orgId: "org", workspaceRoleDefault: "manager" }
}) }));
vi.mock("../lib/api/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api/mcp")>()),
  getMcpReadiness: vi.fn().mockResolvedValue({ enabled: false }),
  listMcpTokens: vi.fn().mockResolvedValue([]),
}));
vi.mock("../components/ui/Toaster", () => ({ useToastStore: () => ({ add: mocks.toast }) }));
vi.mock("../lib/api/delivery", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/api/delivery")>()), getDeliveryOverview: mocks.getDeliveryOverview, generateWeeklyBrief: mocks.generateWeeklyBrief, generateAgentPreflight: mocks.generateAgentPreflight, generateAgentPostflight: mocks.generateAgentPostflight }));

const packUrl = "http://localhost:3000/v1/projects/project-1/agent-context-packs/pack-1";
const freshPack = {
  id: "pack-1", status: "active", taskPrompt: "Implement the approved OAuth change",
  targetAgent: { kind: "codex" }, bodyMarkdown: "# Preflight",
};

const overview = {
  projectId: "project-1",
  contextHealth: { state: "attention", generatedAt: "2026-08-24T01:00:00.000Z", limitations: ["Separate evidence-backed components."], components: [
    { key: "source_freshness", label: "Source freshness", state: "healthy", summary: "Slack synced 8 minutes ago.", detail: ["Slack: healthy"], openTarget: { targetType: "integrations", targetRef: {} } },
    { key: "open_contradictions", label: "Open contradictions", state: "attention", summary: "1 unresolved contradiction.", detail: ["Launch scope conflict"], openTarget: { targetType: "truth_inbox", targetRef: {} } }
  ] },
  releaseTruth: { readiness: "needs_attention", summary: "2 evidence-backed release gaps require attention.", assessedRevision: "abcdef1234567890", assessedRepository: "org/orchestra", assessedEnvironment: "production", assessmentScope: "All active GitHub-backed engineering evidence authorized for this project.", acceptedChanges: [], implementationEvidence: [], unresolvedDecisions: [{ id: "proposal:1", label: "Launch scope", detail: "Needs decision", status: "needs_review", occurredAt: "2026-08-24T01:00:00.000Z", openTarget: { targetType: "change_proposal", targetRef: { proposalId: "proposal-1" } } }], missingTests: [], unsafeAreas: [], staleAgentContext: [], deploymentEvidence: [], blockers: ["Unresolved decision: Launch scope"], generatedAt: "2026-08-24T01:00:00.000Z", limitations: ["Readiness view, not a guarantee."] },
  weeklyBrief: null,
  recentAgentRuns: [{ id: "run-1", title: "Implement login", status: "completed", provider: "codex", commitSha: "abcdef123456", prUrl: null, testStatus: "passed", requiresHumanReview: true, review: null, updatedAt: "2026-08-24T01:00:00.000Z" }],
  generatedAt: "2026-08-24T01:00:00.000Z", cached: false
};

const reviewed = {
  ...overview,
  recentAgentRuns: [{ ...overview.recentAgentRuns[0], review: {
    summary: "One gap requires review.", scoreLabel: "needs_review", recommendation: "human_review", needsFollowUp: true,
  } }],
};

describe("DeliveryPage", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps existing project pairings revocable after editing the task, navigating away and restarting", async () => {
    const user = userEvent.setup();
    mocks.activeProject = { id: "project-1", name: "Orchestra", organizationId: "org", projectRole: "manager" };
    const pairing = { id: "old-pairing", client: "codex", projectId: "project-1", packId: "pack-1",
      status: "active", setup: "active-setup", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const rows = [pairing];
    const inspect = vi.fn(async () => ({ ok: true, data: { version: 1, projectId: "project-1", actorUserId: "owner", pairings: rows } }));
    const revoke = vi.fn(async () => { rows.pop(); return { ok: true }; });
    vi.stubGlobal("orchestra", { mcp: { inspect, revoke } });
    const view = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByRole("button", { name: "Revoke pairing" })).toBeEnabled();
    expect(screen.queryByText("active-setup")).toBeNull();
    expect(inspect).toHaveBeenCalledWith({ projectId: "project-1", actorUserId: "owner" });
    const task = screen.getByLabelText("Implementation task");
    await user.type(task, "Build the report");
    await user.click(screen.getByRole("button", { name: "Build preflight" }));
    expect(await screen.findByText("active-setup")).toBeVisible();
    fireEvent.change(task, { target: { value: "Different task" } });
    expect(screen.queryByText("active-setup")).toBeNull();
    expect(screen.getByRole("button", { name: "Revoke pairing" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Create desktop pairing" })).toBeNull();
    view.unmount();
    const reopened = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Revoke pairing" }));
    expect(revoke).toHaveBeenCalledWith("old-pairing");
    expect(await screen.findByText("No desktop pairings in this project.")).toBeVisible();
    mocks.activeProject = { ...mocks.activeProject, projectRole: "client" };
    reopened.rerender(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Delivery Control" });
    expect(screen.queryByRole("heading", { name: "Desktop agent pairings" })).toBeNull();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    server.use(http.get(packUrl, () => HttpResponse.json({ data: freshPack })));
    mocks.activeProject = { id: "project-1", name: "Orchestra" };
    mocks.getDeliveryOverview.mockResolvedValue(overview);
    mocks.generateWeeklyBrief.mockResolvedValue({ id: "brief-1", weekStart: "2026-08-24", weekEnd: "2026-08-30", sourceFingerprint: "a".repeat(64), generatedAt: "2026-08-24T01:00:00.000Z", content: { title: "Weekly executive brief", weekStart: "2026-08-24", weekEnd: "2026-08-30", whatChanged: [], approved: [], rejected: [], implemented: [], blocked: [], needsDecision: [], possibleDrift: [], missingEvidence: [], limitations: ["Evidence-backed"] } });
    mocks.generateAgentPreflight.mockResolvedValue({ ready: false, readinessLabel: "needs_decision", blockers: ["Resolve launch scope"], currentAcceptedTruth: ["Login is email only"], relevantEvidence: ["Launch PRD"], technicalConstraints: [], knownConflicts: ["Launch scope"], safeToTouch: [], affectedAreas: ["Authentication"], requiredTests: ["Test OAuth callback"], openQuestions: ["Resolve launch scope"], implementationBoundaries: ["Do not change accepted truth"], contextPack: { id: "pack-1", title: "Agent Preflight", bodyMarkdown: "# Preflight", sourceCount: 1, evidenceCount: 1, warnings: [], limitations: [] }, generatedAt: "2026-08-24T01:00:00.000Z", limitations: [] });
    mocks.generateAgentPostflight.mockResolvedValue({ review: { scoreLabel: "needs_review", recommendation: "human_review", summary: "One gap requires review.", findings: [{ severity: "medium", summary: "Documentation not recorded" }] }, acceptedTruthChanged: false });
  });

  it("renders evidence-backed context health, release truth, briefs, and agent workflows", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Delivery Control" })).toBeVisible();
    expect(screen.getByText("Slack synced 8 minutes ago.")).toBeVisible();
    expect(screen.getByText("Unresolved decision: Launch scope")).toBeVisible();
    expect(screen.getByText(/Assessing org\/orchestra@abcdef1234567890 in production/)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Generate brief" }));
    expect(await screen.findByText(/saved 8\/24\/2026/)).toBeVisible();

    await user.type(screen.getByLabelText("Implementation task"), "Implement the approved OAuth change");
    await user.click(screen.getByRole("button", { name: "Build preflight" }));
    expect(await screen.findByText("Task is not ready yet")).toBeVisible();
    expect(screen.getAllByText("Resolve launch scope").length).toBeGreaterThan(0);
    expect(screen.getByText("Pack ID: pack-1")).toBeVisible();
    expect(screen.getByText(/orchestra.get_context_pack/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Review in Truth Inbox" })).toHaveAttribute("href", "/truth-inbox");
    expect(screen.queryByText("No persisted item.")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy for Codex" }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Exact Codex context pack copied.", "success"));
    expect(await navigator.clipboard.readText()).toContain("# Preflight");

    mocks.getDeliveryOverview.mockResolvedValueOnce(reviewed);
    await user.click(screen.getByRole("button", { name: "Run postflight" }));
    await waitFor(() => expect(mocks.generateAgentPostflight).toHaveBeenCalledWith("project-1", "run-1"));
    expect(await screen.findByText("One gap requires review.")).toBeVisible();
  });

  it("lists every release finding and opens its exact missing-test or unsafe-area record", async () => {
    const finding = (id: string) => ({
      id: "fde:" + id, label: "Review " + id, detail: "Check rollout coverage", status: "high", occurredAt: null,
      openTarget: {targetType:"fde_finding",targetRef:{findingId:id}},
    });
    mocks.getDeliveryOverview.mockResolvedValueOnce({...overview, releaseTruth:{
      ...overview.releaseTruth,
      missingTests:Array.from({length:20}, (_, index) => finding("test-" + (index + 1))),
      unsafeAreas:[finding("unsafe-1")],
    }});
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    const missing = await screen.findByText("Missing tests");
    await userEvent.click(missing);
    const tests = within(missing.closest("details")!).getAllByRole("link", {name:/^Open Review test-\d+$/});
    expect(tests).toHaveLength(20);
    tests.forEach((link, i) => {
      expect(link).toHaveAccessibleName("Open Review test-" + (i+1));
      expect(link).toHaveAttribute("href", "/truth-inbox/fde%3Atest-" + (i+1));
      expect(link).not.toHaveAttribute("target");
      expect(link.querySelector("svg")).toBeNull();
    });
    expect(tests[19]).toHaveAttribute("href", "/truth-inbox/fde%3Atest-20");
    const unsafe = screen.getByText("Unsafe areas");
    await userEvent.click(unsafe);
    expect(within(unsafe.closest("details")!).getByRole("link", {name:"Open Review unsafe-1"}))
      .toHaveAttribute("href", "/truth-inbox/fde%3Aunsafe-1");
  });

  it("reports loading failures honestly", async () => {
    mocks.getDeliveryOverview.mockRejectedValue(new Error("Delivery evidence service is unavailable."));
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Delivery evidence service is unavailable.");
  });

  it("does not render a late overview from the previous project after switching projects", async () => {
    let resolveFirst: ((value: typeof overview) => void) | undefined;
    const first = new Promise<typeof overview>((resolve) => { resolveFirst = resolve; });
    const projectTwo = { ...overview, projectId: "project-2", releaseTruth: { ...overview.releaseTruth, summary: "Project two readiness" } };
    mocks.getDeliveryOverview.mockImplementation((projectId: string) => projectId === "project-1" ? first : Promise.resolve(projectTwo));
    const view = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);

    mocks.activeProject = { id: "project-2", name: "Second project" };
    view.rerender(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByText("Project two readiness")).toBeVisible();
    resolveFirst?.(overview);

    await waitFor(() => expect(screen.getByText("Project two readiness")).toBeVisible());
    expect(screen.queryByText("2 evidence-backed release gaps require attention.")).not.toBeInTheDocument();
  });
  it("drops a typed task and ignores a late manual refresh after a project switch", async () => {
    const view = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    const input = await screen.findByLabelText("Implementation task");
    fireEvent.change(input, { target: { value: "Private task for project one" } });
    let finish!: (value: typeof overview) => void;
    mocks.getDeliveryOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    mocks.activeProject = { id: "project-2", name: "Second project" };
    mocks.getDeliveryOverview.mockResolvedValue({ ...overview, projectId: "project-2",
      releaseTruth: { ...overview.releaseTruth, summary: "New project only" } });
    view.rerender(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    await screen.findByText("New project only");
    await act(async () => finish(overview));
    expect(screen.getByText("New project only")).toBeVisible();
    expect(screen.getByLabelText("Implementation task")).toHaveValue("");
    expect(screen.queryByText(overview.releaseTruth.summary)).not.toBeInTheDocument();
  });

  it("invalidates the displayed pack as soon as the task is edited", async () => {
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    const input = await screen.findByLabelText("Implementation task");
    fireEvent.change(input, { target: { value: "Original task" } });
    fireEvent.click(screen.getByRole("button", { name: "Build preflight" }));
    await screen.findByText("Pack ID: pack-1");
    fireEvent.change(input, { target: { value: "Different task" } });
    expect(screen.queryByRole("button", { name: "Copy for Codex" })).not.toBeInTheDocument();
    expect(screen.queryByText("Pack ID: pack-1")).not.toBeInTheDocument();
  });

  async function renderPack() {
    const user = userEvent.setup();
    const view = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    const input = await screen.findByLabelText("Implementation task");
    fireEvent.change(input, { target: { value: freshPack.taskPrompt } });
    fireEvent.click(screen.getByRole("button", { name: "Build preflight" }));
    await screen.findByText("Pack ID: pack-1");
    expect(screen.queryByText("# Preflight")).toBeNull();
    return { input, user, view };
  }

  it.each(["Copy for Codex", "Download Markdown", "Open generated context pack"])(
    "blocks %s after a revoked source, even after an authorized preview", async action => {
      const { user } = await renderPack();
      await user.click(screen.getByRole("button", { name: "Open generated context pack" }));
      expect(await screen.findByText("# Preflight")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Close generated context pack" }));
      const copy = vi.spyOn(navigator.clipboard, "writeText");
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      const caches: string[] = [];
      server.use(http.get(packUrl, ({ request }) => {
        caches.push(request.cache);
        return HttpResponse.json({ error: { code: "source_revoked", message: "Unavailable" } }, { status: 409 });
      }));
      try {
        await user.click(screen.getByRole("button", { name: action }));
        await waitFor(() => expect(screen.queryByText("Pack ID: pack-1")).toBeNull());
        expect(caches).toEqual(["no-store"]);
        expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
        expect(copy).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
        expect(screen.queryByText("# Preflight")).toBeNull();
        expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/could not verify/i), "error");
      } finally { copy.mockRestore(); click.mockRestore(); }
    }
  );

  it.each([{ id: "other" }, { requiresRefresh: true }, { status: "archived" }, { taskPrompt: "A different task" },
    { targetAgent: { kind: "cursor" } }, { bodyMarkdown: "Changed body" }])(
    "refuses a different saved handoff %j", async mismatch => {
      const { user } = await renderPack();
      server.use(http.get(packUrl, () => HttpResponse.json({ data: { ...freshPack, ...mismatch } })));
      const copy = vi.spyOn(navigator.clipboard, "writeText");
      try {
        await user.click(screen.getByRole("button", { name: "Copy for Codex" }));
        await waitFor(() => expect(screen.queryByText("Pack ID: pack-1")).toBeNull());
        expect(copy).not.toHaveBeenCalled();
      } finally { copy.mockRestore(); }
    }
  );

  it.each(["project", "task", "refresh"])("cancels a pending clipboard read on %s change", async scope => {
    const { input, user, view } = await renderPack();
    let pending!: Request;
    let finish!: () => void;
    const response = new Promise<void>(resolve => { finish = resolve; });
    server.use(http.get(packUrl, async ({ request }) => {
      pending = request;
      await response;
      return HttpResponse.json({ data: freshPack });
    }));
    const copy = vi.spyOn(navigator.clipboard, "writeText");
    try {
      await user.click(screen.getByRole("button", { name: "Copy for Codex" }));
      await waitFor(() => expect(pending).toBeDefined());
      if (scope === "task") fireEvent.change(input, { target: { value: "New task" } });
      else if (scope === "refresh") {
        mocks.getDeliveryOverview.mockRejectedValueOnce(Object.assign(new Error("no access"), { status: 403 }));
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      } else {
        mocks.activeProject = { id: "project-2", name: "Next" };
        view.rerender(<MemoryRouter><DeliveryPage /></MemoryRouter>);
      }
      await waitFor(() => expect(pending.signal.aborted).toBe(true));
      await act(async () => finish());
      expect(copy).not.toHaveBeenCalled();
    } finally { finish(); copy.mockRestore(); }
  });

  it.each([403, 409, 503])("discards every projection and keeps only revocation after a failed refresh (%i)", async status => {
    mocks.activeProject = { ...mocks.activeProject, organizationId: "org", projectRole: "manager" };
    const rows = [{ id: "pairing", client: "codex", projectId: "project-1", packId: "pack-1",
      status: "active", setup: "private-agent-config", expiresAt: new Date(Date.now() + 60_000).toISOString() }];
    const inspect = vi.fn(async () => ({ ok: true, data: { version: 1, projectId: "project-1", actorUserId: "owner", pairings: rows } }));
    const revoke = vi.fn(async () => { rows.pop(); return { ok: true }; });
    vi.stubGlobal("orchestra", { mcp: { inspect, revoke } });
    const { user } = await renderPack();
    mocks.getDeliveryOverview.mockResolvedValueOnce(reviewed);
    await user.click(screen.getByRole("button", { name: "Run postflight" }));
    expect(await screen.findByText("One gap requires review.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Generate brief" }));
    expect(await screen.findByText(/saved 8\/24\/2026/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open generated context pack" }));
    expect(await screen.findByText(freshPack.bodyMarkdown)).toBeVisible();
    expect(await screen.findByText("private-agent-config")).toBeVisible();
    mocks.getDeliveryOverview.mockRejectedValueOnce(Object.assign(new Error("sensitive server detail"), { status }));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
    for (const text of [overview.releaseTruth.summary, "One gap requires review.", freshPack.bodyMarkdown,
      "Login is email only", "private-agent-config", "sensitive server detail", "Pack ID: pack-1"]) {
      expect(screen.queryByText(text)).toBeNull();
    }
    expect(screen.queryByText(/saved 8\/24\/2026/)).toBeNull();
    expect(screen.queryByLabelText("Implementation task")).toBeNull();
    expect(screen.queryByRole("button", { name: /Create desktop pairing|Copy agent configuration/ })).toBeNull();
    expect(inspect).toHaveBeenLastCalledWith({ actorUserId: "owner", projectId: "project-1" });
    await user.click(await screen.findByRole("button", { name: "Revoke pairing" }));
    expect(revoke).toHaveBeenCalledWith("pairing");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Implementation task")).toHaveValue("");
    expect(screen.queryByText("One gap requires review.")).toBeNull();
    expect(screen.queryByText("Pack ID: pack-1")).toBeNull();
  });

  it.each(["Generate brief", "Build preflight", "Run postflight"])(
    "clears the previous projection on a failed %s request", async action => {
      const { user } = await renderPack();
      const endpoint = action === "Generate brief" ? mocks.generateWeeklyBrief
        : action === "Build preflight" ? mocks.generateAgentPreflight : mocks.generateAgentPostflight;
      endpoint.mockRejectedValueOnce(Object.assign(new Error("source revoked"), { status: 409 }));
      await user.click(screen.getByRole("button", { name: action }));
      expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
      expect(screen.queryByText("Pack ID: pack-1")).toBeNull();
      expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
    }
  );

  it("keeps the Postflight private until its authoritative overview succeeds", async () => {
    const { user } = await renderPack();
    let reject!: () => void;
    mocks.getDeliveryOverview.mockReturnValueOnce(new Promise((_, fail) => { reject = () => fail(new Error("source revoked")); }));
    await user.click(screen.getByRole("button", { name: "Run postflight" }));
    await waitFor(() => expect(mocks.getDeliveryOverview).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("One gap requires review.")).toBeNull();
    await act(async () => reject());
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
    expect(screen.queryByText("One gap requires review.")).toBeNull();
    expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining("Postflight completed"), "success");
  });

  it("refuses an overview for a different project on initial load and retry", async () => {
    mocks.getDeliveryOverview.mockResolvedValue({ ...overview, projectId: "wrong-project" });
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toHaveTextContent("different project");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
    expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
  });


  it("never restores a cached overview on a quick revisit after a denied refresh", async () => {
    const delivery = await vi.importActual<typeof import("../lib/api/delivery")>("../lib/api/delivery");
    const reads: Array<[string, string]> = [];
    server.use(http.get("http://localhost:3000/v1/projects/project-1/delivery", ({ request }) => {
      reads.push([new URL(request.url).search, request.cache]);
      return reads.length === 1 ? HttpResponse.json({ data: overview, meta: null, error: null })
        : HttpResponse.json({ data: null, meta: null, error: { code: "source_revoked", message: "Access revoked" } }, { status: 409 });
    }));
    mocks.getDeliveryOverview.mockImplementation(delivery.getDeliveryOverview);
    const view = render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    await screen.findByText(overview.releaseTruth.summary);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("alert");
    view.unmount();
    render(<MemoryRouter><DeliveryPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
    expect(reads).toEqual([["", "no-store"], ["?refresh=true", "no-store"], ["", "no-store"]]);
  });


  it.each([
    { state: "withdrawn review", fresh: overview },
    { state: "missing run", fresh: { ...overview, recentAgentRuns: [] } },
    { state: "newer review", fresh: { ...overview, recentAgentRuns: [{ ...reviewed.recentAgentRuns[0],
      review: { ...reviewed.recentAgentRuns[0].review, summary: "Another review" } }] } },
  ])("drops Postflight findings after a successful refresh with a $state", async ({ fresh }) => {
    const { user } = await renderPack();
    mocks.getDeliveryOverview.mockResolvedValueOnce(fresh);
    await user.click(screen.getByRole("button", { name: "Run postflight" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
    expect(screen.queryByText("One gap requires review.")).toBeNull();
    expect(screen.queryByText(/Documentation not recorded/)).toBeNull();
  });

  it("does not start a native save when the task changes during the digest", async () => {
    const download = vi.fn();
    const { user, input } = await renderPack();
    let finish!: (value: ArrayBuffer) => void;
    const digest = vi.fn(() => new Promise<ArrayBuffer>(resolve => { finish = resolve; }));
    vi.stubGlobal("orchestra", { downloadPreflight: download });
    vi.stubGlobal("crypto", { subtle: { digest } });
    await user.click(screen.getByRole("button", { name: "Download Markdown" }));
    await waitFor(() => expect(digest).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: "Unrelated task" } });
    await act(async () => finish(new ArrayBuffer(32)));
    expect(screen.queryByText("Pack ID: pack-1")).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });

  it("drops the preview when the native save cannot reverify the pack", async () => {
    const download = vi.fn().mockResolvedValue({ ok: false, error: { code: "download_failed" } });
    if (!globalThis.crypto?.subtle) vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("orchestra", { downloadPreflight: download });
    const { user } = await renderPack();
    await user.click(screen.getByRole("button", { name: "Open generated context pack" }));
    expect(await screen.findByText(freshPack.bodyMarkdown)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Download Markdown" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be verified");
    expect(download).toHaveBeenCalledWith("project-1", "pack-1",
      createHash("sha256").update(freshPack.bodyMarkdown).digest("hex"));
    expect(screen.queryByText(freshPack.bodyMarkdown)).toBeNull();
    expect(screen.queryByText(overview.releaseTruth.summary)).toBeNull();
  });

});
