import { bindRevision } from "../src/lib/retrieval/revision-identity.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/app/errors.js";
import { clearAggregateCachesForTests } from "../src/lib/dashboard/aggregate-cache.js";
import { BetaTimelineService } from "../src/modules/beta-timeline/beta-timeline.service.js";
import { timelineQuerySchema } from "../src/modules/beta-timeline/schemas.js";
import { calendarBinding } from "../src/lib/retrieval/calendar-binding.js";

const now = new Date("2026-05-30T10:00:00.000Z");

function createService(overrides: Partial<Record<string, unknown>> = {}) {
  const prisma = {
    projectMember: {findFirst:vi.fn().mockResolvedValue({projectRole:"manager",project:{orgId:"org-1"}})},
    documentSection: {findMany:vi.fn().mockResolvedValue(["section-1","section-2"].map(id=>({id,documentVersionId:"version-1",parseRevision:1})))},
    documentVersion: {findMany:vi.fn().mockResolvedValue([{id:"version-1",document:{currentVersionId:"version-1"},checksumSha256:"version-checksum",parseRevision:1,sourceLabel:null}])},
    project: {
      findUnique:vi.fn().mockResolvedValue({orgId:"org-1"}),
      findFirst:vi.fn().mockResolvedValue({name:"Test project",description:null}),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ orgId: "org-1" })
    },
    projectEvent: {
      count:vi.fn().mockResolvedValue(1),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn()
    },
    communicationMessage: {
      findMany: vi.fn().mockResolvedValue([])
    },
    socratesMessage: {
      findMany: vi.fn().mockResolvedValue([])
    },
    gitHubEngineeringEvidence: {
      findMany: vi.fn().mockResolvedValue([])
    },
    projectEditorConnector: {
      findMany: vi.fn().mockResolvedValue([])
    },
    document: {
      findMany: vi.fn().mockResolvedValue([])
    },
    specChangeProposal: {
      findMany: vi.fn().mockResolvedValue([])
    },
    liveDocSectionRevision: {
      findMany: vi.fn().mockResolvedValue([])
    },
    ...overrides
  } as any;
  prisma.$transaction=vi.fn(async(run:any)=>run(prisma));
  const projectService = {
    ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager", isActive: true }),
    ensureProjectMemberCanUseSocrates: vi.fn().mockResolvedValue({ projectRole: "manager", isActive: true })
  } as any;
  const auditService = {
    record: vi.fn().mockResolvedValue(undefined)
  } as any;
  return {
    prisma,
    projectService,
    auditService,
    service: new BetaTimelineService(prisma, projectService, auditService)
  };
}

