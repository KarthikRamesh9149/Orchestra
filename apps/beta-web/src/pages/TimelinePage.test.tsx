import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEvent } from "../lib/types/timeline";
import { TimelinePage } from "./TimelinePage";

const mocks = vi.hoisted(() => ({
  getProjectTimeline: vi.fn(),
  createProjectTimelineEvent: vi.fn(),
  acceptTimelineProposal: vi.fn(),
  rejectTimelineProposal: vi.fn(),
}));

vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ activeProject: { id: "project-1", name: "Workspace" } }),
}));
vi.mock("../lib/api/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api/timeline")>();
  return { ...actual, ...mocks };
});

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const providerEvent: TimelineEvent = {
  id: "clickup:task-1",
  title: "Release task",
  description: "ClickUp acceptance evidence",
  source: "clickup",
  sourceRef: "11111111-1111-4111-8111-111111111111",
  author: { name: "ClickUp", initials: "CL", color: "#7B68EE" },
  timestamp: "2026-08-20T00:00:00.000Z",
  tier: "milestone",
  type: "change",
  status: "approved",
  metadataSummary: null,
};
const driveEvent: TimelineEvent = {
  ...providerEvent,
  id: "drive:file-1",
  title: "Product brief",
  source: "google_drive",
  sourceRef: "file-1",
};
const pendingEvent: TimelineEvent = {
  ...providerEvent,
  id: "proposal:proposal-1",
  title: "Approve login copy",
  source: "approval",
  status: "pending",
  proposalId: "proposal-1",
};

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}{location.search}</output>;
}

