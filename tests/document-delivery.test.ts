import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { DocumentService } from "../src/modules/documents/service.js";

function barrier() {
  let arrive!: () => void, resume!: () => void;
  const waiting = new Promise<void>(resolve => { arrive = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  return { waiting, resume, async pause() { arrive(); await release; } };
}

const phrase = "harbour board succession";
const changed = { code: "source_access_changed" };

function setup() {
  const gate = barrier();
  const original = Buffer.from("original");
  const document = { id: "doc", projectId: "p", title: "Fixture", currentVersionId: "v", visibility: "internal",
    archivedAt: null as Date | null, createdAt: new Date(), updatedAt: new Date() };
  const version = { id: "v", documentId: "doc", projectId: "p", status: "ready", parseRevision: 1, fileKey: "fixture",
    mimeType: "text/plain", fileSize: BigInt(original.length), checksumSha256: createHash("sha256").update(original).digest("hex"),
    createdAt: new Date(), processedAt: new Date() };
  const section = { id: "sec", documentVersionId: "v", parseRevision: 1, anchorId: "anchor", orderIndex: 0,
    pageNumber: 1, headingPath: [], normalizedText: phrase };
  const message = { id: "msg", bodyHash: "fixture-hash", threadId: "thread", bodyText: phrase, sentAt: new Date(),
    projectId: "p", provider: "slack", isDeletedByProvider: false, connectorId: "slack",
    connector: { projectId: "p", status: "connected", provider: "slack" },
    thread: { id: "thread", projectId: "p", provider: "slack", connectorId: "slack" } };
  const grant = { active: true };
  const overlay = { id: "proposal", title: "Fixture", summary: phrase, links: [], sourceMessageCount: 0,
    decisionRecordId: null, status: "accepted" };
  const member = { projectRole: "manager", project: { orgId: "org" } };
  const db = {
    project: { findUniqueOrThrow: async () => ({ orgId: "org" }), findUnique: async () => ({ orgId: "org" }) },
    projectMember: { findFirst: vi.fn(async () => grant.active ? member : null) },
    document: { findFirstOrThrow: vi.fn(async () => ({ ...document })) },
    documentVersion: { findFirstOrThrow: vi.fn(async () => ({ ...version })),
      findUniqueOrThrow: async () => ({ ...version, document }), update: vi.fn(), updateMany: vi.fn() },
    documentSection: { count: async () => 1, findMany: async () => [section], findFirstOrThrow: async () => section },
    documentChunk: { findMany: async () => [] }, artifactVersion: { findFirst: async () => null },
    communicationMessage: { findFirstOrThrow: async () => ({ ...message }), findMany: async () => [{ ...message }] },
    communicationThread: { findMany: async () => [{ ...message.thread, messages: [{ id: message.id, connectorId: "slack" }] }] },
    specChangeLink: { findMany: vi.fn().mockResolvedValue([]) },
    specChangeProposal: { findMany: vi.fn(async () => [{ ...overlay }]) },
    jobRun: { upsert: vi.fn() }
  };
  const stream = Readable.from([original]);
  const record = vi.fn(gate.pause);
  const storage = { getObjectStream: vi.fn(async () => { await gate.pause(); return { stream }; }), getObject: vi.fn() };
  const service = new DocumentService(db as any, storage as any, {} as any, {} as any, {} as any,
    { ensureProjectAccess: async () => grant.active ? member : Promise.reject(changed) } as any,
    { record } as any, { increment: vi.fn(), observeDuration: vi.fn() } as any, { MVP_BETA_MODE: true } as any);
  return { gate, service, version, document, record, grant, stream, message, db, storage, overlay };
}

describe("document delivery after asynchronous waits", () => {
  it.each(["list", "detail"])("rechecks %s after the connector wait", async action => {
    const { service, gate, db, document, version, grant } = setup();
    Object.assign(db.document, { findMany: async () => [{ ...document }] });
    Object.assign(db.documentVersion, { findMany: async () => [{ ...version }] });
    Object.assign(db, { $transaction: (read: (db: unknown) => unknown) => read(db), projectNotionResource: {
      findMany: async (args: any) => { if (args.select) await gate.pause(); return []; },
      findFirst: async () => { await gate.pause(); return null; }
    } });
    const read = action === "list" ? service.listDocuments("p", "actor") : service.getDocument("p", "doc", "actor");
    await gate.waiting;
    if (action === "list") grant.active = false;
    else document.title = "Replacement";
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
  });

  it.each(["viewer", "search", "anchor", "provenance"])("withholds %s after reparse during audit", async action => {
    const { service, gate, version, record } = setup();
    const read = action === "viewer" ? service.getViewerPayload("p", "doc", "actor")
      : action === "anchor" ? service.getAnchor("p", "doc", "anchor", "actor")
      : action === "provenance" ? service.getAnchorProvenance("p", "doc", "anchor", "actor")
      : service.searchDocument("p", "doc", "actor", { q: phrase });
    await gate.waiting;
    version.parseRevision++;
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
    expect(JSON.stringify(record.mock.calls)).not.toContain(phrase);
  });

  it("keeps search text only in the response and permits a requested historical version", async () => {
    const { service, gate, document, record } = setup();
    document.currentVersionId = "new";
    const read = service.searchDocument("p", "doc", "actor", { q: phrase, versionId: "v" });
    await gate.waiting;
    gate.resume();
    expect((await read).meta).toMatchObject({ query: phrase, versionId: "v", count: 1 });
    expect(JSON.stringify(record.mock.calls)).not.toContain(phrase);
  });

  it("checks original actor and live session after storage resolves, closing an unread denied stream", async () => {
    const { service, gate, grant, stream, db } = setup();
    const read = withAuthenticatedRequest({ userId: "actor", orgId: "org", sessionId: "session", organizationMembershipId: "membership" },
      () => service.getOriginalFile("p", "doc", "actor"));
    await gate.waiting;
    grant.active = false;
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
    expect(stream.destroyed).toBe(true);
    expect(stream.readableDidRead).toBe(false);
    expect(JSON.stringify(db.projectMember.findFirst.mock.calls)).toContain("session");
  });

  it.each(["archive", "replacement", "file key", "checksum"])("closes a pending original on %s", async change => {
    const { service, gate, document, version, stream } = setup();
    const read = service.getOriginalFile("p", "doc", "actor");
    await gate.waiting;
    if (change === "archive") document.archivedAt = new Date();
    if (change === "replacement") document.currentVersionId = "v2";
    if (change === "file key") version.fileKey = "other";
    if (change === "checksum") version.checksumSha256 = "other";
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
    expect(stream.destroyed).toBe(true);
    expect(stream.readableDidRead).toBe(false);
  });

  it("withholds a message withdrawn while the audit waits", async () => {
    const { service, gate, message } = setup();
    const read = service.getMessageEvidence("p", "msg", "actor");
    await gate.waiting;
    message.isDeletedByProvider = true;
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
  });

  it("withholds an old Drive owner when a valid binding changes during audit", async () => {
    const { service, gate, db, version } = setup();
    const file = { id: "binding", name: "Fixture", ownersSummary: phrase, projectId: "p",
      documentId: "doc", documentVersionId: "v", driveFileId: "selected", connectionId: "drive",
      connection: { projectId: "p", status: "connected", provider: "google_drive", credentialRef: "synthetic-fixture" }, documentVersion: { documentId: "doc" } };
    Object.assign(version, { sourceLabel: "google_drive" });
    Object.assign(db, {
      projectDriveFile: { findFirst: async () => ({ ...file }), findMany: async () => [{ ...file }] },
      projectDriveSyncRoot: { findMany: async () => [
        { id: "root", connectionId: "drive", rootType: "selected_file", googleFileId: "selected" }
      ] }
    });
    const read = service.getViewerPayload("p", "doc", "actor");
    await gate.waiting;
    file.ownersSummary = "Current owner";
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
  });

  it("withholds a withdrawn accepted change even when the document remains readable", async () => {
    const { service, gate, db, overlay } = setup();
    db.specChangeLink.findMany.mockResolvedValueOnce([
      { specChangeProposalId: overlay.id, linkRefId: "sec", proposal: overlay }
    ]);
    const read = service.getViewerPayload("p", "doc", "actor");
    await gate.waiting;
    db.specChangeProposal.findMany.mockResolvedValue([]);
    gate.resume();
    await expect(read).rejects.toMatchObject(changed);
  });

  it("withholds results after expiration even when the audit itself fails", async () => {
    const { service, record, gate } = setup();
    record.mockImplementationOnce(async () => { await gate.pause(); throw new Error("audit unavailable"); });
    const expires = Math.floor(Date.now() / 1000) + 60;
    const read = withAuthenticatedRequest({ userId: "actor", orgId: "org", accessExpiresAt: expires },
      () => service.searchDocument("p", "doc", "actor", { q: phrase }));
    await gate.waiting;
    const now = vi.spyOn(Date, "now").mockReturnValue(expires * 1000);
    try {
      gate.resume();
      await expect(read).rejects.toMatchObject(changed);
    } finally {
      now.mockRestore();
    }
  });

  it("persists only bounded codes after a private storage failure", async () => {
    const { service, storage, db } = setup();
    const diagnostic = "/private/fixture-project/documents/fixture-checksum.txt private-sentinel";
    storage.getObjectStream.mockRejectedValue(Object.assign(new Error(diagnostic), { code: diagnostic, cause: new Error(diagnostic) }));
    await expect(service.processDocumentVersion("v", 1)).rejects.toMatchObject({ code: "document_bytes_unavailable" });
    expect(storage.getObjectStream).toHaveBeenCalledOnce();
    expect(storage.getObject).not.toHaveBeenCalled();
    const updates = [db.documentVersion.updateMany.mock.calls, db.jobRun.upsert.mock.calls];
    expect(JSON.stringify(updates)).not.toContain(diagnostic);
    expect(db.documentVersion.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "failed", parseWarningJson: { code: "handler_failed" } }
    }));
    const failure = db.jobRun.upsert.mock.calls.at(-1)![0];
    expect(failure.update.lastError).toBe("handler_failed");
    expect(failure.create.lastError).toBe("handler_failed");
  });
});
