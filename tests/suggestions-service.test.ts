import { describe, expect, it, vi } from "vitest";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { AppError } from "../src/app/errors.js";
import { SuggestionsService } from "../src/modules/suggestions/suggestions.service.js";

describe("SuggestionsService", () => {
  it("surfaces selected Notion document evidence in Watchtower without fake pages", async () => {
    const notionResource = {
      id: "notion-resource-1",
      projectId: "project-1",
      providerResourceId: "notion-page-1",
      resourceType: "page",
      connector: { projectId: "project-1", status: "connected" },
      documentVersion: { documentId: "doc-notion-1" },
      title: "Launch scope notes",
      url: "https://www.notion.so/launch-scope-notes",
      indexStatus: "indexed",
      documentId: "doc-notion-1",
      documentVersionId: "version-notion-1",
      lastEditedAt: new Date("2026-06-01T09:00:00.000Z"),
      lastIndexedAt: new Date("2026-06-01T09:05:00.000Z"),
      updatedAt: new Date("2026-06-01T09:05:00.000Z")
    };
    const notionSection = {
      parseRevision: 1,
      id: "section-notion-1",
      projectId: "project-1",
      documentVersionId: "version-notion-1",
      title: "Approval notes",
      text: "Design team requested scope review and approval before changing onboarding copy.",
      anchorId: "approval-notes",
      createdAt: new Date("2026-06-01T09:06:00.000Z"),
      updatedAt: new Date("2026-06-01T09:06:00.000Z")
    };
    const version = { id: notionSection.documentVersionId, document: { currentVersionId: notionSection.documentVersionId },
      sourceLabel: "notion", parseRevision: 1, sections: [notionSection], checksumSha256: "checksum" };
    const prisma = {
      $transaction: vi.fn(async (callback: any) => callback(prisma)),
      documentVersion: { findMany: vi.fn().mockResolvedValue([version]) },
      project: {
        findFirstOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" })
      },
      specChangeProposal: {
        findMany: vi.fn().mockResolvedValue([])
      },
      messageInsight: {
        findMany: vi.fn().mockResolvedValue([])
      },
      threadInsight: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectEvent: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectCalendarConnection: {
        findMany: vi.fn().mockResolvedValue([])
      },
      document: {
        count: vi.fn().mockResolvedValue(1)
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([notionSection])
      },
      projectDriveConnection: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectDriveFile: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectNotionResource: {
        findMany: vi.fn().mockResolvedValue([notionResource])
      },
      projectDriveSyncRun: {
        findMany: vi.fn().mockResolvedValue([])
      },
      socratesMessage: {
        findMany: vi.fn().mockResolvedValue([])
      },
      gitHubRepositoryProjectLink: {
        findMany: vi.fn().mockResolvedValue([])
      },
      gitHubSyncRun: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectEditorConnector: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectResponsibility: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ project: { orgId: "org-1" }, projectRole: "manager" }),
        findMany: vi.fn().mockResolvedValue([])
      },
      projectSuggestionAction: {
        findMany: vi.fn().mockResolvedValue([])
      },
      gitHubEngineeringEvidence: {
        findMany: vi.fn().mockResolvedValue([])
      }
    };
    const service = new SuggestionsService(
      prisma as any,
      { ensureProjectMemberCanUseSocrates: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      {} as any,
      {} as any
    );

    const response = await service.list("project-1", { userId: "manager-1", orgId: "org-1" }, { limit: 20, offset: 0, refresh: true } as any);
    expect(prisma.socratesMessage.findMany).not.toHaveBeenCalled();

    expect(response.sourceStates.notion).toMatchObject({ state: "ready", label: "Notion" });
    const notionSuggestion = response.items.find((item) => item.detectorKey === "notion_doc_review_signal");
    expect(notionSuggestion).toBeTruthy();
    expect(notionSuggestion?.sourceRefs[0]).toMatchObject({
      type: "notion_document",
      id: "section-notion-1",
      label: "Launch scope notes"
    });
    expect(notionSuggestion?.evidence[0].openTarget).toMatchObject({
      targetType: "document_section",
      targetRef: {
        documentId: "doc-notion-1",
        documentVersionId: "version-notion-1",
        sectionId: "section-notion-1",
        notionResourceId: "notion-resource-1"
      }
    });
    expect(prisma.projectNotionResource.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId: "project-1" },
        take: 80
      })
    );
    const actor = { userId: "manager-1", orgId: "org-1" };
    const query = { limit: 20, offset: 0, refresh: false } as any;
    expect((await service.list("project-1", actor, query)).items.length).toBe(1);
    notionResource.connector.status = "revoked";
    const withdrawn = await service.list("project-1", actor, query);
    expect(withdrawn.items).toHaveLength(0);
    expect(withdrawn.sourceStates.notion.state).toBe("empty");
    expect(withdrawn.sourceStates.documents.state).toBe("empty");
    expect(withdrawn.countsByCategory.spec_drift).toBe(0);
    expect(JSON.stringify(withdrawn)).not.toContain(notionResource.title);
    await expect(service.get("project-1", notionSuggestion!.id, actor)).rejects.toMatchObject({ code: "suggestion_not_found" });
  });

  it("surfaces Microsoft Teams insights as native communication evidence", async () => {
    const thread = { id: "teams-thread-1", provider: "microsoft_teams", connectorId: "teams-connector", subject: "Delivery" };
    const message = { id: "teams-message-1", bodyHash: "source-hash", provider: thread.provider, connectorId: thread.connectorId,
      projectId: "project-1", isDeletedByProvider: false, connector: { provider: thread.provider, projectId: "project-1", status: "connected" },
      thread: { ...thread, projectId: "project-1" } };
    const teamsInsight = {
      evidenceJson: { __lineage: { v: 1, refs: [
        { kind: "message", id: message.id, hash: message.bodyHash },
        { kind: "thread_subject", id: thread.id, hash: lineageDigest(thread) }
      ] } },
      bodyHash: message.bodyHash, connectorId: thread.connectorId,
      thread: { ...thread, projectId: "project-1" },
      id: "teams-insight-1",
      projectId: "project-1",
      provider: "microsoft_teams",
      insightType: "requirement_change",
      summary: "Teams thread says onboarding approval needs a manager checkpoint before launch.",
      confidence: 0.84,
      messageId: "teams-message-1",
      threadId: "teams-thread-1",
      createdAt: new Date("2026-06-01T10:00:00.000Z")
    };
    const actions: any[] = [];
    const prisma = {
      $transaction: vi.fn(async (callback: any) => callback(prisma)),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "member", projectRole: "manager", isActive: true }]),
      communicationThread: { findMany: vi.fn().mockResolvedValue([thread]) },
      communicationMessage: { findMany: vi.fn().mockResolvedValue([message]) },
      documentVersion: { findMany: vi.fn().mockResolvedValue([]) },
      project: {
        findUnique: vi.fn().mockResolvedValue({ orgId: "org-1" }),
        findFirstOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" })
      },
      specChangeProposal: {
        create: vi.fn(async ({data}) => ({...data, id: "new-proposal"})),
        findMany: vi.fn().mockResolvedValue([])
      },
      messageInsight: {
        findMany: vi.fn().mockResolvedValue([teamsInsight])
      },
      threadInsight: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectEvent: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectCalendarConnection: {
        findMany: vi.fn().mockResolvedValue([])
      },
      document: {
        count: vi.fn().mockResolvedValue(0)
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([])
      },
      projectDriveConnection: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectDriveFile: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectNotionResource: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectDriveSyncRun: {
        findMany: vi.fn().mockResolvedValue([])
      },
      socratesMessage: {
        findMany: vi.fn().mockResolvedValue([])
      },
      gitHubRepositoryProjectLink: {
        findMany: vi.fn().mockResolvedValue([])
      },
      gitHubSyncRun: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectEditorConnector: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectResponsibility: {
        findMany: vi.fn().mockResolvedValue([])
      },
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ project: { orgId: "org-1" }, projectRole: "manager" }),
        findMany: vi.fn().mockResolvedValue([])
      },
      projectSuggestionAction: {
        findMany: vi.fn().mockResolvedValue(actions),
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn(async ({ create }) => {
          const action = { ...create, id: "action-" + actions.length, createdAt: new Date() };
          actions.push(action);
          return action;
        })
      },
      gitHubEngineeringEvidence: {
        findMany: vi.fn().mockResolvedValue([])
      }
    };
    const ask = vi.fn().mockResolvedValue({ sessionId: "private-session", messageId: "private-message" });
    const timeline = vi.fn().mockResolvedValue({ id: "manual:event" });
    const service = new SuggestionsService(
      prisma as any,
      { ensureProjectMemberCanUseSocrates: vi.fn(), ensureProjectTruthApprover: vi.fn(), ensureProjectMemberCanMutate: vi.fn() } as any,
      { record: vi.fn(), recordWithClient: vi.fn() } as any,
      { createManualEvent: timeline } as any,
      { askV1ProjectMemory: ask } as any
    );

    const response = await service.list("project-1", { userId: "manager-1", orgId: "org-1" }, { limit: 20, offset: 0, refresh: true } as any);

    expect(response.sourceStates.microsoft_teams).toMatchObject({ state: "ready", label: "Microsoft Teams" });
    expect(response.sourceStates.slack).toMatchObject({ state: "empty", label: "Slack" });
    const teamsSuggestion = response.items.find((item) => item.detectorKey === "microsoft_teams_spec_drift");
    expect(teamsSuggestion).toBeTruthy();
    expect(teamsSuggestion?.title).toContain("Microsoft Teams evidence needs review");
    expect(teamsSuggestion?.sourceRefs[0]).toMatchObject({
      type: "microsoft_teams_message",
      id: "teams-insight-1"
    });
    expect(teamsSuggestion?.evidence[0].openTarget).toMatchObject({
      targetType: "message_insight",
      targetRef: {
        provider: "microsoft_teams",
        messageId: "teams-message-1",
        threadId: "teams-thread-1"
      }
    });
    const actor = { userId: "manager-1", orgId: "org-1" };
    const id = teamsSuggestion!.id;
    const followUp = await service.askSocrates("project-1", id, actor);
    const expected = expect.objectContaining({ v: 1, refs: expect.arrayContaining([
      expect.objectContaining({ kind: "message_insight", id: teamsInsight.id }),
      expect.objectContaining({ kind: "message", id: message.id, hash: message.bodyHash })
    ]) });
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ promptLineage: expected }));
    expect(JSON.stringify(followUp)).not.toContain("__lineage");
    const peer = await service.get("project-1", id, { ...actor, userId: "other-manager" });
    expect(peer.actionHistory).toHaveLength(0);
    expect(JSON.stringify(peer)).not.toContain("private-session");
    const review = await service.createReviewItem("project-1", id, actor);
    expect(prisma.specChangeProposal.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      status: "needs_review", sourceMessageCount: 0, lineageJson: { __lineage: expected }
    }) }));
    expect(JSON.stringify(review)).not.toContain("__lineage");
    await service.promoteToTimeline("project-1", id, actor);
    expect(timeline).toHaveBeenCalledWith("project-1", actor.userId, expect.objectContaining({
      source: "manual", linkedRefType: "suggestion", linkedRefId: id
    }), { lineage: expected, tx: prisma });
    message.bodyHash = "replaced";
    const withdrawn = await service.list("project-1", actor, { limit: 20, offset: 0 } as any);
    expect(withdrawn.items).toHaveLength(0);
    expect(withdrawn.sourceStates.microsoft_teams.state).toBe("empty");
    await expect(service.askSocrates("project-1", id, actor)).rejects.toMatchObject({ code: "suggestion_not_found" });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("denies project-role clients from internal Watchtower reads and Socrates follow-up", async () => {
    const projectService = {
      ensureProjectMemberCanUseSocrates: vi
        .fn()
        .mockRejectedValue(new AppError(403, "Project access denied", "project_access_denied"))
    };
    const service = new SuggestionsService(
      {} as any,
      projectService as any,
      { record: vi.fn() } as any,
      {} as any,
      {} as any
    );

    await expect(
      service.list("project-1", { userId: "client-1", orgId: "org-1" }, { limit: 50, offset: 0 } as any)
    ).rejects.toMatchObject({ statusCode: 403, code: "project_access_denied" });
    await expect(
      service.askSocrates("project-1", "suggestion-1", { userId: "client-1", orgId: "org-1" })
    ).rejects.toMatchObject({ statusCode: 403, code: "project_access_denied" });
  });
});
