import { describe, expect, it, vi } from "vitest";
import { AuditService, redactAuditPayload } from "../src/modules/audit/service.js";

describe("audit service visibility", () => {
  it.each(["document_uploaded", "document_upload_deduplicated", "memory_document_archived"])(
    "preserves private replay data but hides withdrawn document details from %s history", async eventType => {
      const event = { eventType, orgId: "o", projectId: "p", entityType: "document" };
      const replay = { operationId: "operation", versionId: "version", checksumSha256: "checksum", parseRevision: 2 };
      const payload = { ...replay, title: "Withdrawn title", detail: { title: "Withdrawn title" } };
      const create = vi.fn();
      const findMany = vi.fn(async () => [payload, create.mock.calls[0][0].data.payloadJson].map(payloadJson =>
        ({ ...event, createdAt: new Date(), payloadJson })));
      const service = new AuditService({ auditEvent: { create, findMany } } as any);
      await service.record({ ...event, payload });
      expect(create.mock.calls[0][0].data.payloadJson).toEqual(replay);
      const history = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
      expect(history.items.map(row => row.payload)).toEqual([{}, {}]);
    });

  it.each(["truth_inbox.request_clarification", "truth_inbox.promote_to_timeline", "truth_inbox.accept"])(
    "strips free-form content and source references from historical and new %s events", async eventType => {
      const event = { eventType, orgId: "o", projectId: "p", entityType: "truth_inbox_item" };
      const payload = { sourceType: "proposal", note: "Restricted clarification", sourceId: "Restricted identifier",
        sourceFingerprint: "Restricted fingerprint", assignedUserId: "Restricted owner", until: "Restricted time",
        resultStatus: "Restricted outcome", nested: { note: "Restricted copy" } };
      const create = vi.fn();
      const findMany = vi.fn(async () => [{ ...event, createdAt: new Date(), payloadJson: payload }]);
      const service = new AuditService({ auditEvent: { create, findMany } } as any);
      await service.record({ ...event, payload });
      const history = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
      for (const value of [history.items[0].payload, create.mock.calls[0][0].data.payloadJson])
        expect(value).toEqual({ sourceType: "proposal" });
      await service.record({ ...event, payload: { sourceType: "Restricted label", readOnly: "Restricted prose" } });
      expect(create.mock.calls[1][0].data.payloadJson).toEqual({});
    });
  it.each(["change_proposal_created", "change_proposal_updated"])(
    "limits %s history and new events to reviewed metadata", async eventType => {
      const event = { eventType, orgId: "o", projectId: "p", entityType: "spec_change_proposal" };
      const payload = {
        proposalType: "clarification", title: "Orchid evidence", summary: "Orchid evidence",
        newUnderstanding: { statement: "Orchid evidence" }, externalEvidenceRefs: ["Orchid evidence"],
        communicationMessageIds: ["Orchid evidence"], affectedBrainNodeIds: ["Orchid evidence"]
      };
      const create = vi.fn();
      const findMany = vi.fn(async () => [{ ...event, createdAt: new Date(), payloadJson: payload }]);
      const service = new AuditService({ auditEvent: { create, findMany } } as any);
      await service.record({ ...event, payload });
      const history = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
      for (const value of [history.items[0].payload, create.mock.calls[0][0].data.payloadJson]) {
        expect(value).toMatchObject({ proposalType: "clarification" });
        expect(JSON.stringify(value)).not.toContain("Orchid");
      }
      await service.record({ ...event, payload: { proposalType: "Orchid evidence", source: "Orchid evidence" } });
      expect(JSON.stringify(create.mock.calls[1])).not.toContain("Orchid");
    });

  it("hides stored third-party diagnostics in historical failure events", async () => {
    const events = ["github.backfill.failed", "google_drive.connect_failed", "google_drive.sync_failed",
      "calendar_sync_failed", "socrates_action_failed"];
    const findMany = vi.fn(async () => events.map(eventType => ({ eventType, createdAt: new Date(),
      payloadJson: { provider: "Internal memo", error: "Internal memo", failureReason: "Internal memo",
        detail: "Internal memo", errorCode: "Internal memo" } })));
    const service = new AuditService({ auditEvent: { findMany } } as any);
    const result = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
    expect(result.items).toHaveLength(events.length);
    expect(JSON.stringify(result.items)).not.toContain("Internal memo");
  });

  it("shows connector revocation scope without retaining provider diagnostic prose", async () => {
    const event = { eventType: "communication_connector_revoked", orgId: "o", projectId: "p", entityType: "communication_connector" };
    const safe = { provider: "slack", providerRevoked: false };
    const payload = { ...safe, cleanupReason: "Private thread appears here", error: "Private thread appears here" };
    const create = vi.fn();
    const findMany = vi.fn(async () => [{ ...event, createdAt: new Date(), payloadJson: payload }]);
    const service = new AuditService({ auditEvent: { create, findMany } } as any);
    await service.record({ ...event, payload });
    expect(create.mock.calls[0][0].data.payloadJson).toEqual(safe);
    const history = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
    expect(history.items[0].payload).toEqual(safe);
    await service.record({ ...event, payload: { provider: "Private thread", providerRevoked: "Private thread" } });
    expect(create.mock.calls[1][0].data.payloadJson).toEqual({});
  });

  it("omits ordinary document queries on both persistence and historical projection", async () => {
    const phrase = "harbour board succession";
    const safe = { documentId: "document", versionId: "version", projectRole: "manager", resultCount: 2, limit: 20 };
    const event = { orgId: "o", projectId: "p", eventType: "search_document", entityType: "viewer" };
    const payload = { ...safe, q: phrase, query: phrase, other: { query: phrase } };
    const create = vi.fn();
    const findMany = vi.fn(async () => [{ ...event, createdAt: new Date(), payloadJson: payload }]);
    const service = new AuditService({ auditEvent: { create, findMany } } as any);
    await service.record({ ...event, payload });
    const history = await service.listProjectEvents({ orgId: "o", projectId: "p", limit: 10 });
    expect(create.mock.calls[0][0].data.payloadJson).toEqual(safe);
    expect(history.items[0].payload).toEqual(safe);
  });

  it("redacts secrets, credential references, and raw transcript payloads recursively", () => {
    expect(
      redactAuditPayload({
        action: "manual_import",
        credentialsRef: "vault:fireflies_ai:connector-1",
        nested: {
          apiKey: "secret",
          transcriptId: "ff-123",
          safe: "kept"
        },
        items: [{ rawBody: "full transcript body", count: 1 }]
      })
    ).toEqual({
      action: "manual_import",
      credentialsRef: "[redacted]",
      nested: {
        apiKey: "[redacted]",
        transcriptId: "[redacted]",
        safe: "kept"
      },
      items: [{ rawBody: "[redacted]", count: 1 }]
    });
  });

  it("lists project-scoped audit events with org/project filters and redacted payloads", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "audit-1",
        projectId: "project-1",
        orgId: "org-1",
        actorUserId: "user-1",
        eventType: "proposal_accepted",
        entityType: "spec_change_proposal",
        entityId: "proposal-1",
        payloadJson: {
          proposalId: "proposal-1",
          previousOrganizationId: "other-workspace",
          credentialsRef: "vault:secret",
          transcriptId: "ff-123"
        },
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        actor: {
          id: "user-1",
          email: "manager@example.com",
          displayName: "Manager",
          isActive: true,
          workspaceRoleDefault: "manager",
          organizationMemberships: [
            { organizationId: "foreign", workspaceRoleDefault: "manager", isActive: true },
            { organizationId: "org-1", workspaceRoleDefault: "dev", isActive: true }
          ]
        }
      }
    ]);

    const service = new AuditService({ auditEvent: { findMany } } as any);
    const result = await service.listProjectEvents({
      orgId: "org-1",
      projectId: "project-1",
      eventType: "proposal_accepted",
      from: new Date("2025-12-01T00:00:00.000Z"),
      limit: 50
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          orgId: "org-1",
          projectId: "project-1",
          eventType: "proposal_accepted"
        }),
        take: 51
      })
    );
    expect(result.items[0]).toMatchObject({
      id: "audit-1",
      actor: { workspaceRoleDefault: "dev", workspaceRoleAsOf: "current" },
      payload: {
        proposalId: "proposal-1",
        previousOrganizationId: "[redacted]",
        credentialsRef: "[redacted]",
        transcriptId: "[redacted]"
      }
    });
    expect(result.meta).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("withholds obsolete workspace roles and never infers an actor's role at event time", async () => {
    const findMany = vi.fn(async () => [
      { isActive: true, organizationMemberships: [{ organizationId: "org-1", isActive: false, workspaceRoleDefault: "manager" }] },
      { isActive: true, organizationMemberships: [{ organizationId: "other", isActive: true, workspaceRoleDefault: "manager" }] },
      { isActive: false, organizationMemberships: [{ organizationId: "org-1", isActive: true, workspaceRoleDefault: "manager" }] }
    ].map(actor => ({ actor: { id: "user-1", workspaceRoleDefault: "manager", ...actor },
      orgId: "org-1", projectId: "p", createdAt: new Date() })));
    const service = new AuditService({ auditEvent: { findMany } } as any);
    const result = await service.listProjectEvents({ orgId: "org-1", projectId: "p", limit: 10 });
    for (const row of result.items) {
      expect(row.actor).toMatchObject({ id: "user-1", workspaceRoleDefault: null, workspaceRoleAsOf: null });
      expect(row.actor).not.toHaveProperty("organizationMemberships");
    }
  });

  it("redacts sensitive audit payload fields before persistence", async () => {
    const create = vi.fn(async () => ({}));
    const service = new AuditService({ auditEvent: { create } } as any);

    await service.record({
      orgId: "org-1",
      projectId: "project-1",
      eventType: "manual_import",
      entityType: "communication_message",
      payload: {
        bodyText: "Raw private transcript",
        safe: "kept",
        nested: { apiKey: "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz" }
      }
    });

    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payloadJson: {
          bodyText: "[redacted]",
          safe: "kept",
          nested: { apiKey: "[redacted]" }
        }
      })
    });
  });
});
