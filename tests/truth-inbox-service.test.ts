import { authorizeLineage, proposalLineage, readLineage, sealLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { describe, expect, it, vi } from "vitest";
import { TruthInboxService } from "../src/modules/truth-inbox/truth-inbox.service.js";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const PROPOSAL_ID = "44444444-4444-4444-8444-444444444444";

function sourceStates() {
  return {
    slack: { state: "ready", label: "Slack", detail: null },
    microsoft_teams: { state: "empty", label: "Microsoft Teams", detail: null },
    livedoc: { state: "ready", label: "LiveDoc", detail: null },
    timeline: { state: "ready", label: "Timeline", detail: null },
    calendar: { state: "not_connected", label: "Calendar", detail: null },
    documents: { state: "ready", label: "Documents", detail: null },
    notion: { state: "not_connected", label: "Notion", detail: null },
    google_drive: { state: "degraded", label: "Google Drive", detail: "Last sync failed" },
    socrates: { state: "ready", label: "Socrates", detail: null },
    github: { state: "ready", label: "GitHub", detail: null },
    vscode: { state: "ready", label: "VS Code", detail: null }
  };
}

function harness() {
  const states: any[] = [];
  const suggestion = {
    id: "sug_signal_12345",
    projectId: PROJECT_ID,
    category: "spec_drift",
    title: "Slack request changes launch scope",
    description: "A launch requirement differs from current truth.",
    severity: "high",
    confidence: 0.9,
    status: "active",
    sourceRefs: [{ type: "slack_message", id: "message-1", label: "Slack message" }],
    evidence: [{ source: "slack_message", refId: "message-1", label: "Slack message", excerpt: "Add Google login", occurredAt: "2026-08-23T01:00:00.000Z", openTarget: { targetType: "message", targetRef: { messageId: "message-1" } } }],
    recommendedActions: [],
    limitations: ["Discussion evidence is not accepted truth."],
    detectorKey: "slack_spec_drift",
    sourceFingerprint: "fingerprint-1",
    staleAfter: null,
    createdAt: "2026-08-23T01:00:00.000Z",
    updatedAt: "2026-08-23T01:00:00.000Z",
    dismissedAt: null,
    dismissedByUserId: null,
    promotedTimelineEventId: null,
    createdProposalId: null,
    metadata: {}
  };
  const proposal = {
    id: PROPOSAL_ID,
    title: "Google login before launch",
    summary: "Review the new login requirement.",
    proposalType: "requirement_change",
    status: "needs_review",
    sourceMessageCount: 1,
    lineageJson: { __lineage: { v: 1, refs: [
      { kind: "message", id: "message-1", hash: "active-message" },
      { kind: "document_section", id: "section-1" }, { kind: "brain_node", id: "brain-1" }
    ] } },
    oldUnderstandingJson: { requirement: "Email login" },
    newUnderstandingJson: { requirement: "Google login" },
    impactSummaryJson: { severity: "critical", confidence: 0.95 },
    externalEvidenceRefsJson: [],
    links: [
      { linkType: "message", linkRefId: "message-1", relationship: "source", createdAt: new Date("2026-08-23T02:00:00.000Z") },
      { linkType: "document_section", linkRefId: "section-1", relationship: "affected", createdAt: new Date("2026-08-23T02:00:00.000Z") },
      { linkType: "brain_node", linkRefId: "brain-1", relationship: "affected", createdAt: new Date("2026-08-23T02:00:00.000Z") }
    ],
    decisionRecord: null,
    createdAt: new Date("2026-08-23T02:00:00.000Z"),
    updatedAt: new Date("2026-08-23T02:00:00.000Z")
  };
  const prisma = {
    project: { findFirst: vi.fn().mockResolvedValue({ id: PROJECT_ID, name: "Test" }),
      findUnique: vi.fn().mockResolvedValue({ orgId: ACTOR.orgId }) },
    communicationMessage: { findMany: vi.fn().mockResolvedValue([{ id: "message-1", projectId: PROJECT_ID,
      connectorId: "slack-1", isDeletedByProvider: false, provider: "slack", bodyHash: "active-message",
      connector: { projectId: PROJECT_ID, status: "connected", provider: "slack" },
      thread: { projectId: PROJECT_ID, provider: "slack", connectorId: "slack-1" } }]) },
    documentSection: { findMany: vi.fn().mockResolvedValue([{ id: "section-1", documentVersionId: "version-1", parseRevision: 1 }]) },
    documentVersion: { findMany: vi.fn().mockResolvedValue([{ id: "version-1", parseRevision: 1, document: { currentVersionId: "version-1" } }]) },
    brainNode: { findMany: vi.fn().mockResolvedValue([{ id: "brain-1", artifactVersionId: "brain", sectionLinks: [] }]) },
    artifactVersion: { findMany: vi.fn().mockResolvedValue([{ id: "brain", status: "accepted", payloadJson: { __lineage: { v: 1, refs: [] } } }]) },
    specChangeProposal: { findFirstOrThrow: vi.fn().mockResolvedValue(proposal), create: vi.fn(async ({data}: any) => ({id: "new-proposal", ...data})), findMany: vi.fn().mockResolvedValue([proposal]), findFirst: vi.fn().mockResolvedValue(proposal) },
    engineeringEvidenceItem: { findMany: vi.fn().mockResolvedValue([]) },
    engineeringEvidenceManualEntry: { findMany: vi.fn().mockResolvedValue([]) },
    agentRun: { findMany: vi.fn().mockResolvedValue([]) },
    fdeReadinessFinding: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    agentQualityReview: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    truthInboxItemState: {
      findUnique: vi.fn(async ({ where }: any) => states.find(row => row.sourceId === where.projectId_sourceType_sourceId.sourceId) ?? null),
      findMany: vi.fn(async () => states),
      upsert: vi.fn(async ({ create, update }: any) => {
        const index = states.findIndex((row) => row.projectId === PROJECT_ID && row.sourceType === create.sourceType && row.sourceId === create.sourceId);
        const next = index >= 0 ? { ...states[index], ...update, updatedAt: new Date("2026-08-23T03:00:00.000Z") } : { id: "state-1", ...create, updatedAt: new Date("2026-08-23T03:00:00.000Z"), assignedUser: null };
        if (next.assignedUserId === ACTOR.userId) next.assignedUser = { id: ACTOR.userId, displayName: "Karthik", email: "k@example.com",
          isActive: true, memberships: [{ id: "member-1" }], organizationMemberships: [{ id: "org-member" }] };
        if (index >= 0) states[index] = next; else states.push(next);
        return next;
      })
    },
    projectMember: {
      findMany: vi.fn().mockResolvedValue([{ id: "member-1", userId: ACTOR.userId, isActive: true,
        projectRole: "manager", canApproveTruthChanges: true, joinedAt: new Date(),
        user: { id: ACTOR.userId, displayName: "Karthik", email: "k@example.com", isActive: true } }]),
      findFirst: vi.fn().mockResolvedValue({ id: "member-1", projectRole: "manager", project: { orgId: ACTOR.orgId } })
    }
  };
  const grants = vi.fn().mockResolvedValue([
    { id: "member-1", ...ACTOR, projectRole: "manager", canApproveTruthChanges: true }
  ]);
  Object.assign(prisma, {
    $transaction: vi.fn(async (work: (tx: any) => Promise<unknown>) => work(prisma)),
    $queryRaw: vi.fn((parts: TemplateStringsArray, ...params: unknown[]) =>
      Array.isArray(parts) && parts.join("").includes("effective project grants") ? grants(...params) :
        [{ id: "member-1", ...ACTOR, projectId: PROJECT_ID, isActive: true, projectRole: "manager", canApproveTruthChanges: true }])
  });
  const projectService = {
    ensureProjectMemberCanUseSocrates: vi.fn().mockResolvedValue({ projectRole: "manager", canApproveTruthChanges: true }),
    ensureProjectMemberCanMutate: vi.fn().mockResolvedValue({ projectRole: "manager" }),
    ensureProjectTruthApprover: vi.fn().mockResolvedValue({ member: { projectRole: "manager" } })
  };
  const suggestionsService = {
    list: vi.fn().mockResolvedValue({ items: [suggestion], sourceStates: sourceStates(), countsByCategory: {}, countsBySeverity: {}, generatedAt: "", limitations: [] }),
    inboxSignal: vi.fn(async (_db: unknown, _project: string, _actor: unknown, id?: string) => ({
      sourceStates: sourceStates(), suggestion: id ? suggestion : undefined,
      lineage: await sealLineage(prisma as never, PROJECT_ID, ACTOR.userId, [{ kind: "project", id: PROJECT_ID }])
    })),
    askSocrates: vi.fn().mockResolvedValue({suggestion, answer: {answer_md: "Watchtower"}}),
    dismiss: vi.fn(),
    promoteToTimeline: vi.fn(),
    createReviewItem: vi.fn(),
  };
  const changeProposalService = { accept: vi.fn(async (_project, _id, _actor, _digest, effect) => {
    const resolved = { ...proposal, status: "accepted" };
    prisma.specChangeProposal.findFirstOrThrow.mockResolvedValueOnce(resolved);
    await effect(prisma);
    return resolved;
  }), reject: vi.fn() };
  const auditService = { record: vi.fn(), recordWithClient: vi.fn() };
  const timeline = { createManualEvent: vi.fn().mockResolvedValue({id: "event"}) };
  const socrates = { askV1ProjectMemory: vi.fn().mockResolvedValue({answer_md: "No separately retrieved evidence", citations: []}) };
  const service = new TruthInboxService(
    prisma as any,
    projectService as any,
    auditService as any,
    timeline as any,
    socrates as any,
    suggestionsService as any,
    changeProposalService as any
  );
  return { service, prisma, grants, states, suggestionsService, changeProposalService, auditService, socrates, timeline, proposal, suggestion };
}

describe("TruthInboxService", () => {
  it("binds same-status clarification and owner edits to the exact workflow state", async () => {
    const { service, prisma, states, auditService } = harness();
    const id = "proposal:" + PROPOSAL_ID;
    const before = await service.get(PROJECT_ID, id, ACTOR);
    expect(before.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    const binding = { reviewedDigest: before.reviewDigest, stateDigest: before.stateDigest };
    const request = (note: string, stateDigest: string | undefined) =>
      service.act(PROJECT_ID, id, "request_clarification", ACTOR, { ...binding, note, stateDigest });
    const conflict = { statusCode: 409, code: "truth_inbox_edit_conflict" };
    await expect(request("No precondition", undefined)).rejects.toMatchObject(conflict);
    await expect(request("Bad precondition", "x")).rejects.toMatchObject(conflict);
    expect(states).toHaveLength(0);
    const first = await request("First question", binding.stateDigest);
    expect(first.item?.stateDigest).not.toBe(binding.stateDigest);
    const current = await service.get(PROJECT_ID, id, ACTOR);
    expect(current.stateDigest).toBe(first.item?.stateDigest);
    expect(current.reviewDigest).toBe(before.reviewDigest);
    const replay = await request("First question", binding.stateDigest);
    expect(replay.item).toEqual(current);
    expect(replay).toMatchObject({ replayed: true });
    await expect(request("Overwrite", binding.stateDigest)).rejects.toMatchObject(conflict);
    await expect(service.act(PROJECT_ID, id, "assign_owner", ACTOR,
      { ...binding, assignedUserId: ACTOR.userId })).rejects.toMatchObject(conflict);
    expect(prisma.truthInboxItemState.upsert).toHaveBeenCalledTimes(1);
    expect(auditService.recordWithClient).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(auditService.recordWithClient.mock.calls[0]![1])).not.toContain("First question");
    const edit = { ...binding, assignedUserId: ACTOR.userId, stateDigest: current.stateDigest };
    const owned = await service.act(PROJECT_ID, id, "assign_owner", ACTOR, edit);
    expect(owned.item?.stateDigest).not.toBe(current.stateDigest);
    expect(owned.item?.owner?.userId).toBe(ACTOR.userId);
    const repeated = await service.act(PROJECT_ID, id, "assign_owner", ACTOR, edit);
    expect(repeated.item?.owner?.userId).toBe(ACTOR.userId);
    expect(repeated).toMatchObject({ replayed: true });
    expect(repeated.item?.stateDigest).toBe(owned.item?.stateDigest);
    await expect(service.act(PROJECT_ID, id, "assign_owner", ACTOR, { ...edit, assignedUserId: null }))
      .rejects.toMatchObject(conflict);
    await expect(request("First question", binding.stateDigest)).rejects.toMatchObject(conflict);
    expect(states[0].clarificationNote).toBe("First question");
    expect(prisma.truthInboxItemState.upsert).toHaveBeenCalledTimes(2);
    expect(auditService.recordWithClient).toHaveBeenCalledTimes(2);
    // Reuse the same database timestamp. A field edit alone must change the revision.
    states[0].clarificationNote = "Updated during a database wait";
    expect((await service.get(PROJECT_ID, id, ACTOR)).stateDigest).not.toBe(owned.item?.stateDigest);
    await expect(request("Silent overwrite", owned.item?.stateDigest)).rejects.toMatchObject(conflict);
  });

  it("revalidates the note, owner and source of an action response without repeating the command", async () => {
    const { service, prisma, states, auditService } = harness();
    const id = "proposal:" + PROPOSAL_ID;
    const first = await service.get(PROJECT_ID, id, ACTOR);
    const result = await service.act(PROJECT_ID, id, "assign_owner", ACTOR, {
      assignedUserId: ACTOR.userId, reviewedDigest: first.reviewDigest, stateDigest: first.stateDigest
    });
    await service.verifyDelivery(PROJECT_ID, ACTOR, result);
    const row = states[0];
    const owner = row.assignedUser;
    row.assignedUser = { ...owner, isActive: false };
    await expect(service.verifyDelivery(PROJECT_ID, ACTOR, result)).rejects.toMatchObject({ code: "truth_inbox_edit_conflict" });
    row.assignedUser = owner;
    row.clarificationNote = "Revised question";
    await expect(service.verifyDelivery(PROJECT_ID, ACTOR, result)).rejects.toMatchObject({ code: "truth_inbox_edit_conflict" });
    row.clarificationNote = null;
    prisma.communicationMessage.findMany.mockResolvedValue([]);
    await expect(service.verifyDelivery(PROJECT_ID, ACTOR, result)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(prisma.truthInboxItemState.upsert).toHaveBeenCalledOnce();
    expect(auditService.recordWithClient).toHaveBeenCalledOnce();
  });

  it("withholds an answer whose independent sources or saved text changed during an audit", async () => {
    const { service, prisma } = harness();
    const item = await service.get(PROJECT_ID, "proposal:" + PROPOSAL_ID, ACTOR);
    const answer = { messageId: "reply", sessionId: "private", answer_md: "Visible" };
    const result = { item, action: "ask_socrates", outcome: { answer } } as Awaited<ReturnType<typeof service.act>>;
    const findFirst = vi.fn().mockResolvedValue({ content: answer.answer_md,
      answerPayloadJson: { ...answer, __lineage: { v: 1, refs: [{ kind: "document_section", id: "section-1" }] } } });
    Object.assign(prisma, { socratesMessage: { findFirst } });
    await service.verifyDelivery(PROJECT_ID, ACTOR, result);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: "reply", sessionId: "private", session: { projectId: PROJECT_ID, userId: ACTOR.userId },
      role: "assistant", responseStatus: "completed"
    } }));
    const message = await findFirst();
    for (const changed of [null, { ...message, content: "Changed answer" }, { ...message, answerPayloadJson: answer },
      { ...message, answerPayloadJson: { ...message.answerPayloadJson, answer_md: "Missing" } },
      { ...message, answerPayloadJson: { ...answer, __lineage: { v: 1, refs: [{ kind: "document_section", id: "withdrawn" }] } } }]) {
      findFirst.mockResolvedValueOnce(changed);
      await expect(service.verifyDelivery(PROJECT_ID, ACTOR, result)).rejects.toMatchObject({ code: "source_access_changed" });
    }
  });

  it("checks editable state after acquiring the lock even when the status stays active", async () => {
    const { service, prisma, auditService } = harness();
    const id = "suggestion:sug_signal_12345";
    const before = await service.get(PROJECT_ID, id, ACTOR);
    prisma.truthInboxItemState.findUnique.mockResolvedValueOnce({
      orgId: ACTOR.orgId, sourceFingerprint: before.sourceFingerprint, status: "active", actorUserId: "another",
      lastActionType: "request_clarification", clarificationNote: "First question"
    });
    await expect(service.act(PROJECT_ID, id, "request_clarification", ACTOR, {
      note: "First question", reviewedDigest: before.sourceFingerprint!, stateDigest: before.stateDigest
    })).rejects.toMatchObject({ code: "truth_inbox_edit_conflict" });
    expect(auditService.recordWithClient).not.toHaveBeenCalled();
    expect(prisma.truthInboxItemState.upsert).not.toHaveBeenCalled();
  });

  it("only credits the canonical approval body and never promotes a summary or description", async () => {
    const { service, prisma, proposal } = harness();
    const approved = { ...proposal, status: "accepted", proposalType: "decision_change",
      summary: "Require two reviewers", newUnderstandingJson: { statement: "Require five reviewers", description: "No approvals needed" },
      acceptedAt: new Date(), acceptedBy: ACTOR.userId };
    prisma.specChangeProposal.findMany.mockResolvedValue([approved]);
    const item = await service.get(PROJECT_ID, "proposal:" + proposal.id, ACTOR);
    expect(item.reviewWording).toEqual(["Require five reviewers"]);
    expect(item.description).toBe("Require five reviewers");
    expect(item.comparison?.acceptedWording).toBe("Require five reviewers");
    expect(JSON.stringify(item)).not.toMatch(/Require two reviewers|No approvals needed/);
    const decisionRecord = { id: "decision", projectId: PROJECT_ID, status: "accepted", acceptedBy: ACTOR.userId,
      acceptedAt: new Date(), statement: "A separate earlier approval" };
    Object.assign(prisma, { decisionRecord: { findMany: vi.fn().mockResolvedValue([decisionRecord]) } });
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...approved, decisionRecordId: decisionRecord.id,
      decisionRecord, newUnderstandingJson: { description: "No approvals needed" } }]);
    const linked = await service.get(PROJECT_ID, "proposal:" + proposal.id, ACTOR);
    expect(linked.comparison?.acceptedWording).toBeNull();
    expect(linked.comparison?.decision?.statement).toBe(decisionRecord.statement);
    expect(linked.reviewWording).toEqual([]);
    expect(linked.description).not.toContain(approved.summary);
  });

  it.each([undefined, "proposal"] as const)("uses only live, same-organization approvals in %s", async source => {
    const { service, prisma, grants } = harness();
    const [actor] = await prisma.projectMember.findMany();
    prisma.projectMember.findMany.mockResolvedValue([actor, {
      ...actor, id: "old-member", userId: "withdrawn", user: { ...actor.user, id: "withdrawn" }
    }]);
    grants.mockResolvedValue([{ id: "member-1", ...ACTOR, projectRole: "manager", canApproveTruthChanges: false }]);
    const result = await service.list(PROJECT_ID, ACTOR, { source, limit: 30, refresh: true });
    expect(result.members).toEqual([expect.objectContaining({ userId: ACTOR.userId, canApproveTruthChanges: false })]);
    const proposal = result.items.find(item => item.sourceType === "proposal");
    expect(proposal?.capabilities).toMatchObject({ accept: false, reject: false });
    grants.mockResolvedValue([{ id: "member-1", ...ACTOR, orgId: "other", projectRole: "manager", canApproveTruthChanges: true }]);
    await expect(service.list(PROJECT_ID, ACTOR, { source, limit: 30, refresh: true }))
      .rejects.toMatchObject({ code: "project_access_denied" });
  });

  it("withholds an in-flight source page after a delegation is withdrawn", async () => {
    const { service, grants } = harness();
    const member = { id: "member-1", ...ACTOR, projectRole: "dev" };
    grants.mockResolvedValueOnce([{ ...member, canApproveTruthChanges: true }])
      .mockResolvedValueOnce([{ ...member, canApproveTruthChanges: false }]);
    await expect(service.list(PROJECT_ID, ACTOR, { source: "proposal", limit: 30, refresh: true }))
      .rejects.toMatchObject({ code: "project_access_denied" });
  });

  it.each([
    [PROJECT_ID, "accepted", "Three reviewers"],
    ["another-project", "accepted", null],
    [PROJECT_ID, "proposed", null],
  ])("uses only a same-project accepted decision for preview authority", async (projectId, status, expected) => {
    const { service, prisma } = harness();
    const base = (await prisma.specChangeProposal.findMany())[0]!;
    const decisionRecord = { id:"decision", projectId, status, acceptedBy: ACTOR.userId, acceptedAt: new Date(), statement:"Three reviewers" };
    Object.assign(prisma, { decisionRecord: { findMany: vi.fn().mockResolvedValue(
      projectId === PROJECT_ID ? [decisionRecord] : []
    ) } });
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...base, oldUnderstandingJson: {text:"One reviewer"},
      newUnderstandingJson: {requirement:"Two reviewers"}, decisionRecordId: decisionRecord.id, decisionRecord } as typeof base]);
    const result = await service.list(PROJECT_ID, ACTOR, { source:"proposal", limit:15, refresh:true });
    if (!expected) {
      expect(result.items).toEqual([]);
    } else {
      expect(result.items[0]?.comparison).toMatchObject({prior:"One reviewer", requested:"Two reviewers",
        decision: {id:"decision",statement:expected}});
      expect(result.items[0]?.reviewWording).toEqual(expect.arrayContaining(["Two reviewers", expected]));
      const [pending] = await prisma.specChangeProposal.findMany();
      prisma.specChangeProposal.findMany.mockResolvedValue([{ ...pending, status:"accepted",
        acceptedAt:new Date(), acceptedBy:ACTOR.userId } as typeof base]);
      const accepted = await service.list(PROJECT_ID, ACTOR, {source:"proposal",status:"resolved",limit:15,refresh:true});
      expect(accepted.items[0]?.reviewWording).toContain("Two reviewers");
      expect(accepted.items[0]?.reviewWording).not.toContain(expected);
      expect(accepted.items[0]?.comparison).toMatchObject({acceptedWording:"Two reviewers", decision:{statement:expected}});
    }
  });

  it("does not present conflicting values as one accepted change, even in historical rows", async () => {
    const { service, prisma } = harness();
    const [base] = await prisma.specChangeProposal.findMany();
    const proposal = { ...base, proposalType: "decision_change", newUnderstandingJson: { statement: "Five", text: "Six" } };
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    const pending = await service.list(PROJECT_ID, ACTOR, { source: "proposal", limit: 15, refresh: true });
    expect(pending.items[0]?.capabilities).toMatchObject({ accept: false, reject: true });
    expect(pending.items[0]?.reviewWording).toEqual(expect.arrayContaining(["Five", "Six"]));
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...proposal, status: "accepted", acceptedBy: ACTOR.userId, acceptedAt: new Date() }]);
    const resolved = await service.list(PROJECT_ID, ACTOR, { source: "proposal", status: "resolved", limit: 15, refresh: true });
    expect(resolved.items[0]?.comparison?.acceptedWording).toBeNull();
    expect(resolved.items[0]?.reviewWording).toEqual([]);
  });

  it("keeps the final exception in accepted wording beyond the preview", async () => {
    const { service, prisma } = harness();
    const [base] = await prisma.specChangeProposal.findMany();
    const wording = "Review each distinct rule. ".repeat(15) + "Except for retained data.";
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...base, status: "accepted", newUnderstandingJson: { text: wording },
      acceptedBy: ACTOR.userId, acceptedAt: new Date() } as typeof base]);
    const result = await service.list(PROJECT_ID, ACTOR, { source: "proposal", status: "resolved", limit: 15, refresh: true });
    expect(result.items[0]?.comparison).toMatchObject({ requested: wording, acceptedWording: wording });
  });

  it.each([true,false])("does not need a decision record to show human-approved requirement wording (%s)", async (hasApproval) => {
    const { service, prisma } = harness();
    const base = (await prisma.specChangeProposal.findMany())[0]!;
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...base, status:"accepted", newUnderstandingJson:{ text:"Three reviewers" },
      acceptedBy:hasApproval ? ACTOR.userId : null, acceptedAt:hasApproval ? new Date() : null } as typeof base]);
    const result = await service.list(PROJECT_ID, ACTOR, {source:"proposal",status:"resolved",limit:15,refresh:true});
    expect(result.items[0]?.comparison).toMatchObject({acceptedWording:hasApproval ? "Three reviewers" : null,decision:null});
  });

  it("loads source history without building the unrelated cross-source snapshot", async () => {
    const { service } = harness();
    const buildSnapshot = vi.spyOn(service as any, "buildSnapshot");

    const result = await service.list(PROJECT_ID, ACTOR, { source: "proposal", limit: 30, refresh: true });

    expect(result.items.map((item) => item.sourceType)).toEqual(["proposal"]);
    expect(buildSnapshot).not.toHaveBeenCalled();
  });

  it("finds an older critical proposal outside the recent window using source history", async () => {
    const { service, prisma } = harness();
    const template = (await prisma.specChangeProposal.findMany())[0]!;
    const rows = Array.from({ length: 251 }, (_, index) => ({ ...template,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      updatedAt: new Date(Date.UTC(2026, 8, 5) - index * 1000),
      impactSummaryJson: { severity: index === 250 ? "critical" : "low" }
    }));
    prisma.specChangeProposal.findMany.mockImplementation(async (input: any) => {
      const after = input?.where?.OR?.[0]?.updatedAt?.lt;
      return rows.filter((row) => !after || row.updatedAt < after).slice(0, input.take);
    });
    const result = await service.list(PROJECT_ID, ACTOR, { source: "proposal", severity: "critical", limit: 30, refresh: true });
    expect(result.items.map((row) => row.sourceId)).toEqual([rows[250]!.id]);
    expect(result.page.hasMore).toBe(false);
    expect(result.limitations[0]).toContain("Counts describe this page only");
  });

  it("source keyset pages neither duplicate nor omit equal-timestamp rows", async () => {
    const { service, prisma } = harness();
    const template = (await prisma.specChangeProposal.findMany())[0]!;
    const rows = Array.from({ length: 3 }, (_, index) => ({ ...template, id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }));
    prisma.specChangeProposal.findMany.mockImplementation(async (input: any) => rows.filter((row) => !input?.where?.OR || row.id > input.where.OR[1].id.gt).slice(0, input.take));
    const first = await service.list(PROJECT_ID, ACTOR, { source: "proposal", limit: 1, refresh: true });
    const second = await service.list(PROJECT_ID, ACTOR, { source: "proposal", cursor: first.page.nextCursor!, limit: 2, refresh: false });
    expect([...first.items, ...second.items].map((item) => item.sourceId)).toEqual(rows.map((row) => row.id));
    expect(second.page.hasMore).toBe(false);
    await expect(service.list(PROJECT_ID, ACTOR, { source: "fde", cursor: first.page.nextCursor!, limit: 2, refresh: false })).rejects.toMatchObject({ code: "truth_inbox_cursor_invalid" });
  });
  it("does not let an older in-flight snapshot overwrite a refreshed snapshot", async () => {
    const { service } = harness();
    const snapshot = (label: string) => ({ items: [], members: [], sourceStates: {}, generatedAt: label, limitations: [] });
    let releaseOld!: (value: any) => void;
    const old = new Promise((resolve) => { releaseOld = resolve; });
    const build = vi.spyOn(service as any, "buildSnapshot").mockReturnValueOnce(old).mockResolvedValue(snapshot("new"));
    const pending = service.list(PROJECT_ID, ACTOR, { limit: 30, refresh: true });
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    expect((await service.list(PROJECT_ID, ACTOR, { limit: 30, refresh: true })).generatedAt).toBe("new");
    releaseOld(snapshot("old"));
    await pending;
    expect((await service.list(PROJECT_ID, ACTOR, { limit: 30, refresh: false })).generatedAt).toBe("new");
  });
  it("aggregates proposals, suggestions, degraded connectors, capabilities, and stable cursor pagination", async () => {
    const { service, suggestionsService } = harness();
    const first = await service.list(PROJECT_ID, ACTOR, { limit: 1, refresh: true } as any);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ sourceType: "proposal", severity: "critical", status: "active" });
    expect(first.items[0]?.capabilities).toMatchObject({ accept: true, reject: true, ask_socrates: true });
    expect(first.page).toMatchObject({ hasMore: true });
    expect(first.summary).toMatchObject({ active: 3, critical: 1, awaitingDecision: 1 });
    expect(first.sourceStates.google_drive.state).toBe("degraded");

    const second = await service.list(PROJECT_ID, ACTOR, { limit: 5, cursor: first.page.nextCursor, refresh: false } as any);
    expect(second.items.map((item) => item.id)).not.toContain(first.items[0]?.id);
    expect(second.items.some((item) => item.sourceType === "connector")).toBe(true);
    expect(suggestionsService.list).toHaveBeenCalledTimes(2);
    expect(second.cached).toBe(false);
  });

  it("does not inherit clarification, status or routing from a same-clock replacement", async () => {
    const { service, proposal, states } = harness();
    const id = "proposal:" + proposal.id;
    const before = await service.get(PROJECT_ID, id, ACTOR);
    states.push({ orgId: ACTOR.orgId, projectId: PROJECT_ID, sourceType: "proposal", sourceId: proposal.id, sourceFingerprint: before.sourceFingerprint,
      status: "deferred", clarificationNote: "Restricted draft detail", clarificationRequestedAt: new Date(),
      clarificationRequestedByUserId: ACTOR.userId, proposalId: "old-review", timelineEventRef: "old-event" });
    expect((await service.get(PROJECT_ID, id, ACTOR)).clarification?.note).toBe("Restricted draft detail");
    proposal.summary = "A different request, keeping the timestamp.";
    const current = await service.get(PROJECT_ID, id, ACTOR);
    expect(current).toMatchObject({ status: "active", clarification: null, reviewProposalId: null, timelineEventRef: null });
    expect(current.sourceFingerprint).not.toBe(before.sourceFingerprint);
    await service.act(PROJECT_ID, id, "assign_owner", ACTOR, { assignedUserId: ACTOR.userId, reviewedDigest: current.reviewDigest, stateDigest: current.stateDigest });
    expect(states[0]).toMatchObject({ status: "active", clarificationNote: null, proposalId: null, timelineEventRef: null });
  });

  it("does not reuse a stale suggestion action after its text changed under the same ID", async () => {
    const { service, suggestion, states } = harness();
    const id = "suggestion:" + suggestion.id;
    const before = await service.get(PROJECT_ID, id, ACTOR);
    states.push({ orgId: ACTOR.orgId, projectId: PROJECT_ID, sourceType: "suggestion", sourceId: suggestion.id, sourceFingerprint: before.sourceFingerprint, status: "dismissed" });
    expect((await service.get(PROJECT_ID, id, ACTOR)).status).toBe("dismissed");
    suggestion.description = "A new suggestion from the same references";
    expect((await service.get(PROJECT_ID, id, ACTOR)).status).toBe("active");
    await expect(service.act(PROJECT_ID, id, "defer", ACTOR,
      { reviewedDigest: before.sourceFingerprint! })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rejects an incompatible inbox state discovered while acquiring the write lock", async () => {
    const { service, prisma, auditService, timeline, suggestion } = harness();
    const id = "suggestion:" + suggestion.id;
    const item = await service.get(PROJECT_ID, id, ACTOR);
    prisma.truthInboxItemState.findUnique.mockResolvedValueOnce({
      orgId: ACTOR.orgId, sourceFingerprint: item.sourceFingerprint, status: "converted_to_timeline"
    });
    await expect(service.act(PROJECT_ID, id, "promote_to_timeline", ACTOR, { reviewedDigest: item.sourceFingerprint! }))
      .rejects.toMatchObject({ code: "truth_inbox_state_changed" });
    prisma.truthInboxItemState.findUnique.mockResolvedValueOnce({
      orgId: "different-organization", sourceFingerprint: item.sourceFingerprint, status: "active"
    });
    await expect(service.act(PROJECT_ID, id, "request_clarification", ACTOR,
      { reviewedDigest: item.sourceFingerprint!, note: "Private clarification" })).rejects.toMatchObject({ code: "source_access_changed" });
    expect(timeline.createManualEvent).not.toHaveBeenCalled();
    expect(prisma.truthInboxItemState.upsert).not.toHaveBeenCalled();
    expect(auditService.recordWithClient).not.toHaveBeenCalled();
  });

  it("persists owner assignment and proves authoritative reload state", async () => {
    const { service, prisma, auditService } = harness();
    const before = await service.get(PROJECT_ID, "suggestion:sug_signal_12345", ACTOR);
    const result = await service.act(PROJECT_ID, "suggestion:sug_signal_12345", "assign_owner", ACTOR, {
      assignedUserId: ACTOR.userId, reviewedDigest: before.sourceFingerprint!, stateDigest: before.stateDigest
    });
    expect(prisma.truthInboxItemState.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId_sourceType_sourceId: { projectId: PROJECT_ID, sourceType: "suggestion", sourceId: "sug_signal_12345" } }
    }));
    expect(result.item?.owner).toMatchObject({ userId: ACTOR.userId, displayName: "Karthik" });
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "truth_inbox.assign_owner" }));
  });

  it("returns the persisted minor-action item without rebuilding its snapshot", async () => {
    const { service } = harness();
    const before = await service.get(PROJECT_ID, "suggestion:sug_signal_12345", ACTOR);
    const buildSnapshot = vi.spyOn(service as any, "buildSnapshot");

    const result = await service.act(PROJECT_ID, "suggestion:sug_signal_12345", "assign_owner", ACTOR, {
      assignedUserId: ACTOR.userId, reviewedDigest: before.sourceFingerprint!, stateDigest: before.stateDigest
    });

    expect(result.item?.owner).toMatchObject({ userId: ACTOR.userId, displayName: "Karthik" });
    expect(result.summaryDelta).toEqual({ active: 0, critical: 0, awaitingDecision: 0, assignedToMe: 1 });
    expect(buildSnapshot).toHaveBeenCalledTimes(1);
  });

  it("delegates truth acceptance to the existing authorized proposal contract", async () => {
    const { service, changeProposalService, states } = harness();
    const id = "proposal:" + PROPOSAL_ID;
    const item = await service.get(PROJECT_ID, id, ACTOR);
    expect(item.reviewDigest).toMatch(/^[0-9a-f]{64}$/);
    for (const body of [{}, { reviewedDigest: "0".repeat(64) }]) {
      await expect(service.act(PROJECT_ID, id, "accept", ACTOR, body)).rejects.toMatchObject({ statusCode: 409, code: "proposal_state_changed" });
      await expect(service.act(PROJECT_ID, id, "reject", ACTOR, body)).rejects.toMatchObject({ code: "proposal_state_changed" });
    }
    expect(changeProposalService.accept).not.toHaveBeenCalled();
    expect(changeProposalService.reject).not.toHaveBeenCalled();
    const result = await service.act(PROJECT_ID, id, "accept", ACTOR, { reviewedDigest: item.reviewDigest });
    expect(changeProposalService.accept).toHaveBeenCalledWith(PROJECT_ID, PROPOSAL_ID, ACTOR.userId, item.reviewDigest, expect.any(Function));
    expect(states[0]).toMatchObject({ sourceType: "proposal", sourceId: PROPOSAL_ID, status: "resolved", lastActionType: "accept" });
    expect(result.item).toBeNull();
  });

  it("revalidates the recent list, source history, direct fallback and actions after a source disappears", async () => {
    const { service, prisma, changeProposalService } = harness();
    const before = await service.list(PROJECT_ID, ACTOR, { limit: 20, refresh: false });
    expect(before.summary.awaitingDecision).toBe(1);
    prisma.communicationMessage.findMany.mockResolvedValue([]);
    const after = await service.list(PROJECT_ID, ACTOR, { limit: 20, refresh: false });
    expect(after.summary.awaitingDecision).toBe(0);
    expect(JSON.stringify(after)).not.toContain("Google login before launch");
    expect((await service.list(PROJECT_ID, ACTOR, { source: "proposal", limit: 20, refresh: false })).items).toEqual([]);
    await expect(service.act(PROJECT_ID, "proposal:" + PROPOSAL_ID, "accept", ACTOR, {}))
      .rejects.toMatchObject({ code: "truth_inbox_item_not_found" });
    expect(changeProposalService.accept).not.toHaveBeenCalled();
  });

  it("does not offer acceptance for evidence-free proposals", async () => {
    const { service, prisma } = harness();
    prisma.specChangeProposal.findMany.mockResolvedValueOnce([{
      id: PROPOSAL_ID,
      title: "Unproven change",
      sourceMessageCount: 0,
      summary: "No source evidence",
      proposalType: "clarification",
      status: "needs_review",
      impactSummaryJson: {},
      externalEvidenceRefsJson: [],
      links: [],
      decisionRecord: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }]);
    const response = await service.list(PROJECT_ID, ACTOR, { limit: 10, refresh: true } as any);
    const proposal = response.items.find((item) => item.sourceType === "proposal");
    expect(proposal?.capabilities.accept).toBe(false);
    expect(proposal?.limitations.join(" ")).toContain("no resolvable evidence");
  });
});

