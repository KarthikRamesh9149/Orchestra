import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TruthInboxPage } from "./TruthInboxPage";
import { ApiError } from "../lib/api/client";

const mocks = vi.hoisted(() => ({ getTruthInbox: vi.fn(), actOnTruthInboxItem: vi.fn() }));
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({ activeProject: { id: "project-1", name: "Workspace", projectRole: "manager" } }) }));
vi.mock("../lib/api/truthInbox", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/api/truthInbox")>()), ...mocks }));

const activeItem = {
  id: "proposal:proposal-1",
  sourceType: "proposal",
  reviewDigest: "a".repeat(64),
  stateDigest: "c".repeat(64),
  reviewWording: ["Include Google login.", "Retain password login and account recovery."],
  sourceId: "proposal-1",
  category: "spec_drift",
  title: "Google login before launch",
  description: "A Teams request differs from the accepted login scope.",
  severity: "critical",
  confidence: 0.94,
  status: "active",
  sourceLabels: ["message"],
  evidence: [{ id: "message:message-1", source: "message", label: "Teams launch thread", excerpt: "Google login must ship before launch", occurredAt: "2026-08-23T00:00:00.000Z", openTarget: { targetType: "message", targetRef: { messageId: "message-1" } } }],
  limitations: ["Discussion evidence remains proposed until approval."],
  owner: null,
  clarification: null,
  deferredUntil: null,
  snoozedUntil: null,
  timelineEventRef: null,
  reviewProposalId: null,
  capabilities: {
    ask_socrates: true,
    assign_owner: true,
    request_clarification: true,
    create_review_item: false,
    accept: true,
    reject: true,
    defer: true,
    snooze: true,
    dismiss: false,
    promote_to_timeline: true
  },
  createdAt: "2026-08-23T00:00:00.000Z",
  updatedAt: "2026-08-23T00:00:00.000Z"
} as const;

function response(item = activeItem) {
  return {
    items: [item],
    members: [{ userId: "user-1", displayName: "Karthik", email: "k@example.com", projectRole: "manager", canApproveTruthChanges: true }],
    summary: { active: 1, critical: 1, awaitingDecision: 1, assignedToMe: 0 },
    countsByCategory: { spec_drift: 1 },
    countsByStatus: { active: 1 },
    sourceStates: { microsoft_teams: { state: "ready", label: "Microsoft Teams", detail: null } },
    page: { limit: 30, hasMore: false, nextCursor: null },
    generatedAt: "2026-08-23T00:00:00.000Z",
    cached: false,
    limitations: ["Evidence is not accepted truth."]
  };
}

describe("TruthInboxPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTruthInbox.mockResolvedValue(response());
    mocks.actOnTruthInboxItem.mockResolvedValue({ item: activeItem, outcome: null, action: "assign_owner" });
  });

  it.each([true,false])("separates accepted edits from earlier decisions and requires approval evidence (%s)", async verified => {
    const row = {...activeItem,status:"resolved",comparison:{status:"accepted",prior:"Original text",
      requested:"Replacement wording",acceptedWording:verified ? "Replacement wording" : null,
      decision:{id:"earlier",statement:"Earlier decision"}}};
    mocks.getTruthInbox.mockResolvedValueOnce({...response(),items:[row]});
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    expect(await screen.findByText("Replacement wording")).toBeVisible();
    expect(screen.getByText(verified ? "Accepted wording" : "Approval unverified")).toBeVisible();
    expect(Boolean(screen.queryByText("Accepted wording"))).toBe(verified);
    await userEvent.click(screen.getByText("Evidence & actions"));
    expect(screen.queryByRole("button",{name:"Accept change"})).toBeNull();
  });

  it("leads with the queue and preserves the evidence, approval and secondary controls", async () => {
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Truth Inbox" })).toBeVisible();
    expect(screen.getByText("Google login before launch")).toBeVisible();
    expect(screen.getByRole("link",{name:"Review change"})).toHaveAttribute("href","/truth-inbox/proposal%3Aproposal-1");
    await userEvent.click(screen.getByText("Queue coverage and safeguards"));
    await userEvent.click(screen.getByText("Evidence & actions"));
    expect(screen.getByText(/Only an authorized truth approver/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Ask Socrates" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Accept change" })).toBeVisible();
    await userEvent.click(screen.getByText("View evidence (1)"));
    expect(screen.getByText("Google login must ship before launch")).toBeVisible();
  });

  it("withdraws stale workflow details on an edit conflict and requires a fresh review", async () => {
    const user = userEvent.setup();
    mocks.actOnTruthInboxItem.mockRejectedValueOnce(new ApiError({
      status: 409, code: "truth_inbox_edit_conflict", message: "Sensitive note"
    }));
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button", { name: "Request clarification" }));
    await user.type(screen.getByRole("textbox"), "Outdated question");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/owner or clarification changed/i);
    expect(document.body.textContent).not.toMatch(/Sensitive note|Google login|Outdated question/);
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledExactlyOnceWith("project-1", activeItem.id, "request_clarification",
      { note: "Outdated question", reviewedDigest: activeItem.reviewDigest, stateDigest: activeItem.stateDigest });
    mocks.getTruthInbox.mockResolvedValueOnce({ ...response(), items: [{ ...activeItem, stateDigest: "d".repeat(64),
      clarification: { note: "Current question", requestedByUserId: "user-2", requestedAt: activeItem.updatedAt } }] });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(await screen.findByText("Evidence & actions"));
    expect(screen.getByText(/Current question/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Request clarification" }));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("clears a stale draft when only the state revision changes", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button", { name: "Request clarification" }));
    await user.type(screen.getByRole("textbox"), "Old draft");
    mocks.getTruthInbox.mockResolvedValueOnce({ ...response(), items: [{ ...activeItem, stateDigest: "d".repeat(64) }] });
    await user.click(screen.getByRole("button", { name: "Refresh review queue" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it("shows the server-confirmed owner without issuing a redundant Inbox reload", async () => {
    const assigned = { ...activeItem, owner: { userId: "user-1", displayName: "Karthik", email: "k@example.com" } };
    mocks.actOnTruthInboxItem.mockResolvedValue({ item: assigned, outcome: null, action: "assign_owner" });
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    const owner = await screen.findByRole("combobox", { name: "Owner for Google login before launch" });
    await user.selectOptions(owner, "user-1");
    await waitFor(() => expect(mocks.actOnTruthInboxItem).toHaveBeenCalledWith("project-1", activeItem.id, "assign_owner", { assignedUserId: "user-1", reviewedDigest: activeItem.reviewDigest, stateDigest: activeItem.stateDigest }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Owner for Google login before launch" })).toHaveValue("user-1"));
    expect(mocks.getTruthInbox).toHaveBeenCalledTimes(1);
  });

  it("refreshes owner counts if a lost confirmation was already applied", async () => {
    const assigned = { ...activeItem, stateDigest: "d".repeat(64),
      owner: { userId: "user-1", displayName: "Karthik", email: "k@example.com" } };
    mocks.actOnTruthInboxItem.mockResolvedValue({ item: assigned, outcome: null, action: "assign_owner", replayed: true });
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    mocks.getTruthInbox.mockResolvedValueOnce({ ...response(), items: [assigned], summary: { ...response().summary, assignedToMe: 1 } });
    await user.selectOptions(screen.getByRole("combobox", { name: "Owner for Google login before launch" }), "user-1");
    await waitFor(() => expect(mocks.getTruthInbox).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: /Assigned to me/ })).toHaveTextContent("1");
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledTimes(1);
  });

  it("starts on review wording, returns to the correct trigger and never acts on cancellation", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    const accept = screen.getByRole("button", { name: "Accept change" });
    const reject = screen.getByRole("button", { name: "Reject change" });
    expect(accept).toHaveAttribute("aria-expanded", "false");
    accept.focus();
    await user.keyboard("{Enter}");
    const panel = screen.getByRole("group", { name: "accept confirmation" });
    expect(panel).toHaveFocus();
    expect(panel).toHaveAccessibleDescription(activeItem.reviewWording.join(" "));
    expect(accept).toHaveAttribute("aria-controls", panel.id);
    expect(accept).toHaveAttribute("aria-expanded", "true");
    expect(reject).toHaveAttribute("aria-expanded", "false");
    await user.tab();
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(accept).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(panel).not.toBeInTheDocument();
    expect(accept).not.toHaveAttribute("aria-controls");
    await user.tab();
    expect(reject).toHaveFocus();
    await user.keyboard("{Enter}{Escape}");
    expect(reject).toHaveFocus();
    expect(reject).toHaveAttribute("aria-expanded", "false");
    await user.keyboard("{Enter}");
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(reject).toHaveFocus();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it.each([true, false])("returns to the next row or the empty queue after a confirmed reload (next=%s)", async next => {
    const user = userEvent.setup();
    const sibling = { ...activeItem, id: "proposal:second", title: "Next change" };
    const remaining = next ? [sibling] : [];
    mocks.getTruthInbox.mockResolvedValueOnce({ ...response(), items: [activeItem, ...remaining] })
      .mockResolvedValueOnce({ ...response(), items: remaining });
    mocks.actOnTruthInboxItem.mockResolvedValueOnce({ item: null, action: "accept", outcome: { proposal: { status: "accepted" } } });
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    const row = within((await screen.findByRole("link", { name: activeItem.title })).closest("article")!);
    await user.click(row.getByText("Evidence & actions"));
    await user.click(row.getByRole("button", { name: "Accept change" }));
    await user.click(row.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByText(activeItem.title)).toBeNull());
    const target = next ? screen.getByRole("link", { name: sibling.title }) : screen.getByText(/Nothing currently matches/);
    expect(target).toHaveFocus();
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledExactlyOnceWith("project-1", activeItem.id, "accept", { reviewedDigest: activeItem.reviewDigest });
  });

  it("announces an empty queue when a deferral removes the last row without a reload", async () => {
    mocks.actOnTruthInboxItem.mockResolvedValueOnce({ item: { ...activeItem, status: "deferred" }, action: "defer" });
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button", { name: "Defer" }));
    expect(screen.getByRole("group", { name: "defer confirmation" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText(/Nothing currently matches/)).toHaveFocus();
    expect(mocks.getTruthInbox).toHaveBeenCalledTimes(1);
  });

  it("requires explicit confirmation before accepting truth", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(await screen.findByRole("button", { name: "Accept change" }));
    expect(screen.getByText("Confirm this evidence-backed change as accepted truth?")).toBeVisible();
    for (const line of activeItem.reviewWording) expect(screen.getByText(line)).toBeVisible();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mocks.actOnTruthInboxItem).toHaveBeenCalledWith("project-1", activeItem.id, "accept", { reviewedDigest: activeItem.reviewDigest }));
    expect(screen.getByRole("link", { name: activeItem.title })).toHaveFocus();
  });

  it.each(["refresh", "pagination", "decision"])("clears the entire populated queue after a denied %s and allows a fresh retry", async operation => {
    mocks.getTruthInbox.mockResolvedValueOnce({...response(), page:{limit:30,hasMore:true,nextCursor:"next"}});
    const denied = new ApiError({status:403,code:"access_denied",message:"Do not echo private details"});
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByText("View evidence (1)"));
    await user.click(screen.getByRole("button", {name:"Accept change"}));
    expect(screen.getByText(activeItem.evidence[0].excerpt)).toBeVisible();
    if (operation === "decision") mocks.actOnTruthInboxItem.mockRejectedValueOnce(denied);
    else mocks.getTruthInbox.mockRejectedValueOnce(denied);
    await user.click(screen.getByRole("button",{name:operation === "refresh" ? "Refresh review queue" : operation === "pagination" ? "Load more" : "Confirm"}));
    expect(await screen.findByRole("alert")).not.toHaveTextContent(denied.message);
    if (operation === "decision") expect(screen.getByRole("alert")).toHaveFocus();
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Retain password|Confirm this/);
    expect(screen.queryByRole("button",{name:"Confirm"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Load more"})).not.toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"Try again"}));
    expect(await screen.findByText(activeItem.title)).toBeVisible();
    expect(screen.queryByRole("button",{name:"Confirm"})).not.toBeInTheDocument();
  });

  it.each(["capability","digest","wording"])("cancels approval when a refresh changes the %s", async changed => {
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button",{name:"Accept change"}));
    const next = {...activeItem, title:"Revised wording",
      ...changed === "capability" ? {capabilities:{...activeItem.capabilities,accept:false}} :
        changed === "digest" ? {reviewDigest:"b".repeat(64)} : {reviewWording:["Different terms"]}};
    mocks.getTruthInbox.mockResolvedValueOnce({...response(),items:[next]});
    await user.click(screen.getByRole("button",{name:"Refresh review queue"}));
    expect(await screen.findByText(next.title)).toBeVisible();
    expect(screen.queryByRole("button",{name:"Confirm"})).not.toBeInTheDocument();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it("never permits approval or rejection without a complete revision", async () => {
    mocks.getTruthInbox.mockResolvedValueOnce({...response(),items:[{...activeItem,reviewDigest:undefined}]});
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await userEvent.click(await screen.findByText("Evidence & actions"));
    expect(screen.queryByRole("button",{name:"Accept change"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Reject change"})).not.toBeInTheDocument();
    expect(screen.getByText(/full proposal/i)).toBeVisible();
  });

  it("ignores an obsolete queue read even after a filter round trip and a later denial", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    expect(await screen.findByText(activeItem.title)).toBeVisible();
    let resolve!: (value: ReturnType<typeof response>) => void;
    const stale = new Promise<ReturnType<typeof response>>(done => {resolve=done;});
    mocks.getTruthInbox.mockReturnValueOnce(stale)
      .mockResolvedValueOnce({...response(),items:[]})
      .mockRejectedValueOnce(new ApiError({status:403,code:"access_denied",message:"Private item"}));
    await user.click(screen.getByRole("button",{name:"Refresh review queue"}));
    const signal = mocks.getTruthInbox.mock.calls[1][2] as AbortSignal;
    await user.click(screen.getByRole("button",{name:/Resolved/}));
    await screen.findByText(/Nothing currently matches/);
    expect(signal.aborted).toBe(true);
    await user.click(screen.getByRole("button",{name:/Needs review/}));
    await screen.findByRole("alert");
    await act(async () => {resolve(response());await stale;});
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Private item/);
    expect(screen.getByRole("button",{name:"Try again"})).toBeVisible();
  });

  it("keeps a typed clarification on an ordinary failed send, and drops it on a stale proposal response", async () => {
    const user = userEvent.setup();
    let fail!: (error: ApiError) => void;
    mocks.actOnTruthInboxItem.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
      .mockRejectedValueOnce(new ApiError({status:409,code:"proposal_state_changed",message:"Stale proposal"}));
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button",{name:"Request clarification"}));
    const field = screen.getByRole("textbox");
    expect(field).toHaveFocus();
    await user.type(field,"Does mobile login change?");
    const panel = screen.getByRole("group", { name: "clarification confirmation" });
    const confirm = within(panel).getByRole("button", { name: "Confirm" });
    await user.keyboard("{Tab}{Enter}");
    expect(confirm).toBeDisabled();
    // Model the document focus Chromium gives a newly disabled button in jsdom.
    field.focus();
    field.blur();
    await act(async () => { fail(new ApiError({ status: 503, code: "unavailable", message: "Temporary failure" })); });
    const alert = within(panel).getByRole("alert");
    expect(alert).toHaveFocus();
    expect(panel).toHaveAccessibleDescription(/Include Google login.*Temporary failure/);
    expect(confirm).toHaveAccessibleDescription("Temporary failure");
    expect(field).toHaveValue("Does mobile login change?");
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledTimes(1);
    await user.keyboard("{Tab}{Enter}");
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("alert")).toHaveTextContent(/changed/);
    expect(field).not.toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"Try again"}));
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button",{name:"Request clarification"}));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("clears a draft after a same-clock signal replacement", async () => {
    const signal = { ...activeItem, id: "suggestion:s", sourceType: "suggestion", sourceId: "s",
      sourceFingerprint: "7".repeat(64), reviewDigest: undefined, reviewWording: undefined };
    mocks.getTruthInbox.mockResolvedValueOnce({ ...response(), items: [signal] })
      .mockResolvedValueOnce({ ...response(), items: [{ ...signal, sourceFingerprint: "8".repeat(64), title: "Revised signal" }] });
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button", { name: "Request clarification" }));
    await user.type(screen.getByRole("textbox"), "Withdrawn note");
    await user.click(screen.getByRole("button", { name: "Refresh review queue" }));
    expect(await screen.findByText("Revised signal")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it("withdraws a mutation response with the right item id but an unexpected revision", async () => {
    mocks.actOnTruthInboxItem.mockResolvedValueOnce({
      item: { ...activeItem, reviewDigest: "d".repeat(64), title: "Unreviewed content" }, action: "defer"
    });
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button", { name: "Defer" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This item has changed");
    expect(document.body.textContent).not.toMatch(/Google login|Unreviewed content/);
  });

  it("omits an empty optional dismissal note for a non-proposal", async () => {
    const signal = {...activeItem,id:"suggestion:signal-1",sourceType:"suggestion",sourceFingerprint:"7".repeat(64),reviewDigest:undefined,reviewWording:undefined,
      capabilities:{...activeItem.capabilities,dismiss:true,accept:false,reject:false}};
    mocks.getTruthInbox.mockResolvedValueOnce({...response(),items:[signal]});
    mocks.actOnTruthInboxItem.mockResolvedValueOnce({item:null,outcome:null,action:"dismiss"});
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(screen.getByRole("button",{name:"Dismiss"}));
    await user.type(screen.getByPlaceholderText("Optional reason…"),"   ");
    await user.click(screen.getByRole("button",{name:"Confirm"}));
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledWith("project-1",signal.id,"dismiss",{reviewedDigest:signal.sourceFingerprint});
  });

  it("keeps the item visible and reports a failed mutation honestly", async () => {
    mocks.actOnTruthInboxItem.mockRejectedValue(new Error("Truth approver required"));
    const user = userEvent.setup();
    render(<MemoryRouter><TruthInboxPage /></MemoryRouter>);
    await user.click(await screen.findByText("Evidence & actions"));
    await user.click(await screen.findByRole("button", { name: "Reject change" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Truth approver required");
    expect(screen.getByText("Google login before launch")).toBeVisible();
    expect(mocks.getTruthInbox).toHaveBeenCalledTimes(1);
  });
});
