import { bindRevision } from "../src/lib/retrieval/revision-identity.js";
import { stableBodyHash } from "../src/lib/communications/idempotency.js";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { LiveDocService } from "../src/modules/live-doc/service.js";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";

const liveDocSource = { __lineage: { v: 1, refs: [{ kind: "artifact", id: "live-doc-1",
  hash: lineageDigest({ __lineage: { v: 1, refs: [] } }) }] } };

const productBrainPayload = {
  __lineage: { v: 1, refs: [] },
  whatTheProductIs: "A project brain for client-facing software teams.",
  whoItIsFor: ["Managers", "Developers"],
  mainFlows: ["Collect source docs", "Accept reviewed changes"],
  modules: ["Dashboard", "Product Brain", "Live Doc Viewer"],
  constraints: ["Only accepted changes become truth"],
  integrations: ["Slack", "Gmail"],
  unresolvedAreas: ["None"],
  acceptedDecisions: [],
  recentAcceptedChanges: [],
  evidenceRefs: []
};

describe("LiveDocService", () => {
  let prisma: any;
  let projectService: any;
  let auditService: any;
  let changeProposalService: any;
  let generationProvider: any;
  let service: LiveDocService;

  beforeEach(() => {
    prisma = {
      projectMember: { findFirst: vi.fn(async () => ({ projectRole: "manager", project: { orgId: "org-1" } })) },
      projectDiagram: { findMany: vi.fn(async () => [{ id: "diagram-1", source: "user_created",
        linkedDocumentSectionIdsJson: [], linkedBrainNodeIdsJson: [], linkedContextEntryIdsJson: [] }]) },
      artifactVersion: {
        findMany: vi.fn(async () => ["brain-1", "live-doc-1", "artifact-1"].map(id => ({
          id, status: "accepted", payloadJson: id === "brain-1" ? productBrainPayload : { __lineage: { v: 1, refs: [] } }
        }))),
        findFirst: vi.fn(),
        updateMany: vi.fn(),
        create: vi.fn()
      },
      projectLiveDocSource: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn()
      },
      documentVersion: {
        findFirst: vi.fn(),
        findMany: vi.fn(async () => [{ id: "ver-1", checksumSha256: "test-version", parseRevision: 2,
          document: { currentVersionId: "ver-1" } }])
      },
      brainNode: { findMany: vi.fn(async () => [{ id: "node-1", artifactVersionId: "brain-1", sectionLinks: [] }]) },
      documentSection: {
        findMany: vi.fn(async () => [])
      },
      specChangeProposal: {
        findMany: vi.fn(async (args: any) => args.where.id?.in ?
          ["proposal-1", "proposal-pending", "proposal-rejected"].map(id => ({ id, sourceMessageCount: 0, links: [] })) : [])
      },
      specChangeLink: {
        findMany: vi.fn(async () => [])
      },
      decisionRecord: {
        findMany: vi.fn(async () => [])
      },
      communicationMessage: {
        findMany: vi.fn(async () => [])
      },
      liveDocSectionRevision: {
        upsert: vi.fn(),
        create: vi.fn(),
        findMany: vi.fn(async () => [])
      },
      liveDocSectionDraft: {
        findUnique: vi.fn(),
        create: vi.fn(),
        findMany: vi.fn(async () => [])
      },
      liveDocComment: {
        create: vi.fn(),
        findMany: vi.fn(async () => [])
      },
      liveDocSectionDiagram: {
        findMany: vi.fn(async () => [])
      },
      projectCodingRequirements: {
        findMany: vi.fn(async () => [{ id: "coding-1", artifactVersionId: "artifact-1", mermaidDiagramId: "diagram-1" }]),
        findFirst: vi.fn(async () => null)
      },
      project: {
        findUnique: vi.fn(async () => ({ orgId: "org-1" })),
        findUniqueOrThrow: vi.fn(async () => ({ id: "project-1", orgId: "org-1", name: "Project Alpha" }))
      },
      $queryRaw: vi.fn(async () => [{ projectRole: "manager" }]),
      $transaction: vi.fn(async (callback: (tx: any) => Promise<any>) => callback(prisma))
    };

    projectService = {
      ensureProjectAccess: vi.fn(async () => ({ projectRole: "manager", project: { orgId: "org-1" } }))
    };
    auditService = {
      record: vi.fn(async () => undefined),
      recordWithClient: vi.fn(async () => undefined)
    };
    changeProposalService = {
      stageSystemProposal: vi.fn(async () => ({ id: "proposal-1", eventType: "change_proposal_created" })),
      finishSystemProposal: vi.fn(async () => ({
        id: "proposal-1",
        title: "Live doc update: Product Overview",
        status: "needs_review"
      }))
    };
    generationProvider = {
      generateObject: vi.fn(async ({ fallback }: { fallback: () => unknown }) => fallback())
    };

    service = new LiveDocService(prisma, generationProvider, projectService, auditService, changeProposalService);
  });

  function slackEvidence(change = "valid") {
    const createdAt = new Date("2026-05-29T01:00:00.000Z");
    const bodyText = "For onboarding, manager approval is required before activation.";
    const message = {
      id: "message-1", threadId: "thread-1", senderLabel: "PM", sentAt: createdAt,
      bodyText, bodyHash: stableBodyHash(bodyText), bodyHtml: null, provider: "slack",
      projectId: "project-1", connectorId: "connector", isDeletedByProvider: false,
      providerMessageId: "C123:1", providerPermalink: "https://example.slack.com/archives/C123/p1",
      thread: { projectId: "project-1", connectorId: "connector", provider: "slack" },
      connector: { projectId: "project-1", status: "connected", provider: "slack",
        credentialsRef: null, configJson: { desktop: true, channelIds: ["C123"] } }
    };
    const proposal = {
      id: "proposal-1", title: "Update onboarding requirement",
      summary: "Slack clarified that manager approval is required.",
      status: "needs_review", sourceMessageCount: 1, acceptedAt: null, createdAt, accepter: null,
      oldUnderstandingJson: { text: "Approval optional" }, newUnderstandingJson: { text: "Manager approval required" },
      lineageJson: { __lineage: { v: 1, refs: [
        { kind: "message", id: message.id, hash: message.bodyHash },
        { kind: "document_section", id: "section-1", hash: "ver-1", revision: 2 }
      ] } },
      links: [
        { id: "link-1", linkType: "message", linkRefId: "message-1", projectId: "project-1", relationship: "source" },
        { id: "link-2", linkType: "document_section", linkRefId: "section-1", projectId: "project-1", relationship: "affected" }
      ]
    };
    const brainId = "11111111-1111-1111-1111-111111111111";
    const artifact = { id: "live-doc-1", status: "accepted", payloadJson: {
      generatedFromProductBrainId: brainId, sourceRefs: [], sections: [{
        sectionKey: "overview", sectionLabel: "Overview", type: "body", anchorId: "overview",
        content: "The approved overview", sourceRefs: [{refType:"change_proposal",refId:proposal.id,label:proposal.title}]
      }], __lineage: { v:1, refs:[{kind:"artifact", id:brainId, hash:lineageDigest(productBrainPayload)}] }
    }};
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue(artifact);
    const observed = vi.fn();
    prisma.artifactVersion.findMany.mockImplementation(async () => observed.mock.calls.length && change === "artifact"
      ? [] : [artifact, {id:brainId,status:"accepted",payloadJson:productBrainPayload}]);
    prisma.documentSection.findMany.mockResolvedValue([{id:"section-1",documentVersionId:"ver-1",parseRevision:2}]);
    prisma.specChangeProposal.findMany.mockImplementation(async ({select}: any) => select ? [{
      ...proposal,
      ...(observed.mock.calls.length && change === "modified review" ? {summary:"New wording"} : {}),
      links:proposal.links.map(({id: _id, ...link}) => link)
    }] : [proposal]);
    let sessionRechecked = false, sessionLost = false;
    prisma.refreshToken = { findFirst: vi.fn(async () => {
      if (observed.mock.calls.length) sessionRechecked = true;
      return sessionLost || (sessionRechecked && change === "logout") ? null : {id:"session"};
    }) };
    prisma.communicationMessage.findMany.mockImplementation(async ({select}: any) => {
      // The initial grant sees the original record. Mutate either exactly
      // when the excerpt is fetched, or afterward during final authorization.
      const current = structuredClone(message);
      if (select?.bodyText) {
        observed();
        if (change === "edit" || change === "wrong hash") current.bodyText = "Unreviewed replacement";
        if (change === "edit") current.bodyHash = stableBodyHash(current.bodyText);
        if (change === "channel") current.connector.configJson.channelIds = [];
        if (change === "removed") return [];
      } else if (observed.mock.calls.length && change === "late withdrawal") current.connector.configJson.channelIds = [];
      else if (sessionRechecked && change === "late logout") sessionLost = true;
      return [current];
    });
    return observed;
  }

  it("lists communication-derived change markers with Slack provenance", async () => {
    slackEvidence();
    const markers = await service.listChangeMarkers("project-1", "manager-1");

    expect(projectService.ensureProjectAccess).toHaveBeenCalledWith("project-1", "manager-1");
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      proposalId: "proposal-1",
      status: "pending",
      documentSectionId: "section-1",
      sourceMessages: [
        expect.objectContaining({
          messageId: "message-1",
          threadId: "thread-1",
          providerPermalink: "https://example.slack.com/archives/C123/p1"
        })
      ]
    });
  });

  for (const surface of ["markers", "provenance"]) {
    const cases = ["edit", "wrong hash", "channel", "late withdrawal", "modified review", "removed", "logout", "late logout"];
    if (surface === "provenance") cases.push("artifact");
    it.each(cases)("rejects " + surface + " after %s between authorization and excerpt return", async change => {
      const observed = slackEvidence(change);
      const result = withAuthenticatedRequest({ userId: "manager-1", orgId: "org-1", sessionId: "session" }, () =>
        surface === "markers" ? service.listChangeMarkers("project-1", "manager-1")
          : service.getSectionProvenance("project-1", "overview", "manager-1"));
      await expect(result).rejects.toMatchObject({ code: "source_access_changed" });
      expect(observed).toHaveBeenCalledOnce();
    });
  }

  it("retains valid Slack excerpts and open targets in section provenance", async () => {
    const observed = slackEvidence();
    const row = await service.getSectionProvenance("project-1", "overview", "manager-1");
    expect(observed).toHaveBeenCalledOnce();
    expect(row.linkedMessageRefs).toMatchObject([{messageId:"message-1", excerpt:"For onboarding, manager approval is required before activation."}]);
    expect(row.openTargets.messages).toMatchObject([{targetRef:{messageId:"message-1",threadId:"thread-1"}}]);
  });

  it.each([
    { eventType: "proposal_created", status: "accepted", approved: false, stamped: true },
    { eventType: "proposal_rejected", status: "accepted", approved: false, stamped: true },
    { eventType: "proposal_accepted", status: "accepted", approved: false, stamped: false },
    { eventType: "proposal_accepted", status: "rejected", approved: false, stamped: true },
    { eventType: "proposal_accepted", status: "accepted", approved: true, stamped: true }
  ] as const)("attributes $eventType only to a complete recorded approval ($status, stamped=$stamped)", async test => {
    const at = new Date("2026-05-31T10:00:00Z");
    prisma.liveDocSectionRevision.findMany.mockResolvedValue([bindRevision({
      id: "revision-1", artifactVersionId: "live-doc-1", sectionKey: "overview", proposalId: "proposal-1",
      lineageJson: liveDocSource,
      projectId: "project-1", documentSectionId: null, nextContent: "Reviewed text",
      actorUserId: "approver", eventType: test.eventType, actor: { id: "approver", displayName: "Approver" }, createdAt: at,
      proposal: { id: "proposal-1", projectId: "project-1", title: "Initial", status: test.status, links: [], acceptedBy: "approver",
        impactSummaryJson: { changeSource: "live_doc_edit" }, newUnderstandingJson: { sectionKey: "overview", content: "Reviewed text" },
        acceptedAt: test.stamped ? at : null, accepter: { id: "approver", displayName: "Approver" } }
    })]);
    const [marker] = await service.listChangeMarkers("project-1", "manager-1");
    if (test.eventType === "proposal_accepted" && !test.approved) {
      expect(marker).toBeUndefined();
      return;
    }
    expect(marker.acceptedAt).toEqual(test.approved ? at : null);
    expect(marker.acceptedBy).toEqual(test.approved ? { userId: "approver", displayName: "Approver" } : null);
    expect(marker.status === "accepted").toBe(test.approved);
  });

  it.each(["user-1", null])("publishes artifact, full section history and audit on one client for %s", async actor => {
    prisma.artifactVersion.findFirst.mockImplementation(async ({ where }: { where: { artifactType: string } }) => {
      if (where.artifactType === "product_brain") {
        return {
          id: "brain-1",
          projectId: "project-1",
          artifactType: "product_brain",
          versionNumber: 3,
          payloadJson: productBrainPayload,
          status: "accepted",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
          changeSummary: "brain"
        };
      }

      return null;
    });
    const tx = {
      ...prisma,
      artifactVersion: { ...prisma.artifactVersion, updateMany: vi.fn(),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "live-doc-1", ...data })) },
      liveDocSectionRevision: { ...prisma.liveDocSectionRevision, upsert: vi.fn() }
    };
    prisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    const artifact = await service.refreshCurrentArtifact("project-1", actor, { reason: "test_refresh" });
    const payload = artifact.payloadJson as { sections: { sectionKey: string }[] };

    expect(artifact.id).toBe("live-doc-1");
    expect(tx.artifactVersion.create).toHaveBeenCalledOnce();
    expect(tx.artifactVersion.updateMany).toHaveBeenCalledOnce();
    expect(tx.liveDocSectionRevision.upsert).toHaveBeenCalledTimes(payload.sections.length);
    for (const [args] of tx.liveDocSectionRevision.upsert.mock.calls) {
      expect(args.create.lineageJson.__lineage.refs).toEqual([
        { kind: "artifact", id: artifact.id, hash: lineageDigest(artifact.payloadJson) }
      ]);
      expect(args.create.artifactVersionId).toBe(artifact.id);
    }
    expect(auditService.recordWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({
      eventType: "live_doc_generated", entityId: artifact.id, actorUserId: actor
    }));
    expect(prisma.liveDocSectionRevision.upsert).not.toHaveBeenCalled();
    expect(auditService.record).not.toHaveBeenCalled();
    if (!actor) expect(projectService.ensureProjectAccess).not.toHaveBeenCalled();

    // A waiting duplicate sees the winner, but must still revalidate its own
    // access. Never materialize another version for the same signature.
    if (actor) {
      const find = prisma.artifactVersion.findFirst.getMockImplementation();
      prisma.artifactVersion.findFirst.mockImplementation((args: any) =>
        args.where.artifactType === "live_doc" ? artifact : find(args));
      tx.$queryRaw.mockImplementation(async (query: TemplateStringsArray) =>
        query.join("").includes("FROM project_members") ? [] : [{ projectRole: "manager" }]);
      await expect(service.refreshCurrentArtifact("project-1", actor)).rejects.toMatchObject({code:"project_access_denied"});
      expect(tx.artifactVersion.create).toHaveBeenCalledOnce();
      expect(auditService.recordWithClient).toHaveBeenCalledOnce();
    }
  });

  it.each(["archived", "superseded", "unbound", "foreign"])("withholds %s primary sources without falling back to cached content", async reason => {
    prisma.projectLiveDocSource.findUnique.mockResolvedValue({
      documentVersionId: "v1",
      document: { projectId: "project-1", id: "doc", archivedAt: reason === "archived" ? new Date() : null,
        currentVersionId: reason === "superseded" ? "v2" : "v1" },
      documentVersion: { projectId: reason === "foreign" ? "project-2" : "project-1", documentId: "doc",
        id: "v1", status: "ready", sourceLabel: reason === "unbound" ? "google_drive" : "upload" }
    });
    await expect(service.getCurrent("project-1", "user-1")).rejects.toMatchObject({ code: "live_doc_source_refresh_required" });
    expect(prisma.documentSection.findMany).not.toHaveBeenCalled();
    expect(prisma.artifactVersion.findFirst).not.toHaveBeenCalled();
  });

  it.each(["expired", "permission", "revision", "logout", "valid"])("rechecks %s authority after the primary source audit", async change => {
    const userId = "user-1", orgId = "org-1", projectId = "project-1", documentId = "doc-1";
    const document = { projectId, id: documentId, project: { orgId }, currentVersionId: "ver-1", kind: "prd" };
    const version = { projectId, documentId, id: "ver-1", parseRevision: 2, sourceLabel: "upload", status: "ready" };
    prisma.document = { findFirst: vi.fn(async () => document) };
    prisma.documentVersion.findFirst.mockResolvedValue(version);
    prisma.projectLiveDocSource.findUnique.mockResolvedValue({
      projectId, orgId, documentId, documentVersionId: version.id, document, sourceKind: "uploaded_prd",
      setByUserId: userId, documentVersion: { ...version, parseRevision: change === "revision" ? 3 : 2 }
    });
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      expect(auditService.recordWithClient).toHaveBeenCalledOnce();
      const sql = strings.join("?");
      if (sql.includes("FROM project_members")) return change === "permission" ? [] : [{projectRole:"manager"}];
      if (sql.includes("FROM refresh_tokens")) {
        if (change === "logout") return [];
        return [{ expiresAt: new Date(Date.now() + (change === "expired" ? -1 : 60_000)) }];
      }
      return [];
    });
    const result = withAuthenticatedRequest({ orgId, userId, sessionId: "session" }, () =>
      service.setPrimarySource(projectId, userId, documentId));
    if (change === "valid") await expect(result).resolves.toMatchObject({documentId, documentVersionId: version.id});
    else await expect(result).rejects.toMatchObject({code: change === "permission" ? "project_access_denied"
      : change === "revision" ? "live_doc_source_refresh_required" : "session_revoked"});
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(auditService.record).not.toHaveBeenCalled();
  });

  it("rechecks the generated document before provider dispatch after a limiter wait", async () => {
    const id = "11111111-1111-1111-1111-111111111111";
    const artifact = { id: "live-doc-1", status:"accepted", payloadJson: {
      generatedFromProductBrainId: id, sourceRefs: [], sections: [],
      __lineage: { v:1, refs:[{kind:"artifact", id, hash:lineageDigest(productBrainPayload)}] }
    }};
    prisma.artifactVersion.findMany.mockResolvedValue([artifact, {id,status:"accepted",payloadJson:productBrainPayload}]);
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue(artifact);
    const dispatch = vi.fn();
    generationProvider.generateObject.mockImplementation(async () => {
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      await verifyAiDispatch();
      dispatch();
    });
    await expect(service.generateDiagram("project-1", "user-1", { kind: "system" }))
      .rejects.toMatchObject({code:"source_access_changed"});
    expect(generationProvider.generateObject).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("returns PRD-backed sections when a primary Live Doc source exists", async () => {
    prisma.projectLiveDocSource.findUnique.mockResolvedValue({
      id: "source-1",
      orgId: "org-1",
      projectId: "project-1",
      documentId: "doc-1",
      documentVersionId: "ver-1",
      sourceKind: "uploaded_prd",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      setByUserId: "user-1",
      document: {
        projectId: "project-1",
        id: "doc-1",
        title: "Core PRD",
        kind: "prd",
        currentVersionId: "ver-1"
      },
      documentVersion: {
        projectId: "project-1", documentId: "doc-1",
        id: "ver-1",
        status: "ready",
        parseRevision: 2,
        sourceLabel: "Uploaded PRD",
        processedAt: new Date("2026-01-02T00:00:00.000Z")
      },
      setter: { id: "user-1", displayName: "Dana Manager" }
    });
    prisma.documentSection.findMany.mockResolvedValue([
      {
        id: "section-1",
        documentVersionId: "ver-1",
        projectId: "project-1",
        anchorId: "overview",
        headingPath: ["Overview"],
        pageNumber: 1,
        normalizedText: "Original overview text.",
        orderIndex: 0
      }
    ]);

    const current = await service.getCurrent("project-1", "user-1") as any;

    expect(current.sourceStatus).toBe("ready");
    expect(current.source.documentId).toBe("doc-1");
    expect(current.sections[0]).toMatchObject({
      id: "doc:section-1",
      sectionKey: "doc:section-1",
      documentSectionId: "section-1",
      sourceDocumentId: "doc-1",
      sourceDocumentVersionId: "ver-1",
      originalText: "Original overview text.",
      currentText: "Original overview text.",
      effectiveText: "Original overview text.",
      content: "Original overview text.",
      hasCurrentTruthOverlay: false,
      hasPendingReview: false
    });
  });

  it("shows communication proposals as PRD-backed review markers without changing current truth until accepted", async () => {
    prisma.projectLiveDocSource.findUnique.mockResolvedValue({
      id: "source-1",
      orgId: "org-1",
      projectId: "project-1",
      documentId: "doc-1",
      documentVersionId: "ver-1",
      sourceKind: "uploaded_prd",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      setByUserId: "user-1",
      document: { projectId: "project-1", id: "doc-1", title: "Core PRD", kind: "prd", currentVersionId: "ver-1" },
      documentVersion: { projectId: "project-1", documentId: "doc-1", id: "ver-1", status: "ready", parseRevision: 2, processedAt: new Date("2026-01-02T00:00:00.000Z") },
      setter: { id: "user-1", displayName: "Dana Manager" }
    });
    prisma.documentSection.findMany.mockResolvedValue([
      {
        id: "section-1",
        documentVersionId: "ver-1",
        projectId: "project-1",
        anchorId: "payments",
        headingPath: ["Payments"],
        pageNumber: 2,
        normalizedText: "Original payment text.",
        orderIndex: 0
      }
    ]);
    prisma.specChangeLink.findMany.mockResolvedValue([
      {
        linkRefId: "section-1",
        proposal: {
          id: "proposal-pending",
          title: "Client asked for ACH payments",
          summary: "Fireflies transcript suggests ACH support.",
          status: "needs_review",
          links: [
            { linkType: "document_section", linkRefId: "section-1" },
            { linkType: "brain_node", linkRefId: "brain-1" },
            { linkType: "message", linkRefId: "msg-1" },
            { linkType: "thread", linkRefId: "thread-1" }
          ]
        }
      },
      {
        linkRefId: "section-1",
        proposal: {
          id: "proposal-rejected",
          title: "Rejected change",
          summary: "Rejected changes are not current truth.",
          status: "rejected",
          links: [{ linkType: "document_section", linkRefId: "section-1" }]
        }
      }
    ]);

    const current = await service.getCurrent("project-1", "user-1") as any;
    const section = current.sections[0];

    expect(section.currentText).toBe("Original payment text.");
    expect(section.hasPendingReview).toBe(true);
    expect(section.pendingMarkers).toHaveLength(1);
    expect(section.pendingMarkers[0]).toMatchObject({
      markerType: "pending_review_internal_only",
      proposalId: "proposal-pending",
      affectedDocumentSectionId: "section-1",
      linkedBrainNodeIds: ["brain-1"],
      linkedMessageRefs: [{ messageId: "msg-1" }],
      linkedThreadRefs: [{ threadId: "thread-1" }]
    });
    expect(JSON.stringify(section)).not.toContain("proposal-rejected");
  });

  it("lists Live Doc review items for a mapped PRD section", async () => {
    prisma.specChangeProposal.findMany.mockResolvedValueOnce([
      {
        id: "proposal-pending",
        title: "Client asked for ACH payments",
        summary: "Fireflies transcript suggests ACH support.",
        status: "needs_review",
        proposalType: "requirement_change",
        createdAt: new Date("2026-01-03T00:00:00.000Z"),
        updatedAt: new Date("2026-01-03T00:00:00.000Z"),
        links: [
          { linkType: "document_section", linkRefId: "section-1" },
          { linkType: "brain_node", linkRefId: "brain-1" },
          { linkType: "message", linkRefId: "msg-1" },
          { linkType: "thread", linkRefId: "thread-1" }
        ],
        decisionRecord: null
      }
    ]);

    const items = await service.listReviewItems("project-1", "user-1", { sectionKey: "doc:section-1" }) as any;

    expect(prisma.specChangeProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["detected", "needs_review"] },
          links: { some: { linkType: "document_section", linkRefId: "section-1" } }
        })
      })
    );
    expect(items[0]).toMatchObject({
      proposalId: "proposal-pending",
      markerType: "pending_review_internal_only",
      sectionKeys: ["doc:section-1"],
      linkedBrainNodeIds: ["brain-1"],
      linkedMessageRefs: [{ messageId: "msg-1" }],
      linkedThreadRefs: [{ threadId: "thread-1" }]
    });
  });

  it("creates a draft revision and linked proposal when a section is edited", async () => {
    const artifact = {
      id: "live-doc-1",
      versionNumber: 1,
      payloadJson: {
        __lineage: { v: 1, refs: [] },
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "overview",
            anchorId: "overview",
            sectionLabel: "Product Overview",
            type: "highlighted",
            content: "Manager approval is required.",
            highlight: "Current accepted product truth",
            sourceRefs: []
          }
        ]
      }
    };
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue(artifact);
    prisma.artifactVersion.findMany.mockResolvedValue([{ ...artifact, status: "accepted" },
      { id: "brain-1", status: "accepted", payloadJson: productBrainPayload }]);
    prisma.documentSection.findMany.mockResolvedValue([{ id: "section-1", documentVersionId: "ver-1", parseRevision: 2 }]);
    vi.spyOn(service as any, "resolveImpact").mockResolvedValue({
      affectedDocumentSectionIds: ["section-1"],
      affectedBrainNodeIds: ["node-1"],
      communicationMessageIds: []
    });
    vi.spyOn(service as any, "getSectionHistory").mockResolvedValue({
      section: { sectionKey: "overview", sectionLabel: "Product Overview", anchorId: "overview", currentContent: "Manager approval is required." },
      revisions: [{ revisionId: "revision-1", eventType: "draft_created" }]
    });
    vi.spyOn(service as any, "getCurrent").mockResolvedValue({
      status: "review"
    });

    prisma.liveDocSectionDraft.findUnique.mockResolvedValue(null);
    prisma.liveDocSectionDraft.create.mockResolvedValue({
      id: "draft-1",
      sectionKey: "overview",
      sectionLabel: "Product Overview",
      proposedContent: "Manager approval is required and logged.",
      status: "needs_review",
      linkedProposalId: "proposal-1",
      updatedAt: new Date("2026-01-02T00:00:00.000Z")
    });

    const result = await service.patchSection("project-1", "overview", "user-1", {
      content: "Manager approval is required and logged."
    });

    expect(changeProposalService.stageSystemProposal).toHaveBeenCalledWith(
      prisma, "project-1", "org-1", "user-1", expect.objectContaining({ existingProposalId: null }), expect.any(Array), undefined);
    expect(changeProposalService.finishSystemProposal).toHaveBeenCalledOnce();
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "live_doc_section_saved" }));
    expect(prisma.liveDocSectionDraft.create).toHaveBeenCalled();
    expect(prisma.liveDocSectionRevision.create).toHaveBeenCalled();
    expect(result.draft.status).toBe("needs_review");
    expect(result.linkedProposal).toMatchObject({ id: "proposal-1" });
  });

  it("edits PRD-backed sections as drafts without mutating original document sections", async () => {
    prisma.projectLiveDocSource.findUnique.mockResolvedValue({
      id: "source-1",
      orgId: "org-1",
      projectId: "project-1",
      documentId: "doc-1",
      documentVersionId: "ver-1",
      sourceKind: "uploaded_prd",
      document: {
        projectId: "project-1",
        id: "doc-1",
        title: "Core PRD",
        kind: "prd",
        currentVersionId: "ver-1"
      },
      documentVersion: {
        projectId: "project-1", documentId: "doc-1",
        id: "ver-1",
        status: "ready",
        parseRevision: 2
      },
      setter: { id: "user-1", displayName: "Dana Manager" }
    });
    prisma.documentSection.findMany.mockResolvedValue([
      {
        id: "section-1",
        documentVersionId: "ver-1",
        projectId: "project-1",
        anchorId: "overview",
        headingPath: ["Overview"],
        pageNumber: 1,
        normalizedText: "Original overview text.",
        orderIndex: 0
      }
    ]);
    vi.spyOn(service as any, "resolveImpact").mockResolvedValue({
      affectedDocumentSectionIds: ["section-1"],
      affectedBrainNodeIds: ["node-1"],
      communicationMessageIds: []
    });
    prisma.liveDocSectionDraft.findUnique.mockResolvedValue(null);
    prisma.liveDocSectionDraft.create.mockResolvedValue({
      id: "draft-1",
      sectionKey: "doc:section-1",
      sectionLabel: "Overview",
      proposedContent: "Accepted users can invite teammates.",
      status: "needs_review",
      linkedProposalId: "proposal-1",
      updatedAt: new Date("2026-01-02T00:00:00.000Z")
    });
    prisma.documentSection.update = vi.fn();

    const result = await service.patchSection("project-1", "doc:section-1", "user-1", {
      content: "Accepted users can invite teammates."
    });

    expect(prisma.documentSection.update).not.toHaveBeenCalled();
    expect(prisma.liveDocSectionDraft.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sectionKey: "doc:section-1",
          sourceDocumentId: "doc-1",
          sourceDocumentVersionId: "ver-1",
          documentSectionId: "section-1",
          anchorId: "overview",
          baseContent: "Original overview text."
        })
      })
    );
    expect(result.draft.status).toBe("needs_review");
  });

  it("returns actor-attributed section history", async () => {
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
      id: "live-doc-1",
      versionNumber: 1,
      payloadJson: {
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "overview",
            anchorId: "overview",
            sectionLabel: "Product Overview",
            type: "highlighted",
            content: "Current truth.",
            highlight: null,
            sourceRefs: []
          }
        ]
      }
    });

    prisma.liveDocSectionRevision.findMany.mockResolvedValue([
      {
        ...bindRevision({
          id: "revision-1", projectId: "project-1", artifactVersionId: "live-doc-1",
          sectionKey: "overview", actorUserId: "user-1",
          eventType: "draft_updated",
          lineageJson: liveDocSource,
          createdAt: new Date("2026-01-03T00:00:00.000Z"),
          previousContent: "Old truth.",
          nextContent: "Current truth.",
          changeSummary: "Updated wording"
        }),
        actor: { id: "user-1", displayName: "Dana Manager" },
        proposal: null
      },
      { id: "legacy", sectionKey: "overview", artifactVersionId: "live-doc-1",
        eventType: "draft_updated", previousContent: "Old text without an original source" },
      bindRevision({ id: "wrong-source", projectId: "project-1", sectionKey: "overview", artifactVersionId: "live-doc-1",
        eventType: "draft_updated", previousContent: "A replacement binding cannot provide access",
        lineageJson: { __lineage: { v: 1, refs: [{ kind: "artifact", id: "brain-1", hash: lineageDigest(productBrainPayload) }] } } })
    ]);

    const history = await service.getSectionHistory("project-1", "overview", "user-1");

    expect(history.section.sectionKey).toBe("overview");
    expect(history.revisions.map(row => row.revisionId)).toEqual(["revision-1"]);
    expect(history.revisions[0].actor?.displayName).toBe("Dana Manager");
    expect(history.revisions[0].previousContent).toBe("Old truth.");
  });

  it.each(["match", "wrong-section", "wrong-content", "missing-grant"])(
    "applies only verified accepted edits outside the recent history window (%s)", async mode => {
      const sectionKey = "overview";
      const original = "Original overview.";
      const content = "Use a second reviewer.";
      vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
        id:"live-doc-1", versionNumber:2,
        payloadJson: { generatedFromProductBrainId:"11111111-1111-1111-1111-111111111111", sourceRefs:[],
          sections:[{ sectionKey, anchorId:sectionKey, sectionLabel:"Overview", type:"body", content:original, sourceRefs:[] }] }
      });
      const row = bindRevision({
        id:"revision-1", projectId:"project-1", sectionKey, documentSectionId:null, artifactVersionId:"live-doc-1",
        lineageJson: liveDocSource,
        actorUserId:"approver", proposalId:"proposal-1", eventType:"proposal_accepted", nextContent:content,
        proposal:{ id:"proposal-1", projectId:"project-1", title:"Approved text", status:"accepted", acceptedAt:new Date(),
          acceptedBy:mode === "missing-grant" ? null : "approver", impactSummaryJson:{changeSource:"live_doc_edit"},
          newUnderstandingJson:{sectionKey:mode === "wrong-section" ? "other" : sectionKey,
            content:mode === "wrong-content" ? "Different content." : content} }
      });
      prisma.liveDocSectionRevision.findMany.mockImplementation(async ({where, take}:any) =>
        take ? [] : (where.id || where.eventType === "proposal_accepted" ? [row] : []));
      const current = await service.getCurrent("project-1", "user-1");
      const history = await service.getSectionHistory("project-1", sectionKey, "user-1");
      const expected = mode === "match" ? content : original;
      expect(current.sections[0]?.content).toBe(expected);
      expect(history.section.currentContent).toBe(expected);
    }
  );

  it("projects overlay marker taxonomy for accepted and internal-only section state", async () => {
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
      id: "live-doc-1",
      versionNumber: 1,
      acceptedAt: new Date("2026-01-04T00:00:00.000Z"),
      createdAt: new Date("2026-01-04T00:00:00.000Z"),
      payloadJson: {
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "reporting",
            anchorId: "reporting",
            sectionLabel: "Reporting",
            type: "body",
            content: "Weekly reporting is current truth.",
            highlight: null,
            sourceRefs: [
              {
                refType: "change_proposal",
                refId: "proposal-accepted",
                label: "Weekly reporting accepted"
              },
              {
                refType: "decision_record",
                refId: "decision-accepted",
                label: "Weekly cadence decision"
              }
            ]
          }
        ]
      }
    });

    prisma.liveDocSectionDraft.findMany.mockResolvedValue([
      {
        id: "draft-1", artifactVersionId: "live-doc-1", linkedProposalId: "proposal-pending",
        sectionKey: "reporting",
        status: "needs_review",
        proposedContent: "Weekly reporting is current truth with exports.",
        updatedAt: new Date("2026-01-05T00:00:00.000Z"),
        creator: { id: "user-1", displayName: "Dana Manager" },
        linkedProposal: { id: "proposal-pending", title: "Pending export change", status: "needs_review" }
      }
    ]);

    const current = await service.getCurrent("project-1", "user-1") as any;
    const section = current.sections.find((candidate: any) => candidate.id === "reporting");

    expect(section).toBeDefined();
    if (!section) throw new Error("Expected reporting section");
    expect(section.overlayMarkers.map((marker: any) => marker.markerType)).toEqual(
      expect.arrayContaining(["accepted_change", "accepted_decision", "pending_review_internal_only"])
    );
    expect(section.overlayMarkers.find((marker: any) => marker.markerType === "pending_review_internal_only")?.visibility).toBe("internal");
  });

  it("includes active embedded diagrams in current Live Doc sections", async () => {
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
      id: "live-doc-1",
      versionNumber: 1,
      acceptedAt: new Date("2026-01-04T00:00:00.000Z"),
      createdAt: new Date("2026-01-04T00:00:00.000Z"),
      payloadJson: {
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "overview",
            anchorId: "overview",
            sectionLabel: "Product Overview",
            type: "body",
            content: "Current truth.",
            highlight: null,
            sourceRefs: []
          }
        ]
      }
    });
    prisma.liveDocSectionDiagram.findMany.mockResolvedValue([
      {
        id: "embed-1",
        sectionKey: "overview",
        sortOrder: 1,
        embeddedAt: new Date("2026-01-05T00:00:00.000Z"),
        diagram: {
          id: "diagram-1",
          title: "Overview flow",
          description: "Embedded diagram",
          diagramType: "flowchart",
          mermaidSource: "flowchart TD\n  A --> B",
          source: "user_created"
        }
      }
    ]);

    const current = await service.getCurrent("project-1", "user-1") as any;

    expect(current.sections[0].diagrams).toEqual([
      expect.objectContaining({
        id: "diagram-1",
        title: "Overview flow",
        mermaidSource: "flowchart TD\n  A --> B",
        sortOrder: 1
      })
    ]);
  });

  it("injects read-only coding requirements sections without rewriting accepted Live Doc content", async () => {
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
      id: "live-doc-1",
      versionNumber: 1,
      acceptedAt: new Date("2026-01-04T00:00:00.000Z"),
      createdAt: new Date("2026-01-04T00:00:00.000Z"),
      payloadJson: {
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "overview",
            anchorId: "overview",
            sectionLabel: "Product Overview",
            type: "body",
            content: "Accepted Live Doc content.",
            highlight: null,
            sourceRefs: []
          }
        ]
      }
    });
    prisma.projectCodingRequirements.findFirst.mockResolvedValue({
      id: "coding-1",
      projectId: "project-1",
      artifactVersionId: "artifact-1",
      mermaidDiagramId: "diagram-1",
      createdAt: new Date("2026-01-05T00:00:00.000Z"),
      artifactVersion: {
        id: "artifact-1",
        payloadJson: {
          summary: "Build authentication before dashboard.",
          modules: [
            {
              name: "Authentication",
              purpose: "Protect internal routes.",
              requirements: ["Require internal auth."],
              apis: [],
              dataModels: [],
              dependencies: [],
              risks: [],
              suggestedBuildOrder: 1,
              assumptions: [],
              unknowns: [],
              citations: [],
              openTargets: []
            }
          ],
          globalRequirements: [],
          integrationPoints: [],
          assumptions: [],
          unknowns: ["Confirm deployment target."],
          suggestedBuildOrder: [{ order: 1, moduleName: "Authentication", reason: "Auth gates internal routes.", dependencies: [] }],
          mermaid: "flowchart TD\n  auth[Authentication] --> dashboard[Dashboard]",
          citations: [],
          openTargets: [],
          generatedAt: "2026-05-19T00:00:00.000Z",
          evidenceSummary: { sourceCounts: {}, lowEvidence: false, limitations: [] }
        }
      },
      mermaidDiagram: {
        id: "diagram-1",
        title: "Main Coding Flowchart",
        diagramType: "coding_flow",
        mermaidSource: "flowchart TD\n  auth[Authentication] --> dashboard[Dashboard]",
        source: "socrates_generated",
        description: "Derived flowchart.",
        status: "active"
      }
    });

    const current = await service.getCurrent("project-1", "user-1") as any;

    expect(current.sections.find((section: any) => section.id === "overview")?.content).toBe("Accepted Live Doc content.");
    expect(current.sections.find((section: any) => section.id === "coding_requirements")?.content).toContain("Build authentication");
    expect(current.sections.find((section: any) => section.id === "main_coding_flowchart")?.diagrams[0]).toMatchObject({
      id: "diagram-1",
      diagramType: "coding_flow"
    });
    expect(current.sections.find((section: any) => section.id === "implementation_unknowns")?.content).toContain("Confirm deployment target");
  });

  it("omits deleted coding flowchart diagrams from derived Live Doc sections", async () => {
    vi.spyOn(service as any, "ensureCurrentArtifact").mockResolvedValue({
      id: "live-doc-1",
      versionNumber: 1,
      acceptedAt: new Date("2026-01-04T00:00:00.000Z"),
      createdAt: new Date("2026-01-04T00:00:00.000Z"),
      payloadJson: {
        generatedFromProductBrainId: "11111111-1111-1111-1111-111111111111",
        sourceRefs: [],
        sections: [
          {
            sectionKey: "overview",
            anchorId: "overview",
            sectionLabel: "Product Overview",
            type: "body",
            content: "Accepted Live Doc content.",
            highlight: null,
            sourceRefs: []
          }
        ]
      }
    });
    prisma.projectCodingRequirements.findFirst.mockResolvedValue({
      id: "coding-1",
      projectId: "project-1",
      artifactVersionId: "artifact-1",
      mermaidDiagramId: "diagram-1",
      createdAt: new Date("2026-01-05T00:00:00.000Z"),
      artifactVersion: {
        id: "artifact-1",
        payloadJson: {
          summary: "Build authentication before dashboard.",
          modules: [
            {
              name: "Authentication",
              purpose: "Protect internal routes.",
              requirements: ["Require internal auth."],
              apis: [],
              dataModels: [],
              dependencies: [],
              risks: [],
              suggestedBuildOrder: 1,
              assumptions: [],
              unknowns: [],
              citations: [],
              openTargets: []
            }
          ],
          globalRequirements: [],
          integrationPoints: [],
          assumptions: [],
          unknowns: [],
          suggestedBuildOrder: [{ order: 1, moduleName: "Authentication", reason: "Auth gates internal routes.", dependencies: [] }],
          mermaid: "flowchart TD\n  auth[Authentication] --> dashboard[Dashboard]",
          citations: [],
          openTargets: [],
          generatedAt: "2026-05-19T00:00:00.000Z",
          evidenceSummary: { sourceCounts: {}, lowEvidence: false, limitations: [] }
        }
      },
      mermaidDiagram: {
        id: "diagram-1",
        title: "Main Coding Flowchart",
        diagramType: "coding_flow",
        mermaidSource: "flowchart TD\n  auth[Authentication] --> dashboard[Dashboard]",
        source: "socrates_generated",
        description: "Deleted flowchart.",
        status: "deleted"
      }
    });

    const current = await service.getCurrent("project-1", "user-1") as any;
    expect(current.sections.find((section: any) => section.id === "main_coding_flowchart")?.diagrams).toEqual([]);
  });

  it("excludes provider-deleted source messages from generated live doc provenance refs", async () => {
    prisma.documentSection.findMany.mockResolvedValue([]);
    prisma.specChangeProposal.findMany.mockResolvedValue([
      {
        id: "proposal-1",
        title: "Accepted reporting change",
        links: [
          { linkType: "message", linkRefId: "msg-active" },
          { linkType: "message", linkRefId: "msg-deleted" }
        ]
      }
    ]);
    prisma.communicationMessage.findMany.mockImplementation(async ({ where }: any) => {
      const messages = [
        {
          id: "msg-active",
          senderLabel: "Client",
          bodyText: "Please add weekly reporting.",
          bodyHash: stableBodyHash("Please add weekly reporting."),
          isDeletedByProvider: false, projectId: "project-1", connectorId: "fixture", provider: "manual_import",
          connector: { projectId: "project-1", provider: "manual_import", status: "connected" },
          thread: { projectId: "project-1", provider: "manual_import", connectorId: "fixture" }
        },
        {
          id: "msg-deleted",
          senderLabel: "Client",
          bodyText: "Deleted source request.",
          isDeletedByProvider: true
        }
      ];
      const scoped = messages.filter((message) => where.id.in.includes(message.id));
      return where.isDeletedByProvider === false
        ? scoped.filter((message) => message.isDeletedByProvider === false)
        : scoped;
    });

    const compile = (hash: string) => (service as any).compileSections("project-1", {
      ...productBrainPayload,
      recentAcceptedChanges: [
        {
          proposalId: "proposal-1",
          title: "Accepted reporting change",
          summary: "Weekly reporting was accepted."
        }
      ]
    }, { v: 1, refs: [{kind:"message", id:"msg-active", hash}] });
    await expect(compile(stableBodyHash("Different reviewed text"))).rejects.toMatchObject({code:"source_access_changed"});
    const sections = await compile(stableBodyHash("Please add weekly reporting."));

    const recentChanges = sections.find((section: any) => section.sectionKey === "recent-changes");
    expect(recentChanges?.sourceRefs.filter((ref: any) => ref.refType === "message").map((ref: any) => ref.refId))
      .toEqual(["msg-active"]);
    expect(prisma.communicationMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isDeletedByProvider: false
        })
      })
    );
  });
});