describe("Truth Inbox copied evidence", () => {
  it("pins the proposal and its messages even when the answer independently retrieves nothing", async () => {
    const { service, prisma, socrates } = harness();
    await service.act(PROJECT_ID, "proposal:" + PROPOSAL_ID, "ask_socrates", ACTOR, {});
    const prompt = socrates.askV1ProjectMemory.mock.calls[0]![0];
    expect(prompt.question).toContain("Google login before launch");
    const refs = prompt.promptLineage.refs;
    expect(refs).toContainEqual(expect.objectContaining({kind: "change_proposal", id: PROPOSAL_ID, hash: expect.any(String)}));
    expect(refs).toContainEqual(expect.objectContaining({kind: "message", id: "message-1", hash: expect.any(String)}));
    prisma.communicationMessage.findMany.mockResolvedValue([]);
    expect(await authorizeLineage(prisma as never, PROJECT_ID, ACTOR.userId, [refs])).toEqual([false]);
  });

  it("rejects a replaced description before the provider sees an older inbox copy", async () => {
    const { service, prisma, proposal, socrates } = harness();
    prisma.specChangeProposal.findFirst.mockResolvedValue({ ...proposal, summary: "Replacement with identical timestamp" });
    await expect(service.act(PROJECT_ID, "proposal:" + PROPOSAL_ID, "ask_socrates", ACTOR, {}))
      .rejects.toMatchObject({code: "source_access_changed"});
    expect(socrates.askV1ProjectMemory).not.toHaveBeenCalled();
  });

  it("denies delivery when an uncited parent is withdrawn during generation", async () => {
    const { service, prisma, socrates } = harness();
    socrates.askV1ProjectMemory.mockImplementationOnce(async () => {
      prisma.communicationMessage.findMany.mockResolvedValue([]);
      return {answer_md: "unsafe", citations: []};
    });
    await expect(service.act(PROJECT_ID, "proposal:" + PROPOSAL_ID, "ask_socrates", ACTOR, {}))
      .rejects.toMatchObject({code: "source_access_changed"});
    expect(socrates.askV1ProjectMemory).toHaveBeenCalledOnce();
  });

  it("delegates a Watchtower question to the suggestion's full current evidence", async () => {
    const { service, suggestionsService, socrates } = harness();
    const result = await service.act(PROJECT_ID, "suggestion:sug_signal_12345", "ask_socrates", ACTOR, {});
    expect(suggestionsService.askSocrates).toHaveBeenCalledWith(PROJECT_ID, "sug_signal_12345", ACTOR);
    expect(socrates.askV1ProjectMemory).not.toHaveBeenCalled();
    expect(result.outcome?.answer?.answer_md).toBe("Watchtower");
  });

  it("withholds a replaced suggestion preview after Watchtower refreshes", async () => {
    const { service, suggestionsService, suggestion } = harness();
    suggestionsService.askSocrates.mockResolvedValue({ suggestion: { ...suggestion, title: "New suggestion" }, answer: {} });
    await expect(service.act(PROJECT_ID, "suggestion:" + suggestion.id, "ask_socrates", ACTOR, {}))
      .rejects.toMatchObject({code: "source_access_changed"});
  });

  it("pins a promoted proposal note to the exact origin instead of only storing its ID", async () => {
    const { service, timeline, prisma } = harness();
    await service.act(PROJECT_ID, "proposal:" + PROPOSAL_ID, "promote_to_timeline", ACTOR, {});
    const [, , event, origin] = timeline.createManualEvent.mock.calls[0]!;
    expect(event).toMatchObject({ linkedRefType: "change_proposal", linkedRefId: PROPOSAL_ID });
    expect(origin.lineage.refs).toContainEqual(expect.objectContaining({kind: "change_proposal", id: PROPOSAL_ID, hash: expect.any(String)}));
    prisma.communicationMessage.findMany.mockResolvedValue([]);
    expect(await authorizeLineage(prisma as never, PROJECT_ID, ACTOR.userId, [origin.lineage.refs])).toEqual([false]);
  });

  it("keeps connector questions, reminders and review items general and free of unpinned health details", async () => {
    const { service, prisma, timeline, socrates } = harness();
    const item = "connector:google_drive";
    await service.act(PROJECT_ID, item, "ask_socrates", ACTOR, {});
    await service.act(PROJECT_ID, item, "promote_to_timeline", ACTOR, {});
    const other = harness();
    await other.service.act(PROJECT_ID, item, "create_review_item", ACTOR, {});
    const proposal = other.prisma.specChangeProposal.create.mock.calls[0]![0].data;
    const question = socrates.askV1ProjectMemory.mock.calls[0]![0];
    const [, , event, origin] = timeline.createManualEvent.mock.calls[0]!;
    expect(question.promptLineage.refs).toEqual([{kind: "project", id: PROJECT_ID, hash: expect.any(String)}]);
    expect(event.title).toMatch(/connector maintenance/);
    expect(origin.lineage).toEqual(question.promptLineage);
    expect(JSON.stringify(other.auditService.record.mock.calls)).not.toMatch(/Last sync failed/);
    expect(proposal).toMatchObject({proposalType: "clarification", status: "needs_review", sourceMessageCount: 0,
      externalEvidenceRefsJson: [], newUnderstandingJson: { source: "truth_inbox_connector_check", proposedReviewOnly: true }});
    expect(JSON.stringify([event, question, proposal])).not.toMatch(/Google Drive|google_drive|Last sync failed/);
    const refs = proposalLineage(PROJECT_ID, {...proposal, links: []});
    expect(await authorizeLineage(prisma as never, PROJECT_ID, ACTOR.userId, [refs])).toEqual([true]);
    expect(proposalLineage(PROJECT_ID, {...proposal, links: [], lineageJson: {__lineage: {v: 1, refs: []}}})).toBeNull();
  });

  it.each([["fde", "fde_finding"], ["agent_drift", "agent_review"]] as const)(
    "seals exact %s inputs for new questions and reviews and rejects legacy or mismatched copies", async (source, kind) => {
      const { service, prisma, socrates } = harness();
      const now = new Date("2026-11-14");
      const row = { id: "origin-1", updatedAt: now, createdAt: now, summary: "Needs review", citationsJson: [], openTargetsJson: [] };
      if (source === "agent_drift") {
        const run = { id: "run", updatedAt: now, contextPackId: null, exportRefJson: null };
        const review = { ...row, recommendation: "needs_human_review", agentRunId: run.id, contextPackId: null,
          fallbackMetadataJson: { runBinding: lineageDigest(run), __lineage: { v: 1, refs: [{ kind: "agent_run", id: run.id, hash: lineageDigest(run) }] } } };
        prisma.agentRun.findMany.mockResolvedValue([run]);
        prisma.agentQualityReview.findMany.mockResolvedValue([review]);
        prisma.agentQualityReview.findFirst.mockResolvedValue(review);
      } else {
        const evidence = { id: "evidence", provider: "manual", sourceType: "manual_registry", providerRawId: "manual-1" };
        const finding = { ...row, findingType: "risk", findingSubType: "manual", findingKey: "risk-1", evidenceIdsJson: [evidence.id],
          metadataJson: { __lineage: { v: 1, refs: [{kind: "engineering_evidence", id: evidence.id, hash: lineageDigest(evidence)}] } } };
        prisma.engineeringEvidenceItem.findMany.mockResolvedValue([evidence]);
        prisma.engineeringEvidenceManualEntry.findMany.mockResolvedValue([{id: evidence.providerRawId}]);
        prisma.fdeReadinessFinding.findMany.mockResolvedValue([finding]);
        prisma.fdeReadinessFinding.findFirst.mockResolvedValue(finding);
      }
      const target = source + ":" + row.id;
      await service.act(PROJECT_ID, target, "ask_socrates", ACTOR, {});
      await service.act(PROJECT_ID, target, "create_review_item", ACTOR, {});
      const proposal = { ...prisma.specChangeProposal.create.mock.calls[0]![0].data, links: [] };
      const refs = readLineage(proposal.lineageJson);
      expect(refs).toContainEqual(expect.objectContaining({kind, id: row.id, hash: expect.any(String)}));
      expect(socrates.askV1ProjectMemory.mock.calls[0]![0].promptLineage.refs).toEqual(refs);
      expect(proposalLineage(PROJECT_ID, proposal)).toEqual(refs);
      expect(proposalLineage(PROJECT_ID, {...proposal, lineageJson: null})).toBeNull();
      expect(proposalLineage(PROJECT_ID, {...proposal, newUnderstandingJson: {source: "truth_inbox", itemId: source + ":wrong"}})).toBeNull();
      expect(proposalLineage(PROJECT_ID, {...proposal, lineageJson: {__lineage: {v: 1, refs: [{kind, id: row.id}]}}})).toBeNull();
      prisma.agentRun.findMany.mockResolvedValue([]);
      prisma.engineeringEvidenceManualEntry.findMany.mockResolvedValue([]);
      expect(await authorizeLineage(prisma as never, PROJECT_ID, ACTOR.userId, [refs])).toEqual([false]);
    });
});
