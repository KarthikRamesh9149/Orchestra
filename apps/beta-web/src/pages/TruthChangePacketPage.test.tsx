import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TruthChangePacketPage } from "./TruthChangePacketPage";
import { ApiError } from "../lib/api/client";

const mocks = vi.hoisted(() => ({ getTruthChangePacket: vi.fn(), actOnTruthInboxItem: vi.fn(), getDecisionDeliveryTrace: vi.fn(), issueDecisionReceipt: vi.fn() }));
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({ activeProject: { id: "project-1", name: "Workspace", projectRole: "manager" } }) }));
vi.mock("../lib/api/truthInbox", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/api/truthInbox")>()), ...mocks }));
vi.mock("../lib/api/delivery", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/api/delivery")>()), getDecisionDeliveryTrace: mocks.getDecisionDeliveryTrace, issueDecisionReceipt: mocks.issueDecisionReceipt }));

const item = {
  id: "proposal:proposal-1",
  sourceType: "proposal",
  reviewDigest: "a".repeat(64),
  stateDigest: "c".repeat(64),
  reviewWording: ["Authentication: Google login is required", "Preserve password login and existing recovery."],
  sourceId: "proposal-1",
  category: "spec_drift",
  title: "Google login before launch",
  description: "New communication may change accepted authentication scope.",
  severity: "critical",
  confidence: 0.94,
  status: "active",
  sourceLabels: ["microsoft_teams"],
  evidence: [],
  limitations: [],
  owner: { userId: "user-1", displayName: "Karthik", email: "k@example.com" },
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
};

const approvedItem = { ...item, comparison: { status:"accepted", prior:null, requested:item.reviewWording[0],
  acceptedWording:item.reviewWording.join("\n"), decision:null } };

function packet(overrides: Record<string, unknown> = {}) {
  return {
    id: "packet:proposal-1",
    projectId: "project-1",
    item,
    packetKind: "proposed_change",
    readiness: "decision_ready",
    newEvidence: [{
      id: "message-1",
      source: "microsoft_teams",
      label: "Launch scope · Client",
      excerpt: "Google login must be included before launch.",
      occurredAt: "2026-08-23T00:00:00.000Z",
      openTarget: { targetType: "message", targetRef: { messageId: "message-1", threadId: "thread-1", providerPermalink: "https://teams.example/message" } }
    }],
    currentAcceptedTruth: [{
      id: "node-1",
      type: "brain_node",
      label: "Authentication",
      detail: "Email and password login.",
      status: "accepted_flow",
      authority: "accepted_truth",
      openTarget: null
    }],
    recordedPriorUnderstanding: ["Authentication: Email and password only"],
    proposedChange: {
      proposalId: "proposal-1",
      proposalType: "requirement_change",
      status: "needs_review",
      title: "Google login before launch",
      summary: "Add Google login before launch.",
      statements: ["Authentication: Google login is required"]
    },
    potentialConflict: {
      summary: "The recorded prior and proposed understandings differ.",
      basis: ["A prior understanding and a proposed understanding are recorded."],
      interpretationOnly: true
    },
    affected: {
      productAreas: [{ id: "node-1", type: "brain_node", label: "Authentication", detail: "Email and password login.", status: "accepted_flow", authority: "accepted_truth", openTarget: null }],
      engineering: ["Engineering impact: high"],
      owners: [{ userId: "user-1", displayName: "Karthik", email: "k@example.com", source: "truth_inbox_assignment" }]
    },
    impactMap: {
      proposalId: "proposal-1",
      status: "partial",
      groups: [
        { key: "product_brain", label: "Product Brain", coverage: "mapped", items: [{ id: "impact-node-1", group: "product_brain", label: "Authentication", detail: "Email login flow.", status: "accepted flow", relationship: { kind: "direct_proposal_link", label: "Direct proposal link", reason: "The proposal explicitly links this Product Brain node." }, confidence: "verified", openTarget: { targetType: "product_brain", targetRef: { brainNodeId: "node-1" } } }] },
        { key: "requirements", label: "Requirements & constraints", coverage: "not_recorded", items: [] },
        { key: "live_doc", label: "Live Doc", coverage: "mapped", items: [{ id: "impact-live-1", group: "live_doc", label: "Authentication", detail: "Add Google sign-in.", status: "pending", relationship: { kind: "direct_proposal_link", label: "Direct proposal link", reason: "This Live Doc draft is explicitly linked to the proposal." }, confidence: "verified", openTarget: { targetType: "live_doc_section", targetRef: { sectionKey: "authentication" } } }] },
        { key: "source_documents", label: "Source documents", coverage: "mapped", items: [{ id: "impact-doc-1", group: "source_documents", label: "Launch PRD · Authentication", detail: "Email login is current scope.", status: "current version", relationship: { kind: "direct_proposal_link", label: "Direct proposal link", reason: "The proposal explicitly links this document section." }, confidence: "verified", openTarget: { targetType: "document_section", targetRef: { documentId: "doc-1", anchorId: "authentication" } } }] },
        { key: "previous_decisions", label: "Previous decisions", coverage: "not_recorded", items: [] },
        { key: "owners", label: "Responsible people", coverage: "mapped", items: [{ id: "impact-owner-1", group: "owners", label: "Karthik", detail: "k@example.com", status: "assigned", relationship: { kind: "direct_proposal_link", label: "Direct proposal link", reason: "This person is assigned to the Inbox item." }, confidence: "verified", openTarget: null }] },
        { key: "repositories", label: "Repositories", coverage: "not_recorded", items: [] },
        { key: "files_modules", label: "Files & modules", coverage: "not_recorded", items: [] },
        { key: "pull_requests", label: "Pull requests", coverage: "not_recorded", items: [] },
        { key: "tests", label: "Tests & checks", coverage: "not_recorded", items: [] },
        { key: "context_packs", label: "Agent context packs", coverage: "not_recorded", items: [] },
        { key: "agent_files", label: "Agent files", coverage: "not_recorded", items: [] },
        { key: "client_commitments", label: "Client commitments", coverage: "mapped", items: [{ id: "impact-client-1", group: "client_commitments", label: "Recorded client-expectation impact", detail: "Launch commitment may change.", status: "proposal record", relationship: { kind: "recorded_impact", label: "Recorded impact", reason: "This is recorded impact, not proof of client approval." }, confidence: "recorded", openTarget: null }] }
      ],
      summary: { mappedGroups: 5, totalGroups: 13, mappedItems: 5, verifiedItems: 4, recordedItems: 1 },
      generatedAt: "2026-08-23T00:00:00.000Z",
      limitations: ["Title similarity and unreviewed semantic guesses are deliberately excluded."]
    },
    confidence: { score: 0.94, label: "high", basis: ["1 source evidence record", "1 linked accepted-truth record"] },
    decision: { required: true, options: ["accept", "reject", "request_clarification", "defer"], blockers: [] },
    boundaries: [
      { stage: "evidence", state: "present", label: "Evidence", detail: "1 source record" },
      { stage: "interpretation", state: "present", label: "Interpretation", detail: "Workflow interpretation" },
      { stage: "proposed_change", state: "pending", label: "Proposed change", detail: "Awaiting a human decision" },
      { stage: "accepted_truth", state: "unchanged", label: "Accepted truth", detail: "1 linked record; unchanged" }
    ],
    generatedAt: "2026-08-23T00:00:00.000Z",
    limitations: ["Opening this packet never updates Product Brain or LiveDoc."],
    ...overrides
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/truth-inbox/proposal%3Aproposal-1"]}>
      <Routes>
        <Route path="/truth-inbox/:itemId" element={<TruthChangePacketPage />} />
        <Route path="/truth-inbox" element={<p>Inbox destination</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe("TruthChangePacketPage", () => {
  it.each([
    ["accepted", "review_only", "Accepted"],
    ["rejected", "review_only", "Rejected"],
    ["needs_review", "review_only", "Pending"],
    ["needs_review", "decision_ready", "Pending"],
  ])("heads a %s packet with its stored decision state (%s)", async (status, readiness, label) => {
    mocks.getTruthChangePacket.mockResolvedValue(packet({
      item: status === "accepted" ? approvedItem : item,
      proposedChange: { ...packet().proposedChange, status },
      readiness,
    }));
    const first = renderPage();
    for (const view of ["initial", "reopened"]) {
      if (view === "reopened") renderPage();
      const statusRegion = await screen.findByRole("group", { name: "Packet status" });
      expect(statusRegion).toHaveTextContent(label);
      expect(statusRegion).not.toHaveTextContent(/proposed change/i);
      if (view === "initial") first.unmount();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTruthChangePacket.mockResolvedValue(packet());
    mocks.actOnTruthInboxItem.mockResolvedValue({ item: null, outcome: { proposal: { status: "accepted" } }, action: "accept" });
    mocks.getDecisionDeliveryTrace.mockResolvedValue({
      id: "trace:proposal-1", projectId: "project-1", proposalId: "proposal-1", decisionRecordId: null, evidenceRestricted:false,
      title: "Google login before launch", status: "awaiting_decision", completedSteps: 2, applicableSteps: 10,
      receiptEligible: false, receiptBlockers: ["Human approved: Accept or reject the proposal through the Truth Inbox."], receipt: null,
      steps: [{ key: "change_proposed", label: "Change proposed", status: "complete", owner: null, occurredAt: "2026-08-23T00:00:00.000Z", detail: "Proposal recorded.", evidence: [], remainingGap: null }],
      generatedAt: "2026-08-23T00:00:00.000Z", limitations: ["The trace never updates accepted truth by itself."]
    });
    mocks.issueDecisionReceipt.mockResolvedValue(null);
  });

  it("renders the evidence-to-truth boundary and exact packet content", async () => {
    renderPage();
    const coverage = await screen.findByLabelText("Evidence coverage");
    expect(coverage).toHaveTextContent("1 source evidence record · 1 linked accepted-truth record");
    expect(screen.queryByText(/Confidence:\s*94%/i)).toBeNull();
    expect(await screen.findByRole("heading", { name: "Google login before launch" })).toBeVisible();
    await userEvent.click(screen.getByText("Decision history & interpretation"));
    await userEvent.click(screen.getByText("Impact & affected areas"));
    await userEvent.click(screen.getByText("Recorded prior understanding"));
    expect(screen.getByText("Evidence", { exact: true })).toBeVisible();
    expect(screen.getAllByText("Accepted truth", { exact: true }).length).toBeGreaterThan(0);
    expect(screen.getByText("Google login must be included before launch.")).toBeVisible();
    expect(screen.getByText("Authentication: Email and password only")).toBeVisible();
    expect(screen.getByText("Authentication: Google login is required")).toBeVisible();
    expect(screen.getByText("Interpretation only")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Change Impact Map" })).toBeVisible();
    expect(screen.getByText("5/13")).toBeVisible();
    expect(screen.getByText("Recorded client-expectation impact")).toBeVisible();
    expect(screen.getByRole("link", { name: /Open provider message/ })).toHaveAttribute("href", "https://teams.example/message");
  });

  it("associates each trigger with its review and restores focus on Cancel or Escape", async () => {
    const user = userEvent.setup();
    renderPage();
    const accept = await screen.findByRole("button", { name: "Accept change" });
    const reject = screen.getByRole("button", { name: "Reject change" });
    accept.focus();
    await user.keyboard("{Enter}");
    const panel = screen.getByRole("group", { name: "Accept change confirmation" });
    expect(panel).toHaveFocus();
    expect(panel).toHaveAccessibleDescription(item.reviewWording.join(" "));
    expect(accept).toHaveAttribute("aria-controls", panel.id);
    expect(accept).toHaveAttribute("aria-expanded", "true");
    await user.tab();
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(accept).toHaveFocus();
    expect(accept).toHaveAttribute("aria-expanded", "false");
    expect(accept).not.toHaveAttribute("aria-controls");
    await user.tab();
    expect(reject).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("group", { name: "Reject change confirmation" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(reject).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    await user.click(accept);
    await user.click(reject);
    expect(accept).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("group", { name: "Reject change confirmation" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(reject).toHaveFocus();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it.each(["lost", "in note"])("keeps the packet draft after a delayed 503 with focus %s", async focus => {
    const user = userEvent.setup();
    let fail!: (error: ApiError) => void;
    mocks.actOnTruthInboxItem.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    renderPage();
    const trigger = await screen.findByRole("button", { name: "Request clarification" });
    await user.click(trigger);
    const panel = screen.getByRole("group", { name: "Request clarification confirmation" });
    const field = within(panel).getByRole("textbox");
    await user.type(field, "Which devices are included?");
    await user.keyboard("{Tab}{Enter}");
    expect(within(panel).getByRole("button", { name: "Saving…" })).toBeDisabled();
    field.focus();
    if (focus === "lost") field.blur();
    await act(async () => { fail(new ApiError({ status: 503, code: "unavailable", message: "Please retry." })); });
    const alert = within(panel).getByRole("alert");
    expect(focus === "lost" ? alert : field).toHaveFocus();
    expect(field).toHaveValue("Which devices are included?");
    expect(panel).toHaveAccessibleDescription(/Google login.*Please retry/);
    expect(within(panel).getByRole("button", { name: "Confirm" })).toHaveAccessibleDescription("Please retry.");
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(alert).not.toBeInTheDocument();
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledTimes(1);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("requires explicit confirmation and delegates acceptance to the backend", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Accept change" }));
    expect(screen.getByText("Confirm this evidence-backed proposal as accepted truth?")).toBeVisible();
    expect(screen.getByText(item.reviewWording[1])).toBeVisible();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
    mocks.getTruthChangePacket.mockResolvedValue(packet({ item:approvedItem, proposedChange:{ ...packet().proposedChange!,status:"accepted" }, decision:{required:false,options:[],blockers:[]} }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mocks.actOnTruthInboxItem).toHaveBeenCalledWith("project-1", item.id, "accept", { reviewedDigest:item.reviewDigest }));
    await waitFor(()=>expect(screen.getByRole("group",{name:"Packet status"})).toHaveTextContent("Accepted"));
    expect(screen.getByRole("group", { name: "Packet status" })).toHaveFocus();
    expect(screen.getByRole("group", { name: "Packet status" })).toHaveAccessibleDescription("Accepted");
    expect(screen.queryByRole("button",{name:"Accept change"})).not.toBeInTheDocument();
  });

  it.each([401,403,404,409])("clears the packet and confirmation on decision failure %s, without replaying the write", async status => {
    const user = userEvent.setup();
    mocks.actOnTruthInboxItem.mockRejectedValueOnce(new ApiError({status,code:status===409?"proposal_state_changed":"access_denied",message:"Sensitive refusal"}));
    renderPage();
    await user.click(await screen.findByRole("button",{name:"Reject change"}));
    await user.click(screen.getByRole("button",{name:"Confirm"}));
    const alert = await screen.findByRole("alert");
    expect(alert).not.toHaveTextContent("Sensitive refusal");
    expect(alert).toHaveFocus();
    if (status===409) expect(alert).toHaveTextContent(/changed/i);
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Preserve password|Reject this/);
    await user.click(screen.getByRole("button",{name:"Try again"}));
    expect(await screen.findByRole("button",{name:"Reject change"})).toBeVisible();
    expect(screen.queryByRole("button",{name:"Confirm"})).not.toBeInTheDocument();
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledExactlyOnceWith("project-1",item.id,"reject",{reviewedDigest:item.reviewDigest});
  });

  it("discards a reply from a different revision before updating the packet", async () => {
    const user = userEvent.setup();
    mocks.actOnTruthInboxItem.mockResolvedValueOnce({
      action: "defer", item: { ...item, title: "Unexpected revision", reviewDigest: "f".repeat(64) }
    });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Defer" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This item has changed");
    expect(document.body.textContent).not.toMatch(/Google login|Unexpected revision/);
    expect(mocks.getTruthChangePacket).toHaveBeenCalledTimes(1);
  });

  it("clears an open confirmation when retrying history gets a packet with reduced capabilities", async () => {
    const user = userEvent.setup();
    mocks.getDecisionDeliveryTrace.mockRejectedValueOnce(new Error("Retry history"));
    renderPage();
    await user.click(await screen.findByRole("button",{name:"Accept change"}));
    await user.click(screen.getByText("Decision-to-delivery trace & receipt"));
    mocks.getTruthChangePacket.mockResolvedValueOnce(packet({item:{...item,capabilities:{...item.capabilities,accept:false}}}));
    await user.click(await screen.findByRole("button",{name:"Retry trace"}));
    expect(await screen.findByRole("button",{name:"Reject change"})).toBeVisible();
    expect(screen.queryByRole("button",{name:"Accept change"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Confirm"})).not.toBeInTheDocument();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it("withdraws a packet when the delivery trace loses project access", async () => {
    mocks.getDecisionDeliveryTrace.mockRejectedValueOnce(new ApiError({status:403,code:"access_denied",message:"Restricted provider"}));
    renderPage();
    expect(await screen.findByRole("button",{name:"Try again"})).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Restricted provider|Google login|Karthik/);
  });

  it("cannot start approval while a late trace denial is pending", async () => {
    let deny!: (error: ApiError) => void;
    const trace = new Promise((_,reject)=>{deny=reject;});
    mocks.getDecisionDeliveryTrace.mockReturnValueOnce(trace);
    renderPage();
    await waitFor(()=>expect(mocks.getDecisionDeliveryTrace).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button",{name:"Accept change"})).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Google login|Karthik/);
    await act(async ()=>{deny(new ApiError({status:403,code:"access_denied",message:"Private trace"}));});
    expect(await screen.findByRole("button",{name:"Try again"})).toBeVisible();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
    expect(mocks.getTruthChangePacket).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toMatch(/Private trace|Google login|Karthik/);
  });

  it("ignores a late accepted write after leaving its packet", async () => {
    let finish!: (result: unknown) => void;
    const decision = new Promise(resolve=>{finish=resolve;});
    mocks.actOnTruthInboxItem.mockReturnValueOnce(decision);
    const view=renderPage();
    await userEvent.click(await screen.findByRole("button",{name:"Accept change"}));
    await userEvent.click(screen.getByRole("button",{name:"Confirm"}));
    view.unmount();
    await act(async ()=>{finish({item:null,action:"accept",outcome:{}});await decision;});
    expect(mocks.getTruthChangePacket).toHaveBeenCalledTimes(1);
  });

  it("keeps only independently authorized wording when a later 200 trace reports restricted evidence", async () => {
    let finish!: (result: unknown) => void;
    const trace = new Promise(resolve=>{finish=resolve;});
    mocks.getDecisionDeliveryTrace.mockReturnValueOnce(trace);
    renderPage();
    await waitFor(()=>expect(mocks.getDecisionDeliveryTrace).toHaveBeenCalledTimes(1));
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Launch scope/);
    await act(async ()=>{finish({projectId:"project-1",proposalId:"proposal-1",evidenceRestricted:true,
      title:"Stale authorization title",receiptEligible:true,
      steps:[{key:"human_approved",status:"complete",detail:"Earlier authorized decision",evidence:[]}]});await trace;});
    expect(await screen.findByRole("heading",{name:"Historical approval"})).toBeVisible();
    expect(screen.getByText("Earlier authorized decision")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Launch scope|Stale authorization title/);
    expect(document.querySelector('a[href*="teams.example"]')).toBeNull();
    expect(screen.queryByRole("button",{name:/Accept change|Issue receipt|Ask Socrates/})).toBeNull();
    await userEvent.click(screen.getByRole("button",{name:"Check access again"}));
    expect(await screen.findByRole("link",{name:/Open provider message/})).toBeVisible();
    expect(mocks.actOnTruthInboxItem).not.toHaveBeenCalled();
  });

  it.each([item, {...approvedItem, comparison:{...approvedItem.comparison,acceptedWording:null}},
    {...approvedItem,reviewDigest:"bad"}])("withholds approval when evidence is incomplete %#", async incomplete => {
    mocks.getTruthChangePacket.mockResolvedValueOnce(packet({
      item:incomplete, proposedChange:{...packet().proposedChange,status:"accepted"}
    }));
    renderPage();
    expect(await screen.findByRole("group",{name:"Packet status"})).toHaveTextContent("Approval unverified");
    expect(screen.queryByRole("region",{name:"Accepted proposal wording"})).toBeNull();
    expect(screen.queryByRole("button",{name:"Accept change"})).toBeNull();
  });

  it.each(["live_doc_section","requirement_change"])("shows the accepted %s wording separately from a linked decision", async proposalType => {
    mocks.getTruthChangePacket.mockResolvedValueOnce(packet({
      item:{...approvedItem, reviewWording:["Unapproved description", ...item.reviewWording, "Obsolete summary"]},
      proposedChange:{...packet().proposedChange,proposalType,status:"accepted",statements:["Older display excerpt"]},
      currentAcceptedTruth:[{...packet().currentAcceptedTruth[0],type:"accepted_decision",detail:"Earlier decision retained for context"}]
    }));
    renderPage();
    const words=within(await screen.findByRole("region",{name:"Accepted proposal wording"}));
    for (const text of item.reviewWording) expect(words.getByText(text)).toBeVisible();
    expect(words.queryByText(/Earlier decision|Older display|Unapproved description|Obsolete summary/)).toBeNull();
    expect(within(screen.getByRole("region",{name:"Linked decisions"})).getByText("Earlier decision retained for context")).toBeVisible();
  });

  it("shows all delivery evidence with detail and safe exact links, including the ninth entry", async () => {
    const baseline=await mocks.getDecisionDeliveryTrace();
    const evidence=Array.from({length:10},(_,i)=>({id:String(i),label:"Record "+(i+1),detail:"Checked log "+(i+1),status:"complete",
      openTarget:i===8?{targetType:"message",targetRef:{messageId:"m9",threadId:"t9"}}:
        {targetType:"external_url",targetRef:{url:i===9?"javascript:alert(1)":"https://provider.example/log/"+(i+1)}}}));
    mocks.getDecisionDeliveryTrace.mockResolvedValueOnce({...baseline,steps:[{...baseline.steps[0],evidence}]});
    renderPage();
    await userEvent.click(await screen.findByText("Decision-to-delivery trace & receipt"));
    await userEvent.click(screen.getByText("Evidence (10)"));
    expect(screen.getByText("Checked log 10")).toBeVisible();
    expect(document.querySelector('a[href="/memory?thread=t9&message=m9"]')).toBeVisible();
    expect(document.querySelector('a[href="https://provider.example/log/1"]')).toHaveAttribute("rel","noreferrer");
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it.each([{reviewDigest:"bad"}, {reviewWording:[]}, {reviewWording:[""]}])("prevents a decision without the full proposal %j", async invalid => {
    mocks.getTruthChangePacket.mockResolvedValueOnce(packet({item:{...item,...invalid}}));
    renderPage();
    expect(await screen.findByRole("heading",{name:item.title})).toBeVisible();
    expect(screen.queryByRole("button",{name:"Accept change"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Reject change"})).not.toBeInTheDocument();
    expect(screen.getByText(/full proposal/i)).toBeVisible();
  });

  it("clears prior wording after an acknowledged decision followed by a denied reload", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button",{name:"Accept change"}));
    mocks.getTruthChangePacket.mockRejectedValueOnce(new ApiError({status:403,code:"access_denied",message:"Sensitive refusal"}));
    await user.click(screen.getByRole("button",{name:"Confirm"}));
    expect(await screen.findByRole("alert")).not.toHaveTextContent("Sensitive refusal");
    expect(document.body.textContent).not.toMatch(/Google login|Karthik|Preserve password/);
    expect(screen.getByRole("button",{name:"Try again"})).toBeVisible();
    expect(mocks.actOnTruthInboxItem).toHaveBeenCalledTimes(1);
  });

  it("does not render acceptance when authoritative context blockers remain", async () => {
    mocks.getTruthChangePacket.mockResolvedValue(packet({
      readiness: "needs_context",
      currentAcceptedTruth: [],
      decision: { required: true, options: ["reject", "request_clarification", "defer"], blockers: ["No linked accepted Product Brain node was resolved."] }
    }));
    renderPage();
    expect(await screen.findByText("No linked accepted Product Brain node was resolved.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Accept change" })).not.toBeInTheDocument();
  });

  it("reports packet load failures honestly", async () => {
    mocks.getTruthChangePacket.mockRejectedValue(new Error("Packet source unavailable"));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Packet source unavailable");
  });

  it("shows the reviewable packet even when its delivery history cannot load", async () => {
    mocks.getDecisionDeliveryTrace.mockRejectedValue(new Error("History not available"));
    renderPage();
    expect(await screen.findByRole("heading",{name:item.title})).toBeVisible();
    await userEvent.click(screen.getByText("Decision-to-delivery trace & receipt"));
    expect(await screen.findByRole("alert")).toHaveTextContent("History not available");
    expect(screen.getByRole("button",{name:"Retry trace"})).toBeVisible();
  });

  it("describes missing engineering links without obsolete roadmap promises", async () => {
    mocks.getTruthChangePacket.mockResolvedValue(packet({ affected: { productAreas: [], engineering: [], owners: [] } }));
    renderPage();
    await userEvent.click(await screen.findByText("Impact & affected areas"));
    expect(await screen.findByText("No verified engineering impact links are recorded yet.")).toBeVisible();
    expect(screen.queryByText(/Feature 3 will/)).not.toBeInTheDocument();
  });
});