describe("[FIX-21] Timeline authoritative interactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProjectTimeline.mockResolvedValue([providerEvent, driveEvent]);
  });

  it.each([
    ["event=event-id","project_event",{eventId:"event-id"}],
    ["decision=decision-id","decision_record",{decisionRecordId:"decision-id"}],
  ] as const)("focuses the exact server target for %s even for an atomic timeline item", async (query, targetType, targetRef) => {
    mocks.getProjectTimeline.mockResolvedValue([{...providerEvent, id:"manual:row",tier:"atomic",openTarget:{targetType,targetRef}}]);
    render(<MemoryRouter initialEntries={["/timeline?" + query]}><TimelinePage /></MemoryRouter>);
    await screen.findByText("Release task");
    await waitFor(() => expect(document.getElementById("event-manual:row")).toHaveFocus());
  });

  it("never highlights a different decision when the requested id is absent", async () => {
    mocks.getProjectTimeline.mockResolvedValue([{...providerEvent, openTarget:{targetType:"decision_record",targetRef:{decisionRecordId:"other"}}}]);
    render(<MemoryRouter initialEntries={["/timeline?decision=missing"]}><TimelinePage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText(/linked decision is unavailable/)).toHaveFocus());
  });

  it("supports keyboard selection, dismissal and Tab out of the source menu", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/timeline?source=clickup"]}><TimelinePage /><LocationProbe />
      <button type="button">End of page</button></MemoryRouter>);
    await screen.findByText("Release task");
    const trigger = screen.getByRole("button", {name:"ClickUp"});
    trigger.focus();
    await user.keyboard("{Enter}");
    const selected = screen.getByRole("menuitemradio", {name:"ClickUp"});
    const lastOption = () => {
      const rows = screen.getAllByRole("menuitemradio");
      return rows[rows.length - 1];
    };
    expect(selected).toHaveFocus();
    expect(selected).toHaveAttribute("aria-checked","true");
    expect(trigger).toHaveAttribute("aria-controls", screen.getByRole("menu").id);
    await user.keyboard("{Home}");
    expect(screen.getByRole("menuitemradio", {name:"All Sources"})).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(lastOption()).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemradio", {name:"All Sources"})).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
    await user.keyboard("{ArrowDown}g");
    expect(screen.getByRole("menuitemradio", {name:"Google Drive"})).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAccessibleName("Google Drive");
    expect(screen.getByLabelText("Current route")).toHaveTextContent("source=google_drive");
    await user.keyboard("{ArrowUp}{End}");
    expect(lastOption()).toHaveFocus();
    await user.tab();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).not.toHaveFocus();
    expect(document.body).not.toHaveFocus();
    await user.click(trigger);
    await user.tab({shift:true});
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("derives source filters from backend events, hides raw UUIDs, and preserves deep links", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/timeline?source=clickup&event=clickup%3Atask-1"]}><TimelinePage /><LocationProbe /></MemoryRouter>);

    expect(screen.getByRole("heading", { name: "Decision log", level: 1 })).toBeVisible();
    expect(await screen.findByText("Release task")).toBeInTheDocument();
    expect(screen.queryByText(providerEvent.sourceRef)).not.toBeInTheDocument();
    expect(screen.queryByText(/demo/i)).not.toBeInTheDocument();
    expect(screen.getByText("Linked event highlighted.")).toBeVisible();
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/timeline?source=clickup&event=clickup%3Atask-1");

    await user.click(screen.getByRole("button", { name: "ClickUp" }));
    await waitFor(() => expect(screen.getByRole("menuitemradio", { name: "Google Drive" })).toBeVisible());
    expect(screen.queryByRole("menuitemradio", { name: "Slack" })).not.toBeInTheDocument();
  });

  it("keeps the add dialog open on rejection and submits manual provenance only", async () => {
    mocks.createProjectTimelineEvent.mockRejectedValueOnce(new Error("Manager access required"));
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/timeline"]}><TimelinePage /></MemoryRouter>);
    await screen.findByText("Release task");

    await user.click(screen.getByRole("button", { name: "Add Event" }));
    await waitFor(() => expect(screen.getByText("Provider evidence is created only by connector sync.")).toBeVisible());
    expect(screen.queryByRole("combobox", { name: /source/i })).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("Event title"), "Manual release checkpoint");
    await user.click(screen.getByRole("button", { name: "+ Add to timeline" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Manager access required");
    expect(screen.getByPlaceholderText("Event title")).toBeVisible();
    expect(mocks.createProjectTimelineEvent).toHaveBeenCalledWith("project-1", expect.objectContaining({ source: "manual" }));
  });

  it("waits for create and authoritative reload before closing", async () => {
    let resolveCreate!: (value: TimelineEvent) => void;
    mocks.createProjectTimelineEvent.mockReturnValue(new Promise<TimelineEvent>((resolve) => { resolveCreate = resolve; }));
    mocks.getProjectTimeline.mockResolvedValueOnce([providerEvent]).mockResolvedValueOnce([
      providerEvent,
      { ...providerEvent, id: "manual:event-1", title: "Manual release checkpoint", source: "manual", sourceRef: "", metadataSummary: "Manual event" },
    ]);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/timeline"]}><TimelinePage /></MemoryRouter>);
    await screen.findByText("Release task");
    await user.click(screen.getByRole("button", { name: "Add Event" }));
    await user.type(screen.getByPlaceholderText("Event title"), "Manual release checkpoint");
    await user.click(screen.getByRole("button", { name: "+ Add to timeline" }));

    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    resolveCreate({ ...providerEvent, id: "manual:event-1", title: "Manual release checkpoint", source: "manual" });
    await waitFor(() => expect(screen.queryByPlaceholderText("Event title")).not.toBeInTheDocument());
    expect(mocks.getProjectTimeline).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Manual release checkpoint")).toBeVisible();
  });

  it("requires review of the exact packet before any decision and retains the timeline event", async () => {
    mocks.getProjectTimeline.mockResolvedValue([pendingEvent]);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/timeline"]}><TimelinePage /><LocationProbe /></MemoryRouter>);
    const link = await screen.findByRole("link", { name: "Review proposal" });
    expect(link).toHaveAttribute("href", "/truth-inbox/proposal%3Aproposal-1");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    await user.click(link);
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/truth-inbox/proposal%3Aproposal-1");
    expect(mocks.acceptTimelineProposal).not.toHaveBeenCalled();
    expect(mocks.rejectTimelineProposal).not.toHaveBeenCalled();
    expect(screen.getByText("Approve login copy")).toBeVisible();
    expect(mocks.getProjectTimeline).toHaveBeenCalledTimes(1);
  });
});