describe("BetaTimelineService", () => {
  it("renders the reviewed statement and prevents revoked evidence returning through a description", async () => {
    const { prisma, service } = createService();
    const proposal = { id: "change", projectId: "project-1", status: "accepted", acceptedBy: "approver",
      acceptedAt: now, updatedAt: now, createdAt: now, proposalType: "decision_change", sourceMessageCount: 0, links: [],
      title: "Private title", summary: "Two reviewers", newUnderstandingJson: { statement: "Five reviewers", summary: "Two reviewers" } };
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    const list = async () => (await service.listTimeline("project-1", "user-1")).items;
    const initial = await list();
    expect(initial[0]).toMatchObject({ status: "accepted", description: "Five reviewers" });
    expect(JSON.stringify(initial)).not.toContain("Two reviewers");
    prisma.specChangeProposal.findMany.mockResolvedValue([{ ...proposal, sourceMessageCount: 1 }]);
    const revoked = await list();
    expect(JSON.stringify(revoked)).not.toMatch(/Private title|Two reviewers|Five reviewers/);
    expect(revoked[0]).toMatchObject({ status: "accepted", openTarget: null, diff: null });
  });

  beforeEach(() => {
    clearAggregateCachesForTests();
  });

  it.each([
    ["needs_review", "pending", null, null],
    ["detected", "pending", null, null],
    ["accepted", "informational", "approver", null],
    ["accepted", "informational", null, now],
    ["accepted", "accepted", "approver", now],
    ["rejected", "rejected", null, null],
    ["superseded", "superseded", null, null]
  ] as const)("treats creation as history for %s and projects %s from recorded attribution", async (status, expected, acceptedBy, acceptedAt) => {
    const { prisma, service } = createService();
    const proposal = {
      id: "change", projectId: "project-1", status, acceptedBy, acceptedAt,
      accepter: { id: "approver", displayName: "Approver" }, title: "Review a change", summary: "Proposal",
      proposalType: "clarification", sourceMessageCount: 0, links: [], createdAt: now, updatedAt: now,
      newUnderstandingJson: { sectionKey: "launch", content: "Reviewed wording" }, impactSummaryJson: { changeSource: "live_doc_edit" },
      lineageJson: { __lineage: { v: 1, refs: [{ kind: "project", id: "project-1" }] } }
    };
    const revision = {
      proposal, proposalId: proposal.id, projectId: "project-1", sectionKey: "launch",
      lineageJson: proposal.lineageJson,
      actor: { id: "author", displayName: "Author" }, createdAt: new Date(now.getTime() - 1000)
    };
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    prisma.liveDocSectionRevision.findMany.mockResolvedValue([
      bindRevision({ ...revision, id: "created", eventType: "proposal_created" }),
      { ...bindRevision({ ...revision, id: "claim", eventType: "proposal_accepted", actorUserId: "approver",
        documentSectionId: null, nextContent: "Reviewed wording" }), actor: { id: "approver", displayName: "Approver" } }
    ]);
    const list = async (filter = "all") => (await service.listTimeline(
      "project-1", "user-1", timelineQuerySchema.parse({ status: filter })
    )).items;
    const all = await list();
    expect(all.find(event => event.id === "livedoc:created")).toMatchObject({
      type: "change", status: "informational", acceptedBy: null, acceptedAt: null, reviewItemId: null
    });
    expect(all.filter(event => event.reviewItemId)).toHaveLength(expected === "pending" ? 1 : 0);
    expect((await list("needs_review")).map(event => event.id)).toEqual(expected === "pending" ? ["proposal:change:pending"] : []);
    const approvals = await list("accepted");
    if (expected === "accepted") {
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ id: "livedoc:claim", type: "approval", description: "Reviewed wording", acceptedBy: { userId: "approver" },
        acceptedAt: now.toISOString(), author: { userId: "approver" }, reviewItemId: null });
      expect(all.find(event => event.id === "livedoc:created")?.author?.userId).toBe("author");
    } else {
      expect(approvals).toEqual([]);
      expect(all.some(event => event.id === "livedoc:claim")).toBe(false);
      expect(all.find(event => event.id.startsWith("proposal:"))).toMatchObject({
        status: expected, acceptedBy: null, acceptedAt: null
      });
    }
  });

  it("cannot create a suggestion-backed event by supplying an arbitrary suggestion identifier", async () => {
    const {prisma,service}=createService();
    await expect(service.createManualEvent("project-1","user-1",{
      title:"Suggested launch",source:"manual",tier:"atomic",linkedRefType:"suggestion",linkedRefId:"other"
    })).rejects.toMatchObject({statusCode:409});
    expect(prisma.projectEvent.create).not.toHaveBeenCalled();
  });

  it("does not serve stale manual notes after removal or a lost membership", async () => {
    const {prisma,service}=createService();
    const row = {id:"removed",source:"manual",updatedAt:now,title:"Restricted note",description:null,
      eventType:"other",startsAt:now,createdAt:now,linkedRefType:null,linkedRefId:null,
      creator:{id:"user-1",displayName:"Member",workspaceRoleDefault:"manager"}};
    prisma.projectEvent.findMany.mockResolvedValueOnce([row]);
    const read = () => service.listTimeline("project-1","user-1",{view:"summary",limit:5});
    expect((await read()).items).toHaveLength(1);
    prisma.projectEvent.count.mockResolvedValue(0);
    expect((await read()).items).toHaveLength(0);
    prisma.projectMember.findFirst.mockResolvedValue(null);
    await expect(read()).rejects.toMatchObject({statusCode:409});
  });

  it("binds cached manual note text and author even when a restore reuses the timestamp", async () => {
    const { prisma, service } = createService();
    const note = { id: "note", title: "Withdrawn", description: "Prior content", updatedAt: now, startsAt: now,
      eventType: "other", source: "manual", linkedRefId: null, linkedRefType: null,
      creator: { id: "old", displayName: "Previous author", workspaceRoleDefault: "manager" } };
    prisma.projectEvent.findMany.mockResolvedValueOnce([note]).mockResolvedValueOnce([{ ...note, title: "Current" }]);
    const read = () => service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });
    expect((await read()).items[0].title).toBe("Withdrawn");
    prisma.projectEvent.count.mockImplementation(async ({ where }: any) =>
      where.OR[0].title === note.title && where.OR[0].creator?.is?.displayName === note.creator.displayName ? 0 : 1);
    expect((await read()).items[0].title).toBe("Current");
  });

  it("does not reuse a communication preview after its desktop source is withdrawn", async () => {
    const {prisma,service}=createService();
    const message = {id:"slack-1",projectId:"project-1",threadId:"thread-1",provider:"slack",
      providerMessageId:"C1:100",senderLabel:"Author",bodyText:"Restricted message preview",bodyHash:"digest",
      sentAt:now,isDeletedByProvider:false,connectorId:"c",rawMetadataJson:{desktopWithdrawn:false},
      thread:{projectId:"project-1",provider:"slack",connectorId:"c",subject:"Launch"},
      connector:{projectId:"project-1",provider:"slack",status:"connected",credentialsRef:null,configJson:{desktop:true,channelIds:["C1"]}}};
    prisma.communicationMessage.findMany.mockResolvedValue([message]);
    const read = () => service.listTimeline("project-1","user-1",{view:"detailed",limit:5});
    expect(JSON.stringify(await read())).toContain("Restricted message preview");
    message.rawMetadataJson.desktopWithdrawn=true;
    expect(JSON.stringify(await read())).not.toContain("Restricted message preview");
  });

  it("checks the source account, OAuth authorization and selected calendar for each imported event", async () => {
    const {prisma,service}=createService();
    const connection = {id:"calendar",provider:"google_calendar",createdBy:"user-1",accountLabel:"Synthetic",
      configJson:{authorizationEpoch:"first",selectedCalendarIds:["primary","team"]}};
    const binding = calendarBinding(connection,"team","team:event");
    const witness = {id:"imported",source:"imported",updatedAt:now,linkedRefType:null,linkedRefId:null,
      providerCalendarId:"team",externalCalendarRef:"team:event",
      lineageJson:{__lineage:{v:1,refs:[]},calendarBinding:binding} as any};
    prisma.projectCalendarConnection={findMany:vi.fn().mockResolvedValue([connection])};
    prisma.projectEvent.findMany.mockImplementation(async ({select}:any)=>select?[witness]:[
      {...witness,title:"Restricted appointment",description:null,eventType:"meeting",startsAt:now,createdAt:now}
    ]);
    const read=()=>service.listTimeline("project-1","user-1",{view:"detailed",limit:5});
    expect(JSON.stringify(await read())).toContain("Restricted appointment");
    expect(prisma.projectCalendarConnection.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({projectId:"project-1",orgId:"org-1",status:{in:["connected","syncing"]},credentialsRef:{not:null}})
    }));
    connection.configJson.selectedCalendarIds=["primary"];
    expect((await read()).items).toHaveLength(0);
    connection.configJson.selectedCalendarIds=["team"];
    connection.configJson.authorizationEpoch="second";
    expect((await read()).items).toHaveLength(0);
    connection.configJson.authorizationEpoch="first";
    prisma.projectCalendarConnection.findMany.mockResolvedValueOnce([]);
    expect((await read()).items).toHaveLength(0);
    witness.lineageJson=null;
    expect((await read()).items).toHaveLength(0);
  });

  it("aggregates real project sources and orders newest first without fake rows", async () => {
    const { prisma, service } = createService();
    prisma.projectEvent.findMany.mockResolvedValue([
      {
        id: "event-1", source:"manual", updatedAt:now,
        title: "Manual launch note",
        description: "Ship candidate opened",
        eventType: "milestone",
        startsAt: new Date("2026-05-30T09:00:00.000Z"),
        createdAt: now,
        linkedRefType: null,
        linkedRefId: null,
        creator: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" }
      }
    ]);
    prisma.communicationMessage.findMany.mockResolvedValue([
      {
        id: "msg-teams-1",
        threadId: "thread-teams-1",
        provider: "microsoft_teams",
        senderLabel: "Priya",
        bodyText: "Teams channel says the release walkthrough needs approval before launch.",
        sentAt: new Date("2026-05-30T08:45:00.000Z"),
        projectId:"project-1",isDeletedByProvider:false,
        thread: { projectId:"project-1",provider:"microsoft_teams",connectorId:"connector",subject: "Launch channel", threadUrl: null },
        connectorId:"connector",connector: { projectId:"project-1",status:"connected",provider:"microsoft_teams",accountLabel: "Orchestra Teams" }
      },
      {
        id: "msg-1",
        threadId: "thread-1",
        provider: "clickup",
        senderLabel: "Adi",
        bodyText: "ClickUp task says Timeline UI copy is ready", bodyHash: "clickup-review",
        sentAt: new Date("2026-05-30T08:00:00.000Z"),
        projectId:"project-1",isDeletedByProvider:false,
        thread: { projectId:"project-1",provider:"clickup",connectorId:"connector",subject: "Frontend task", threadUrl: null },
        connectorId:"connector",connector: { projectId:"project-1",status:"connected",provider:"clickup",accountLabel: "Orchestra ClickUp" }
      },
      {
        id: "msg-zoho-1",
        threadId: "thread-zoho-1",
        provider: "zoho_crm",
        senderLabel: "Zoho CRM",
        bodyText: "Zoho CRM Deals evidence says Enterprise pilot is blocked on security review.",
        sentAt: new Date("2026-05-30T08:30:00.000Z"),
        projectId:"project-1",isDeletedByProvider:false,
        thread: { projectId:"project-1",provider:"zoho_crm",connectorId:"connector",subject: "Enterprise pilot", threadUrl: null },
        connectorId:"connector",connector: { projectId:"project-1",status:"connected",provider:"zoho_crm",accountLabel: "Orchestra Zoho CRM" }
      }
    ]);
    prisma.socratesMessage.findMany.mockResolvedValue([
      {
        id: "soc-1", role:"user",answerPayloadJson:null,
        sessionId: "session-1",
        content: "What changed this week?",
        createdAt: new Date("2026-05-30T07:00:00.000Z"),
        session: { user: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" } }
      }
    ]);
    prisma.projectEditorConnector.findMany.mockResolvedValue([
      {
        id: "vscode-1",
        label: "Karthik VS Code",
        status: "connected",
        lastUsedAt: new Date("2026-05-30T06:00:00.000Z"),
        updatedAt: new Date("2026-05-30T06:00:00.000Z"),
        createdAt: new Date("2026-05-29T06:00:00.000Z"),
        user: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" }
      }
    ]);
    prisma.document.findMany.mockResolvedValue([
      {
        id: "doc-1",
        title: "MVP PRD",
        kind: "prd",
        currentVersionId: "version-1",
        createdAt: new Date("2026-05-30T05:00:00.000Z"),
        uploader: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" },
        versions: [{ id: "version-1", status: "ready" }]
      }
    ]);
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      {
        id: "gh-1",
        evidenceType: "github_commit",
        repositoryId:"repo",installationId:"installation", repository:{installationId:"installation"},
        repositoryLink:{repositoryId:"repo",installationId:"installation"},
        title: "Implement route",
        summary: "Commit evidence",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "orchestrav2",
        sha: "abc123",
        providerId: "abc123",
        branch: "mvp-v1",
        openTargetJson: {},
        occurredAt: new Date("2026-05-30T04:00:00.000Z"),
        createdAt: new Date("2026-05-30T04:00:00.000Z"),
        mappedUser: null,
        actorGithubLogin: "karthik"
      }
    ]);
    const timelineProposal = {
        id: "proposal-1",
        title: "Clarify login copy",
        summary: "Slack-derived change needs review",
        proposalType: "clarification",
        status: "needs_review",
        sourceMessageCount: 1,
        lineageJson: { __lineage: { v: 1, refs: [
          { kind: "message", id: "msg-1", hash: "clickup-review" },
          { kind: "document_section", id: "section-1" }
        ] } },
        oldUnderstandingJson: { text: "Old" },
        newUnderstandingJson: { text: "New" },
        createdAt: new Date("2026-05-30T03:00:00.000Z"),
        updatedAt: new Date("2026-05-30T03:00:00.000Z"),
        acceptedAt: null,
        accepter: null,
        links: [
          { linkType: "message", linkRefId: "msg-1" },
          { linkType: "document_section", linkRefId: "section-1" }
        ]
      };
    prisma.specChangeProposal.findMany.mockImplementation(async ({select}:any) => select ?
      [timelineProposal,{id:"proposal-2",sourceMessageCount:0,links:[]}] : [timelineProposal]);
    prisma.liveDocSectionRevision.findMany.mockResolvedValue([
      { ...bindRevision({
        id: "revision-1", projectId: "project-1", actorUserId: "user-1", sourceDocumentVersionId: "version-1",
        lineageJson: { __lineage: { v: 1, refs: [
          { kind: "document_version", id: "version-1", hash: "version-checksum", revision: 1 },
          { kind: "document_section", id: "section-2", hash: "version-1", revision: 1 }
        ] } },
        proposalId: "proposal-2",
        eventType: "proposal_accepted",
        sectionKey: "doc:section-2",
        documentSectionId: "section-2",
        sourceDocumentId: "doc-1",
        previousContent: "Old text",
        nextContent: "New text",
        changeSummary: "Accepted update",
        createdAt: new Date("2026-05-30T02:00:00.000Z")
      }),
        actor: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" },
        proposal: {
          id: "proposal-2",
          projectId: "project-1",
          status: "accepted",
          acceptedBy: "user-1",
          title: "Accepted update",
          summary: "Accepted from review", newUnderstandingJson: { text: "New text" },
          acceptedAt: new Date("2026-05-30T02:00:00.000Z"),
          accepter: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" },
          links: [{ linkType: "document_section", linkRefId: "section-2" }]
        }
      }
    ]);

    const result = await service.listTimeline("project-1", "user-1", { view: "detailed", limit: 20 });

    expect(prisma.socratesMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { role: "user", session: { projectId: "project-1", userId: "user-1" } }
    }));
    expect(result.items.map((item) => item.source)).toEqual([
      "manual",
      "microsoft_teams",
      "zoho_crm",
      "clickup",
      "socrates",
      "vscode",
      "document",
      "github",
      "approval",
      "approval"
    ]);
    expect(result.items.find((item) => item.source === "zoho_crm")).toMatchObject({
      title: "Enterprise pilot",
      metadataSummary: "Zoho CRM account: Orchestra Zoho CRM"
    });
    expect(result.items.find((item) => item.source === "microsoft_teams")).toMatchObject({
      title: "Launch channel",
      metadataSummary: "Microsoft Teams account: Orchestra Teams"
    });
    expect(result.items.find((item) => item.proposalId === "proposal-1")?.status).toBe("pending");
    expect(result.items.find((item) => item.id === "livedoc:revision-1")?.status).toBe("accepted");
    expect(JSON.stringify(result.items)).not.toMatch(/mock|sample|demo/i);
    expect(prisma.document.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: "project-1", archivedAt: null } })
    );
  });

  it("accepts every provider-derived timeline filter without relabeling it as manual", () => {
    for (const source of ["zoho_mail", "zoho_cliq", "zoho_crm"] as const) {
      expect(timelineQuerySchema.parse({ source }).source).toBe(source);
    }
  });

  it("stores provider source hints as manual references and records an audit event", async () => {
    const { prisma, auditService, service } = createService();
    prisma.projectEvent.create.mockResolvedValue({
      id: "event-1", source:"manual", updatedAt:now,
      title: "Reference GitHub discussion",
      description: "Manual note",
      eventType: "other",
      startsAt: now,
      createdAt: now,
      linkedRefType: "manual_github_reference",
      linkedRefId: "abc123",
      creator: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" }
    });

    const event = await service.createManualEvent("project-1", "user-1", {
      title: "Reference GitHub discussion",
      description: "Manual note",
      source: "github",
      sourceRef: "abc123",
      tier: "atomic"
    });

    expect(prisma.projectEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          source: "manual",
          linkedRefType: "manual_github_reference",
          linkedRefId: "abc123"
        })
      })
    );
    expect(event.source).toBe("manual");
    expect(event.metadataSummary).toContain("not provider-originated");
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "project_timeline_event_created",
        payload: expect.objectContaining({ spoofingPolicy: "stored_as_manual_reference" })
      })
    );
  });

  it("keeps communication evidence visible in all-source timeline even when newer GitHub rows dominate the limit", async () => {
    const { prisma, service } = createService();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `gh-${index}`,
        evidenceType: "github_commit",
        repositoryId:"repo",installationId:"installation", repository:{installationId:"installation"},
        repositoryLink:{repositoryId:"repo",installationId:"installation"},
        title: `Commit ${index}`,
        summary: "GitHub evidence",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "orchestrav2",
        sha: `sha-${index}`,
        providerId: `sha-${index}`,
        branch: "mvp-beta-beta",
        openTargetJson: {},
        occurredAt: new Date(`2026-05-30T09:${String(59 - index).padStart(2, "0")}:00.000Z`),
        createdAt: new Date(`2026-05-30T09:${String(59 - index).padStart(2, "0")}:00.000Z`),
        mappedUser: null,
        actorGithubLogin: "karthik"
      }))
    );
    prisma.communicationMessage.findMany.mockResolvedValue([
      {
        id: "slack-1",
        threadId: "thread-slack",
        provider: "slack",
        senderLabel: "Sarah PM",
        bodyText: "Slack says GitHub and PRD evidence should be combined.",
        sentAt: new Date("2026-05-30T08:00:00.000Z"),
        projectId:"project-1",isDeletedByProvider:false,
        thread: { projectId:"project-1",provider:"slack",connectorId:"connector",subject: "Release readiness", threadUrl: null },
        connectorId:"connector",connector: { projectId:"project-1",status:"connected",provider:"slack",accountLabel: "Slack workspace" }
      },
      {
        id: "clickup-1",
        threadId: "thread-clickup",
        provider: "clickup",
        senderLabel: "Maya QA",
        bodyText: "ClickUp acceptance criteria require PM Watchtower visibility.",
        sentAt: new Date("2026-05-30T07:59:00.000Z"),
        projectId:"project-1",isDeletedByProvider:false,
        thread: { projectId:"project-1",provider:"clickup",connectorId:"connector",subject: "CU-142", threadUrl: null },
        connectorId:"connector",connector: { projectId:"project-1",status:"connected",provider:"clickup",accountLabel: "ClickUp workspace" }
      }
    ]);

    const result = await service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });

    expect(result.items).toHaveLength(5);
    expect(result.items.some((item) => item.source === "slack")).toBe(true);
    expect(result.items.some((item) => item.source === "clickup")).toBe(true);
  });

  it("denies client manual timeline event creation", async () => {
    const { projectService, service } = createService();
    projectService.ensureProjectAccess.mockResolvedValue({ projectRole: "client", isActive: true });

    await expect(
      service.createManualEvent("project-1", "client-1", {
        title: "Client note",
        source: "manual",
        tier: "atomic"
      })
    ).rejects.toMatchObject(new AppError(403, "Manager or developer access required", "timeline_event_create_denied"));
  });

  it("denies project-role clients from internal timeline reads", async () => {
    const { prisma, projectService, service } = createService();
    projectService.ensureProjectMemberCanUseSocrates.mockRejectedValue(
      new AppError(403, "Project access denied", "project_access_denied")
    );

    await expect(service.listTimeline("project-1", "client-1", { view: "summary", limit: 5 })).rejects.toMatchObject({
      statusCode: 403,
      code: "project_access_denied"
    });
    expect(prisma.projectEvent.findMany).not.toHaveBeenCalled();
  });

  it("serves repeated timeline reads from the aggregate cache after access is checked", async () => {
    const { prisma, projectService, service } = createService();
    prisma.projectEvent.findMany.mockResolvedValue([
      {
        id: "event-1", source:"manual", updatedAt:now,
        title: "Cached timeline note",
        description: null,
        eventType: "other",
        startsAt: now,
        createdAt: now,
        linkedRefType: null,
        linkedRefId: null,
        creator: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" }
      }
    ]);

    await service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });
    await service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });

    expect(projectService.ensureProjectMemberCanUseSocrates).toHaveBeenCalledTimes(2);
    expect(prisma.projectEvent.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.communicationMessage.findMany).toHaveBeenCalledTimes(1);
  });

  it("invalidates cached timeline aggregates after creating a manual event", async () => {
    const { prisma, service } = createService();
    prisma.projectEvent.create.mockResolvedValue({
      id: "event-2",
      title: "New manual decision",
      description: null,
      eventType: "other",
      startsAt: now,
      createdAt: now,
      linkedRefType: null,
      linkedRefId: null,
      creator: { id: "user-1", displayName: "Karthik Ramesh", email: "k@example.com", workspaceRoleDefault: "manager" }
    });

    await service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });
    await service.createManualEvent("project-1", "user-1", {
      title: "New manual decision",
      source: "manual",
      tier: "atomic"
    });
    await service.listTimeline("project-1", "user-1", { view: "summary", limit: 5 });

    expect(prisma.projectEvent.findMany).toHaveBeenCalledTimes(2);
  });
});
