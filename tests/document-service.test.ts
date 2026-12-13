import { Readable } from "node:stream";
import { once } from "node:events";
import { buffer as readBytes } from "node:stream/consumers";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAggregateCachesForTests } from "../src/lib/dashboard/aggregate-cache.js";
import { buildDocumentStorageKey, DocumentService } from "../src/modules/documents/service.js";
import { AppError } from "../src/app/errors.js";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { lockUploadAuthority } from "../src/modules/documents/upload-authority.js";
import { MAX_DOCUMENT_PARSE_BYTES } from "../src/lib/parsers/file-safety.js";

// The viewer fixtures below exercise projections from explicitly granted rows.
// The PostgreSQL suite exercises the complete relation graph and revocations.
function withViewerGrants(db: any, role = "manager") {
  db.project ??= {};
  db.project.findUnique = vi.fn(async () => ({ orgId: "org-1" }));
  db.projectMember = { findFirst: vi.fn(async () => ({ projectRole: role, project: { orgId: "org-1" } })) };
  db.specChangeProposal = { findMany: vi.fn(async () => [{ id: "proposal-1", links: [], sourceMessageCount: 0 }]) };
  db.decisionRecord = { findMany: vi.fn(async () => [
    { id: "decision-1", status: "accepted", acceptedBy: "manager-1", acceptedAt: new Date(0) }
  ]) };
  db.brainNode = { findMany: vi.fn(async () => ["node-1", "node-2"].map(id =>
    ({ id, artifactVersionId: "graph-1", sectionLinks: [] }))) };
  db.artifactVersion ??= {};
  db.artifactVersion.findMany = vi.fn(async () => [{ id: "graph-1", payloadJson: { __lineage: { v: 1, refs: [] } }, status: "accepted" }]);
  if (db.communicationMessage?.findFirstOrThrow) {
    db.communicationMessage.findMany = vi.fn(async () => ["msg-1", "msg-orphan"].map(id =>
      ({ id, projectId: "project-1", provider: "slack", isDeletedByProvider: false, connectorId: "slack",
        connector: { projectId: "project-1", status: "connected", provider: "slack" },
        thread: { projectId: "project-1", provider: "slack", connectorId: "slack" } })));
    db.communicationThread = { findMany: vi.fn(async () => ["1", "orphan"].map(suffix =>
      ({ id: "thread-" + suffix, connectorId: "slack", messages: [{ id: "msg-" + suffix, connectorId: "slack" }] }))) };
    const originalSections = db.documentSection?.findMany;
    if (originalSections) {
      db.documentSection.findMany = vi.fn((args: any) => args.select
        ? [{ id: "sec-1", documentVersionId: "ver-1", parseRevision: 1 }] : originalSections(args));
      db.documentVersion = { findMany: vi.fn(async () => [{ id: "ver-1", parseRevision: 1, document: { currentVersionId: "ver-1" } }]) };
    }
  }
  return db;
}

function originalFixture(bytes = Buffer.from("saved-source"), profile = "desktop-local") {
  const access = vi.fn().mockResolvedValue({ id: "member", projectRole: "manager", updatedAt: new Date(0) });
  const document = { id: "doc", title: "Synthetic", currentVersionId: "new" };
  const version = { id: "new", status: profile === "desktop-local" ? "failed" : "ready",
    fileKey: "private/key", mimeType: "text/plain", fileSize: BigInt(bytes.byteLength),
    checksumSha256: createHash("sha256").update(bytes).digest("hex"), parseRevision: 1 };
  const prisma = withViewerGrants({
    document: { findFirstOrThrow: vi.fn(async () => ({ ...document })) },
    documentVersion: { findFirstOrThrow: vi.fn(async () => ({ ...version })) }
  });
  const storage = { getObjectStream: vi.fn(async (): Promise<{ stream: Readable; size?: number }> =>
    ({ stream: Readable.from([bytes]), size: bytes.byteLength })) };
  const service = new DocumentService(prisma, storage as any, {} as any, {} as any, {} as any,
    { ensureProjectAccess: access } as any, {} as any, {} as any, { RUNTIME_PROFILE: profile } as any);
  const download = (signal?: AbortSignal) => service.getOriginalFile("project", "doc", "actor", signal);
  return { download, access, document, version, storage, service, prisma, bytes };
}

describe("DocumentService", () => {
  it("bounds simultaneous full-size originals and releases capacity on cancellation", async () => {
    const { download, storage, version } = originalFixture();
    const parts = Array<Buffer>(1024).fill(Buffer.alloc(MAX_DOCUMENT_PARSE_BYTES / 1024, 0x61));
    const expected = createHash("sha256");
    for (const part of parts) expected.update(part);
    version.fileSize = BigInt(MAX_DOCUMENT_PARSE_BYTES);
    version.checksumSha256 = expected.digest("hex");
    storage.getObjectStream.mockImplementation(async () => ({ stream: Readable.from(parts), size: MAX_DOCUMENT_PARSE_BYTES }));
    const small = originalFixture();
    const active: Readable[] = [];
    try {
      active.push((await download()).stream);
      active.push((await download()).stream);
      await expect(small.download()).rejects.toMatchObject({ code: "document_bytes_unavailable" });
      expect(small.storage.getObjectStream).not.toHaveBeenCalled();
      const closed = once(active[0], "close");
      active[0].destroy();
      await closed;
      expect(await readBytes((await small.download()).stream)).toEqual(small.bytes);
      const received = createHash("sha256");
      for await (const chunk of active[1]) received.update(chunk);
      expect(received.digest("hex")).toBe(version.checksumSha256);
    } finally {
      for (const stream of active) stream.destroy();
    }
  });

  it("keeps a desktop original downloadable before optional semantic indexing succeeds", async () => {
    const { access, bytes, storage, service, prisma, download } = originalFixture();
    const file = await download();
    expect(await readBytes(file.stream)).toEqual(bytes);
    expect(access).toHaveBeenCalledWith("project", "actor");
    expect(prisma.documentVersion.findFirstOrThrow).toHaveBeenCalledWith({ where: { id: "new", documentId: "doc", projectId: "project" } });
    access.mockRejectedValueOnce(new Error("forbidden"));
    storage.getObjectStream.mockClear();
    await expect(service.getOriginalFile("project", "doc", "other")).rejects.toThrow("forbidden");
    expect(storage.getObjectStream).not.toHaveBeenCalled();
  });

  it.each(["hosted", "self-hosted"])("returns a verified snapshot from one %s storage read", async profile => {
    const expected = Buffer.alloc(1024 * 1024 + 17, 0xab);
    const { download, storage, version } = originalFixture(expected, profile);
    const source = Buffer.from(expected);
    const stream = Readable.from([source.subarray(0, 17), source.subarray(17)]);
    storage.getObjectStream.mockResolvedValueOnce({ stream });
    const file = await download();
    expect(file).toMatchObject({ versionId: version.id, checksumSha256: version.checksumSha256, size: expected.length });
    expect(stream.destroyed).toBe(true);
    source.fill(0);
    expect((await readBytes(file.stream)).equals(expected)).toBe(true);
    expect(storage.getObjectStream).toHaveBeenCalledTimes(1);
    version.status = "failed";
    await expect(download()).rejects.toMatchObject({ code: "document_version_not_viewable" });
    expect(storage.getObjectStream).toHaveBeenCalledTimes(1);
  });

  it.each(["over limit", "negative", "invalid checksum"])("rejects %s metadata before opening storage", async fault => {
    const { download, storage, version } = originalFixture();
    if (fault === "over limit") version.fileSize = BigInt(MAX_DOCUMENT_PARSE_BYTES + 1);
    if (fault === "negative") version.fileSize = -1n;
    if (fault === "invalid checksum") version.checksumSha256 = "";
    await expect(download()).rejects.toMatchObject({ code: "document_bytes_changed" });
    expect(storage.getObjectStream).not.toHaveBeenCalled();
  });

  it.each(["replaced", "short", "long", "reported length"])(
    "withholds malformed originals and closes the storage stream (%s)", async fault => {
      const { bytes, download, storage } = originalFixture();
      const chunk = Buffer.from(bytes);
      if (fault === "replaced") chunk[0] ^= 1;
      const stream = Readable.from(fault === "long" ? [chunk, Buffer.from("x")] :
        [fault === "short" ? chunk.subarray(1) : chunk]);
      storage.getObjectStream.mockResolvedValueOnce({ stream, size: fault === "reported length" ? 42 : undefined });
      await expect(download()).rejects.toMatchObject({ code: "document_bytes_changed" });
      expect(stream.destroyed).toBe(true);
      if (fault === "reported length") expect(stream.readableDidRead).toBe(false);
    });

  it.each(["open", "read", "abort"])("fails closed and hides storage errors on %s", async fault => {
    const { bytes, download, storage } = originalFixture();
    const controller = new AbortController();
    const error = Object.assign(new Error("/private/fixture sensitive diagnostic"), { statusCode: 403 });
    const stream = Readable.from((async function* () {
      yield bytes.subarray(0, 1);
      if (fault === "abort") controller.abort();
      else throw error;
      yield bytes.subarray(1);
    })());
    if (fault === "open") storage.getObjectStream.mockRejectedValueOnce(error);
    else storage.getObjectStream.mockResolvedValueOnce({ stream });
    await expect(download(controller.signal)).rejects.toMatchObject({
      code: "document_bytes_unavailable", message: "The original file is unavailable."
    });
    if (fault !== "open") expect(stream.destroyed).toBe(true);
  });

  it.each(["grant", "version", "revision", "digest"])("rechecks %s after snapshotting the last bytes", async fault => {
    const { bytes, download, storage, document, version, prisma } = originalFixture();
    const stream = Readable.from((async function* () {
      yield bytes;
      if (fault === "grant") prisma.projectMember.findFirst.mockResolvedValue(null);
      if (fault === "version") document.currentVersionId = "replacement";
      if (fault === "revision") version.parseRevision++;
      if (fault === "digest") version.checksumSha256 = "0".repeat(64);
    })());
    storage.getObjectStream.mockResolvedValueOnce({ stream });
    await expect(download()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(stream.destroyed).toBe(true);
  });

  it.each(['ai_request_budget_exceeded','embedding_not_configured','ai_provider_failed','ai_revoked','ai_busy'])('retains lexical evidence on desktop embedding unavailability: %s',async code=>{
    const prisma={$queryRaw:vi.fn().mockResolvedValue([{signature:"6895ba7dd66c4015"}]),project:{findUnique:vi.fn().mockResolvedValue({ id: "p" })},document:{findMany:vi.fn().mockResolvedValue([])},documentVersion:{findUniqueOrThrow:vi.fn().mockResolvedValue({id:'v',projectId:'p',parseRevision:1,document:{projectId:'p',currentVersionId:'v'}}),updateMany:vi.fn()},documentChunk:{findMany:vi.fn().mockResolvedValue([{id:'c',content:'Synthetic evidence'}])},projectDriveFile:{findMany:vi.fn().mockResolvedValue([]),updateMany:vi.fn()},socratesSuggestion:{deleteMany:vi.fn()},jobRun:{upsert:vi.fn()},$executeRawUnsafe:vi.fn()};
    const service=new DocumentService(prisma as any,{} as any,{enqueue:vi.fn()} as any,{embedText:vi.fn().mockRejectedValue(new AppError(429,'Unavailable',code))} as any,{} as any,{} as any,{} as any,{} as any,{RUNTIME_PROFILE:'desktop-local',MVP_BETA_MODE:true} as any);
    await expect(service.embedDocumentChunks('v',1)).resolves.toEqual({skipped:false});
    expect(prisma.documentVersion.updateMany).toHaveBeenCalledWith({where:{id:'v',parseRevision:1},data:{status:'partial'}});
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(prisma.projectDriveFile.updateMany).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({indexStatus:'failed',lastIndexedAt:null})}));
  });
  it("isolates native source identities instead of merging same-title files", async () => {
    const findFirst=vi.fn().mockRejectedValue(new Error('lookup sentinel'));
    const service=new DocumentService({project:{findUniqueOrThrow:vi.fn().mockResolvedValue({id:'project'})},document:{findFirst}} as any,{} as any,{} as any,{} as any,{} as any,{ensureProjectMemberCanUploadContext:vi.fn()} as any,{} as any,{} as any);
    await expect(service.uploadFile({projectId:'project',actorUserId:'actor',kind:'reference',title:'Same name',visibility:'internal',fileName:'evidence.txt',contentType:'text/plain',buffer:Buffer.from('Synthetic'),sourceDocumentId:'00000000-0000-4000-8000-000000000009'} as any)).rejects.toThrow('lookup sentinel');
    expect(findFirst.mock.calls[0][0].where).toMatchObject({id:'00000000-0000-4000-8000-000000000009',projectId:'project'});
    expect(findFirst.mock.calls[0][0].where).not.toHaveProperty('title');
  });
  beforeEach(() => {
    clearAggregateCachesForTests();
  });

  it("builds upload storage keys without embedding raw filenames", () => {
    const key = buildDocumentStorageKey(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "abcdef",
      "../client kickoff final!!.PDF"
    );

    expect(key).toBe("11111111-1111-4111-8111-111111111111/documents/22222222-2222-4222-8222-222222222222/abcdef.pdf");
    expect(key).not.toContain("client kickoff");
    expect(key).not.toContain("..");
  });

  it("rechecks document sources and withholds revoked cached titles and counts", async () => {
    const document = {
      id: "document-1",
      projectId: "project-1",
      title: "Core PRD",
      kind: "prd",
      visibility: "internal",
      currentVersionId: "version-1",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-02T00:00:00.000Z")
    };
    const version = {
      id: "version-1", documentId: "document-1",
      status: "ready",
      parseRevision: 1,
      parseConfidence: null,
      sourceLabel: "Upload",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      processedAt: new Date("2026-05-01T00:01:00.000Z")
    };
    const prisma = {
      document: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([document])
      },
      documentVersion: {
        findMany: vi.fn().mockResolvedValue([version])
      },
      projectNotionResource: {
        findMany: vi.fn().mockResolvedValue([])
      }
    } as any;
    const ensureProjectAccess = vi.fn().mockResolvedValue({ projectRole: "manager" });
    prisma.$transaction = (read: (db: unknown) => unknown) => read(prisma);
    const service = new DocumentService(
      withViewerGrants(prisma, "manager"),
      { putObject: vi.fn(), getObject: vi.fn() } as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectAccess } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const first = await service.listDocuments("project-1", "manager-1", { page: 1, pageSize: 25 });
    prisma.documentVersion.findMany.mockResolvedValue([{ ...version, sourceLabel: "notion" }]);
    const second = await service.listDocuments("project-1", "manager-1", { page: 1, pageSize: 25 });

    expect(first.items).toHaveLength(1);
    expect(second.items).toEqual([]);
    expect(second.meta.totalCount).toBe(0);
    expect(ensureProjectAccess).toHaveBeenCalledTimes(2);
    expect(prisma.document.findMany).toHaveBeenCalledTimes(4);
    expect(prisma.documentVersion.findMany).toHaveBeenCalledTimes(4);
    expect(prisma.projectNotionResource.findMany).toHaveBeenCalled();
  });

  it("rejects unsupported document uploads before storage writes", async () => {
    const storage = { putObject: vi.fn() };
    const prisma = {
      project: { findUniqueOrThrow: vi.fn() },
      document: { findFirst: vi.fn() },
      documentVersion: {},
      auditEvent: { create: vi.fn() }
    } as any;
    const service = new DocumentService(
      prisma,
      storage as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(
      service.uploadFile({
        projectId: "project-1",
        actorUserId: "user-1",
        kind: "other",
        title: "Executable",
        visibility: "internal",
        fileName: "payload.exe",
        contentType: "application/octet-stream",
        buffer: Buffer.from([0x4d, 0x5a, 0x00, 0x01])
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "unsupported_document_file_type"
    });

    expect(storage.putObject).not.toHaveBeenCalled();
    expect(prisma.project.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("rejects document upload MIME and extension mismatches before storage writes", async () => {
    const storage = { putObject: vi.fn() };
    const service = new DocumentService(
      {} as any,
      storage as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(
      service.uploadFile({
        projectId: "project-1",
        actorUserId: "user-1",
        kind: "other",
        title: "Fake image",
        visibility: "internal",
        fileName: "screenshot.png",
        contentType: "text/plain",
        buffer: Buffer.from("this is not an allowed document")
      })
    ).rejects.toMatchObject({
      code: "document_file_type_mismatch"
    });

    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("rejects forged document signatures before storage writes", async () => {
    const storage = { putObject: vi.fn() };
    const service = new DocumentService(
      {} as any,
      storage as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(
      service.uploadFile({
        projectId: "project-1",
        actorUserId: "user-1",
        kind: "other",
        title: "Forged PDF",
        visibility: "internal",
        fileName: "forged.pdf",
        contentType: "application/pdf",
        buffer: Buffer.from("not a pdf")
      })
    ).rejects.toMatchObject({
      code: "document_file_signature_mismatch"
    });

    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("[R03] records the client upload operation on a deduplicated retry", async () => {
    const audit = { recordWithClient: vi.fn().mockResolvedValue(undefined) };
    const saved = { documentId: "document-1", id: "version-1", status: "ready", parseRevision: 1 };
    const tx = { documentVersion: { findUniqueOrThrow: vi.fn().mockResolvedValue(saved) } };
    const service = new DocumentService(
      {
        project: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
        document: { findFirst: vi.fn().mockResolvedValue({ id: saved.documentId, currentVersionId: saved.id, versions: [saved] }) },
        documentVersion: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async callback => callback(tx))
      } as any,
      { putObject: vi.fn() } as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      audit as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const result = await service.uploadFile({
      projectId: "project-1",
      actorUserId: "user-1",
      kind: "reference",
      title: "Core upload",
      visibility: "internal",
      fileName: "core.txt",
      contentType: "text/plain",
      buffer: Buffer.from("A valid text upload"),
      operationId: "11111111-1111-4111-8111-111111111111"
    });

    expect(result).toMatchObject({ documentId: "document-1", documentVersionId: "version-1", deduplicated: true, operationId: "11111111-1111-4111-8111-111111111111" });
    expect(audit.recordWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({
      eventType: "document_upload_deduplicated",
      payload: expect.objectContaining({ operationId: "11111111-1111-4111-8111-111111111111" })
    }));
  });

  it("[R03] reconciles a completed upload by its durable operation id", async () => {
    const access = vi.fn().mockResolvedValue({ projectRole: "manager" });
    const service = new DocumentService(
      {
        documentVersion: {
          findFirst: vi.fn().mockResolvedValue({
            id: "11111111-1111-4111-8111-111111111111",
            documentId: "document-1",
            projectId: "project-1",
            status: "pending",
            parseRevision: 1
          })
        }
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { ensureProjectMemberCanUploadContext: access } as any,
      {} as any,
      {} as any
    );

    await expect(service.getUploadOperation("project-1", "user-1", "11111111-1111-4111-8111-111111111111"))
      .resolves.toEqual({ documentId: "document-1", documentVersionId: "11111111-1111-4111-8111-111111111111", status: "pending", parseRevision: 1, operationId: "11111111-1111-4111-8111-111111111111" });
    expect(access).toHaveBeenCalledWith("project-1", "user-1");
  });

  it("[R03] reconciles a deduplicated upload from its durable audit operation", async () => {
    const operationId = "11111111-1111-4111-8111-111111111111";
    const version = { id: "version-1", documentId: "document-1", projectId: "project-1", status: "pending", parseRevision: 1 };
    const service = new DocumentService(
      {
        documentVersion: { findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(version) },
        auditEvent: {
          findFirst: vi.fn().mockResolvedValue({
            entityType: "document_version",
            entityId: "version-1",
            payloadJson: { operationId }
          })
        }
      } as any,
      {} as any, {} as any, {} as any, {} as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      {} as any, {} as any
    );

    await expect(service.getUploadOperation("project-1", "user-1", operationId))
      .resolves.toEqual({ documentId: "document-1", documentVersionId: "version-1", status: "pending", parseRevision: 1, operationId });
  });

  it("[R05] keeps the winner's storage object and dispatches one job when concurrent uploads claim one operation", async () => {
    const operationId = "11111111-1111-4111-8111-111111111111";
    const keys = new Map<string, Buffer>();
    const storage = {
      putObject: vi.fn(async ({ key, body }) => { keys.set(key, body); return { key, size: body.length }; }),
      deleteObject: vi.fn(async (key) => { keys.delete(key); })
    };
    let operationLookups = 0;
    let releaseOperationLookups!: () => void;
    const bothOperationLookups = new Promise<void>((resolve) => { releaseOperationLookups = resolve; });
    let versionCreates = 0;
    const canonical = {
      id: operationId,
      documentId: "document-1",
      projectId: "project-1",
      checksumSha256: createHash("sha256").update("Concurrent document upload").digest("hex"),
      mimeType: "text/plain",
      fileSize: BigInt(Buffer.byteLength("Concurrent document upload")),
      sourceLabel: "Synthetic upload",
      uploadedBy: "user-1",
      status: "pending",
      parseRevision: 1,
      document: { id: "document-1", projectId: "project-1", kind: "other", title: "Concurrent upload", visibility: "internal" }
    };
    const prisma = {
      project: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
      document: { findFirst: vi.fn().mockResolvedValue({ id: "document-1", versions: [] }) },
      documentVersion: {
        findUnique: vi.fn(async () => {
          operationLookups += 1;
          if (operationLookups <= 2) {
            if (operationLookups === 2) releaseOperationLookups();
            await bothOperationLookups;
            return null;
          }
          return canonical;
        })
      },
      jobRun: { upsert: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn(async (callback) => callback({
        jobRun: prisma.jobRun,
        document: { update: vi.fn().mockResolvedValue({}) },
        documentVersion: {
          findUniqueOrThrow: vi.fn().mockResolvedValue(canonical),
          create: vi.fn(async () => {
            versionCreates += 1;
            if (versionCreates === 2) throw Object.assign(new Error("unique operation id"), { code: "P2002" });
            return canonical;
          })
        }
      }))
    } as any;
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const service = new DocumentService(
      prisma,
      storage as any,
      jobs as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { recordWithClient: vi.fn().mockResolvedValue(undefined) } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any,
      { ORCHESTRA_PROFILE: "mvp_beta", MVP_BETA_MODE: true } as any
    );
    const input = {
      projectId: "project-1",
      actorUserId: "user-1",
      kind: "other" as const,
      title: "Concurrent upload",
      visibility: "internal" as const,
      sourceLabel: "Synthetic upload",
      fileName: "concurrent.txt",
      contentType: "text/plain",
      buffer: Buffer.from("Concurrent document upload"),
      operationId
    };

    const [first, second] = await Promise.all([service.uploadFile(input), service.uploadFile(input)]);

    expect([first.documentVersionId, second.documentVersionId]).toEqual([operationId, operationId]);
    expect(storage.putObject).toHaveBeenCalledTimes(2);
    expect(storage.deleteObject).toHaveBeenCalledTimes(1);
    expect(keys.size).toBe(1);
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("[R05] fails closed when an operation id is already claimed by another project", async () => {
    const storage = { putObject: vi.fn() };
    const service = new DocumentService(
      {
        project: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
        documentVersion: {
          findUnique: vi.fn().mockResolvedValue({
            id: "11111111-1111-4111-8111-111111111111",
            projectId: "project-2",
            checksumSha256: "different",
            mimeType: "text/plain",
            fileSize: BigInt(1),
            sourceLabel: null,
            uploadedBy: "user-2",
            status: "pending",
            parseRevision: 1,
            document: { id: "document-2", projectId: "project-2", kind: "other", title: "Other", visibility: "internal" }
          })
        }
      } as any,
      storage as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(service.uploadFile({
      projectId: "project-1", actorUserId: "user-1", kind: "other", title: "Concurrent upload", visibility: "internal",
      fileName: "concurrent.txt", contentType: "text/plain", buffer: Buffer.from("Concurrent document upload"),
      operationId: "11111111-1111-4111-8111-111111111111"
    })).rejects.toMatchObject({ statusCode: 409, code: "document_upload_operation_conflict" });
    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("does not enqueue dashboard refresh jobs for beta document uploads", async () => {
    const storage = { putObject: vi.fn() };
    const jobs = { enqueue: vi.fn() };
    const prisma = {
      project: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }),
        findUnique: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" })
      },
      document: {
        findFirst: vi.fn().mockResolvedValue(null)
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue({})
      },
      $transaction: vi.fn(async (callback) =>
        callback({
          jobRun: prisma.jobRun,
          document: {
            create: vi.fn().mockResolvedValue({ id: "document-1" }),
            update: vi.fn().mockResolvedValue({})
          },
          documentVersion: {
            create: vi.fn().mockResolvedValue({
              id: "version-1",
              status: "pending",
              parseRevision: 1
            })
          }
        })
      )
    } as any;

    const service = new DocumentService(
      prisma,
      storage as any,
      jobs as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectMemberCanUploadContext: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { recordWithClient: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any,
      {
        ORCHESTRA_PROFILE: "mvp_beta",
        MVP_BETA_MODE: true
      } as any
    );

    await service.uploadFile({
      projectId: "project-1",
      actorUserId: "user-1",
      kind: "other",
      title: "Beta QA Note",
      visibility: "internal",
      fileName: "beta-note.txt",
      contentType: "text/plain",
      buffer: Buffer.from("Beta QA Socrates document upload.")
    });

    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    expect(jobs.enqueue).toHaveBeenCalledWith("parse_document", expect.any(Object), expect.any(String));
    expect(jobs.enqueue).not.toHaveBeenCalledWith("refresh_dashboard_snapshot", expect.anything(), expect.anything());
  });

  it("skips stale parse jobs instead of mutating newer parse revisions", async () => {
    const prisma = {
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          projectId: "project-1",
          parseRevision: 2,
          fileKey: "file-key",
          mimeType: "text/markdown",
          document: {
            title: "Core PRD"
          }
        })
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const storage = { getObject: vi.fn(), getObjectStream: vi.fn() };

    const service = new DocumentService(
      prisma,
      storage as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const result = await service.processDocumentVersion("ver-1", 1);

    expect(result).toEqual({ skipped: true, reason: "stale_parse_revision" });
    expect(storage.getObject).not.toHaveBeenCalled();
    expect(storage.getObjectStream).not.toHaveBeenCalled();
  });

  it("assigns chunk indices monotonically across sections within a parse revision", async () => {
    const createChunk = vi.fn(async ({ data }: { data: Array<{
      chunkIndex: number; parseRevision: number; sectionId: string; metadataJson: { anchorId: string };
    }> }) => ({ count: data.length }));
    const prisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      $transaction: vi.fn(async (work) => work({ $queryRaw: vi.fn().mockResolvedValue([]) })),
      $queryRaw: vi.fn().mockResolvedValue([{ total: 2, indexed: 2, pending: 0, failed: 0, missing: 0 }]),
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          projectId: "project-1",
          parseRevision: 1,
          document: {
            projectId: "project-1", currentVersionId: "ver-1",
            title: "Core PRD",
            kind: "prd"
          }
        })
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            normalizedText: "one two three four five six",
            headingPath: ["Overview"],
            pageNumber: 1,
            anchorId: "overview-1",
            orderIndex: 0
          },
          {
            id: "sec-2",
            normalizedText: "seven eight nine ten eleven twelve",
            headingPath: ["Flow"],
            pageNumber: 2,
            anchorId: "flow-1",
            orderIndex: 1
          }
        ])
      },
      documentChunk: {
        deleteMany: vi.fn().mockResolvedValue(undefined),
        createMany: createChunk
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const jobs = {
      enqueue: vi.fn().mockResolvedValue(undefined)
    };

    const service = new DocumentService(
      prisma,
      {} as any,
      jobs as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await service.chunkDocumentVersion("ver-1", 1);

    expect(createChunk).toHaveBeenCalledOnce();
    const chunks = createChunk.mock.calls[0][0].data;
    expect(chunks.map(row => [row.chunkIndex, row.sectionId, row.metadataJson.anchorId, row.parseRevision]))
      .toEqual([[0, "sec-1", "overview-1", 1], [1, "sec-2", "flow-1", 1]]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);

    const many = Array.from({ length: 65 }, (_, i) => ({
      id: "sec-" + i, orderIndex: i, normalizedText: "Short passage " + i,
      pageNumber: i + 1, headingPath: ["Part " + i], anchorId: "anchor-" + i
    }));
    prisma.documentSection.findMany.mockResolvedValue(many);
    jobs.enqueue.mockClear();
    createChunk.mockClear();
    await service.chunkDocumentVersion("ver-1", 1);
    expect(createChunk.mock.calls.map(([{ data }]) => data.length)).toEqual([32, 32, 1]);
    expect(createChunk.mock.calls.flatMap(([{ data }]) => data.map(row => row.chunkIndex)))
      .toEqual(many.map(section => section.orderIndex));
    expect(jobs.enqueue).toHaveBeenCalledOnce();

    jobs.enqueue.mockClear();
    createChunk.mockClear();
    createChunk.mockResolvedValueOnce({ count: 32 }).mockResolvedValueOnce({ count: 31 });
    await expect(service.chunkDocumentVersion("ver-1", 1)).rejects.toThrow("Incomplete document chunk batch");
    expect(createChunk).toHaveBeenCalledTimes(2);
    expect(jobs.enqueue).not.toHaveBeenCalled();

    createChunk.mockClear();
    createChunk.mockImplementationOnce(async ({ data }) => {
      prisma.documentVersion.findUniqueOrThrow.mockResolvedValue({ projectId: "project-1", parseRevision: 2 });
      return { count: data.length };
    });
    await expect(service.chunkDocumentVersion("ver-1", 1)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(createChunk).toHaveBeenCalledOnce();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("returns viewer markers with linked decisions and message refs", async () => {
    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-1",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-01T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          status: "ready",
          parseRevision: 2,
          parseConfidence: "0.900",
          sourceLabel: "Uploaded PRD",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          processedAt: new Date("2026-01-02T00:00:00.000Z")
        })
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            anchorId: "overview-1",
            pageNumber: 1,
            headingPath: ["Overview"],
            normalizedText: "Product overview",
            orderIndex: 0
          }
        ])
      },
      specChangeLink: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            {
              specChangeProposalId: "proposal-1",
              linkRefId: "sec-1",
              proposal: {
                id: "proposal-1",
                proposalType: "requirement_update",
                status: "accepted",
                acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
                acceptedBy: "manager-1",
                decisionRecordId: "decision-1",
                title: "Update requirement",
                summary: "The requirement changed after client feedback"
              }
            }
          ])
          .mockResolvedValueOnce([
            {
              specChangeProposalId: "proposal-1",
              linkType: "message",
              linkRefId: "msg-1"
            },
            {
              specChangeProposalId: "proposal-1",
              linkType: "message",
              linkRefId: "msg-deleted"
            }
          ])
      },
      communicationMessage: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "msg-1",
            senderLabel: "Client",
            sentAt: new Date("2026-01-02T00:00:00.000Z"),
            threadId: "thread-1"
          },
          {
            id: "msg-deleted",
            senderLabel: "Deleted Client",
            sentAt: new Date("2026-01-03T00:00:00.000Z"),
            threadId: "thread-1",
            isDeletedByProvider: true
          }
        ])
      },
      communicationThread: {
        findMany: vi.fn().mockResolvedValue([])
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const payload = await service.getViewerPayload("project-1", "doc-1", "user-1");
    const section = payload.sections[0];

    expect(section.linkedDecisionIds).toEqual(["decision-1"]);
    expect(section.linkedMessageRefs[0]).toMatchObject({
      type: "message",
      id: "msg-1",
      senderLabel: "Client"
    });
    expect(section.linkedMessageRefs.map((ref: any) => ref.id)).not.toContain("msg-deleted");
    expect(prisma.communicationMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isDeletedByProvider: false
        })
      })
    );
    expect(section.changeMarkers[0]).toMatchObject({
      changeProposalId: "proposal-1",
      status: "accepted"
    });
  });

  it("filters document listing for client members to shared documents only", async () => {
    const count = vi.fn().mockResolvedValue(0);
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      document: {
        count,
        findMany
      }
    } as any;

    prisma.$transaction = (read: (db: unknown) => unknown) => read(prisma);
    const service = new DocumentService(
      withViewerGrants(prisma, "client"),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "client" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await service.listDocuments("project-1", "client-1");

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          projectId: "project-1",
          visibility: "shared_with_client"
        })
      })
    );
    expect(count).not.toHaveBeenCalled();
  });

  it("looks up anchors directly from the selected version instead of the first page window", async () => {
    const document = {
      id: "doc-1",
      title: "Core PRD",
      kind: "prd",
      visibility: "internal",
      currentVersionId: "ver-1",
      projectId: "project-1",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z")
    };
    const version = {
      id: "ver-1",
      status: "ready",
      parseRevision: 4,
      parseConfidence: "0.900",
      sourceLabel: "Uploaded PRD",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      processedAt: new Date("2026-01-02T00:00:00.000Z")
    };
    const findFirstOrThrow = vi.fn().mockResolvedValue({
      id: "sec-anchor",
      anchorId: "deep-anchor",
      pageNumber: 42,
      headingPath: ["Appendix", "Deep requirement"],
      normalizedText: "Deep requirement text",
      orderIndex: 401
    });

    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue(document)
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue(version)
      },
      documentSection: {
        findFirstOrThrow,
        findMany: vi.fn().mockResolvedValue([])
      },
      specChangeLink: {
        findMany: vi.fn().mockResolvedValue([])
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const payload = await service.getAnchor("project-1", "doc-1", "deep-anchor", "user-1");

    expect(payload.viewerState.pageNumber).toBe(42);
    expect(payload.section.anchorId).toBe("deep-anchor");
    expect(findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          documentVersionId: "ver-1",
          parseRevision: 4,
          anchorId: "deep-anchor"
        })
      })
    );
  });

  it("strips message refs and decision ids from client-safe viewer payloads", async () => {
    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Shared PRD",
          kind: "prd",
          visibility: "shared_with_client",
          currentVersionId: "ver-1",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-01T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          status: "ready",
          parseRevision: 1,
          parseConfidence: "0.900",
          sourceLabel: "Uploaded PRD",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          processedAt: new Date("2026-01-02T00:00:00.000Z")
        })
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            anchorId: "overview-1",
            pageNumber: 1,
            headingPath: ["Overview"],
            normalizedText: "Shared requirement",
            orderIndex: 0
          }
        ])
      },
      specChangeLink: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            {
              specChangeProposalId: "proposal-1",
              linkRefId: "sec-1",
              proposal: {
                id: "proposal-1",
                proposalType: "requirement_update",
                status: "accepted",
                acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
                acceptedBy: "manager-1",
                decisionRecordId: "decision-1",
                title: "Update requirement",
                summary: "Accepted client-safe summary"
              }
            }
          ])
          .mockResolvedValueOnce([
            { specChangeProposalId: "proposal-1", linkType: "message", linkRefId: "msg-1" },
            { specChangeProposalId: "proposal-1", linkType: "thread", linkRefId: "thread-1" },
            { specChangeProposalId: "proposal-1", linkType: "brain_node", linkRefId: "node-1" }
          ])
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma, "client"),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "client" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const payload = await service.getViewerPayload("project-1", "doc-1", "client-1");
    const section = payload.sections[0];

    expect(section.linkedDecisionIds).toEqual([]);
    expect(section.linkedMessageRefs).toEqual([]);
    expect(section.changeMarkers).toEqual([]);
    expect(JSON.stringify(section)).not.toContain("Accepted client-safe summary");
  });

  it("returns section search results with snippets and open targets", async () => {
    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-1",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-01T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          status: "ready",
          parseRevision: 2,
          parseConfidence: "0.900",
          sourceLabel: "Uploaded PRD",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          processedAt: new Date("2026-01-02T00:00:00.000Z")
        })
      },
      documentSection: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            anchorId: "voice-notes",
            pageNumber: 3,
            headingPath: ["Input", "Voice notes"],
            normalizedText: "The system should support lightweight voice note capture for early product idea intake.",
            orderIndex: 8
          }
        ])
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const result = await service.searchDocument("project-1", "doc-1", "user-1", { q: "voice note", limit: 10 });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      anchorId: "voice-notes",
      pageNumber: 3,
      openTarget: {
        targetType: "document_section",
        targetRef: expect.objectContaining({
          documentId: "doc-1",
          documentVersionId: "ver-1",
          anchorId: "voice-notes"
        })
      }
    });
    expect(result.items[0].snippet.toLowerCase()).toContain("voice note");
  });

  it("returns provenance bundles with linked graph, changes, decisions, and messages", async () => {
    const specChangeLinkFindMany = vi.fn((args?: any) => {
      const linkType = args?.where?.linkType;
      const sectionLinkIds = args?.where?.linkRefId?.in;

      if (linkType === "document_section" && Array.isArray(sectionLinkIds)) {
        if (sectionLinkIds.includes("sec-1")) {
          return Promise.resolve([
            {
              specChangeProposalId: "proposal-1",
              linkRefId: "sec-1",
              proposal: {
                id: "proposal-1",
                proposalType: "requirement_update",
                status: "accepted",
                title: "Weekly reporting",
                summary: "Client requested weekly reporting",
                acceptedAt: new Date("2026-01-03T00:00:00.000Z"),
                acceptedBy: "manager-1",
                decisionRecordId: "decision-1",
                decisionRecord: {
                  id: "decision-1",
                  title: "Weekly reporting approved",
                  statement: "Use weekly reporting",
                  status: "accepted"
                }
              }
            }
          ]);
        }

        return Promise.resolve([]);
      }

      if (linkType === "document_section" && args?.where?.linkRefId === "sec-1") {
        return Promise.resolve([
          {
            specChangeProposalId: "proposal-1",
            linkRefId: "sec-1",
            proposal: {
              id: "proposal-1",
              proposalType: "requirement_update",
              status: "accepted",
              title: "Weekly reporting",
              summary: "Client requested weekly reporting",
              acceptedAt: new Date("2026-01-03T00:00:00.000Z"),
              acceptedBy: "manager-1",
              decisionRecordId: "decision-1",
              decisionRecord: {
                id: "decision-1",
                title: "Weekly reporting approved",
                statement: "Use weekly reporting",
                status: "accepted"
              }
            }
          }
        ]);
      }

      if (args?.where?.specChangeProposalId?.in) {
        return Promise.resolve([
          { specChangeProposalId: "proposal-1", linkType: "message", linkRefId: "msg-1" },
          { specChangeProposalId: "proposal-1", linkType: "thread", linkRefId: "thread-1" },
          { specChangeProposalId: "proposal-1", linkType: "brain_node", linkRefId: "node-1" }
        ]);
      }

      return Promise.resolve([]);
    });

    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-1",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-01T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          status: "ready",
          parseRevision: 2,
          parseConfidence: "0.900",
          sourceLabel: "Uploaded PRD",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          processedAt: new Date("2026-01-02T00:00:00.000Z")
        })
      },
      documentSection: {
        findFirstOrThrow: vi
          .fn()
          .mockResolvedValueOnce({
            id: "sec-1",
            anchorId: "reporting",
            pageNumber: 6,
            headingPath: ["Features", "Reporting"],
            normalizedText: "The product should support weekly reporting.",
            orderIndex: 12
          }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-2",
            anchorId: "reporting-context",
            pageNumber: 6,
            headingPath: ["Features", "Reporting"],
            normalizedText: "Reporting context section",
            orderIndex: 13
          }
        ])
      },
      documentChunk: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "chunk-1",
            chunkIndex: 0,
            pageNumber: 6,
            tokenCount: 42,
            content: "weekly reporting"
          }
        ])
      },
      artifactVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: "graph-1"
        })
      },
      brainSectionLink: {
        findMany: vi.fn().mockResolvedValue([
          {
            brainNodeId: "node-1",
            relationship: "supports",
            brainNode: {
              id: "node-1",
              title: "Reporting module",
              nodeType: "module",
              status: "active"
            }
          }
        ])
      },
      brainEdge: {
        findMany: vi.fn().mockResolvedValue([
          {
            edgeType: "depends_on",
            fromNodeId: "node-1",
            toNodeId: "node-2"
          }
        ])
      },
      specChangeLink: {
        findMany: specChangeLinkFindMany
      },
      communicationMessage: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "msg-1",
            senderLabel: "Client",
            sentAt: new Date("2026-01-02T00:00:00.000Z"),
            threadId: "thread-1"
          }
        ])
      },
      communicationThread: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "thread-1",
            subject: "Reporting feedback",
            lastMessageAt: new Date("2026-01-02T00:00:00.000Z")
          }
        ])
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const result = await service.getAnchorProvenance("project-1", "doc-1", "reporting", "user-1");

    expect(result.currentTruth).toEqual({
      differsFromSource: true,
      summaries: ["Client requested weekly reporting"]
    });
    expect(result.linkedBrainNodes[0]).toMatchObject({
      nodeId: "node-1",
      relationship: "supports"
    });
    expect(result.linkedChanges[0]).toMatchObject({
      proposalId: "proposal-1",
      title: "Weekly reporting"
    });
    expect(result.linkedDecisions[0]).toMatchObject({
      id: "decision-1"
    });
    expect(result.linkedMessageRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message", id: "msg-1" }),
        expect.objectContaining({ type: "thread", id: "thread-1" })
      ])
    );
    expect(result.openTargets.selectedSection).toMatchObject({
      targetType: "document_section",
      targetRef: expect.objectContaining({ anchorId: "reporting" })
    });
  });

  it.each(["audio/mpeg", "text/plain"])("rejects changed or unavailable bytes before processing %s", async mimeType => {
    const expected = Buffer.from("original");
    for (const [bytes, size, code] of [
      [Buffer.from("replaced"), 8, "document_bytes_changed"],
      [Buffer.from("short"), 8, "document_bytes_changed"],
      [Buffer.from("original-substitution"), 8, "document_bytes_changed"],
      [expected, 9, "document_bytes_changed"],
      [expected, 8, "source_access_changed"],
      [null, 8, "document_bytes_unavailable"]
    ] as const) {
      const version = { id: "bytes", projectId: "project-1", parseRevision: 1, fileKey: "object", mimeType,
        fileSize: BigInt(size), checksumSha256: createHash("sha256").update(expected).digest("hex"),
        document: { title: "Input", projectId: "project-1", currentVersionId: "bytes" } };
      const prisma = {
        documentVersion: { findUniqueOrThrow: vi.fn(async () => ({ ...version, document: { ...version.document } })),
          update: vi.fn(), updateMany: vi.fn() },
        documentSection: { deleteMany: vi.fn(), create: vi.fn() }, documentChunk: { deleteMany: vi.fn() },
        jobRun: { upsert: vi.fn() }, project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) }
      };
      const transcribeAudio = vi.fn(), observeDuration = vi.fn(), enqueue = vi.fn();
      const getObject = vi.fn();
      const stream = Readable.from((async function* () {
        if (bytes) yield bytes;
        if (code === "source_access_changed") version.document.currentVersionId = "replacement";
      })());
      const getObjectStream = vi.fn(async () => {
        if (!bytes) throw new Error("private storage location");
        return { stream, size };
      });
      const service = new DocumentService(prisma as any, { getObject, getObjectStream } as any,
        { enqueue } as any, {} as any, { transcribeAudio } as any, {} as any, {} as any,
        { increment: vi.fn(), observeDuration } as any);
      await expect(service.processDocumentVersion("bytes", 1)).rejects.toMatchObject({ code });
      expect(getObjectStream).toHaveBeenCalledTimes(1);
      expect(getObject).not.toHaveBeenCalled();
      if (bytes) expect(stream.destroyed).toBe(true);
      expect(transcribeAudio).not.toHaveBeenCalled();
      expect(observeDuration).not.toHaveBeenCalled();
      expect(prisma.documentSection.deleteMany).not.toHaveBeenCalled();
      expect(prisma.documentSection.create).not.toHaveBeenCalled();
      expect(prisma.documentChunk.deleteMany).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    }
  });

  it("transcribes audio uploads before creating sections", async () => {
    const retrieved = Buffer.from("audio-bytes");
    const createSection = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-audio",
          projectId: "project-1",
          parseRevision: 1,
          fileKey: "audio-key",
          mimeType: "audio/mpeg",
          fileSize: BigInt(Buffer.byteLength("audio-bytes")),
          checksumSha256: createHash("sha256").update("audio-bytes").digest("hex"),
          document: {
            projectId: "project-1", currentVersionId: "ver-audio",
            title: "Founder note"
          }
        }),
        update: vi.fn().mockResolvedValue(undefined),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      documentChunk: {
        deleteMany: vi.fn().mockResolvedValue(undefined)
      },
      documentSection: {
        deleteMany: vi.fn().mockResolvedValue(undefined),
        create: createSection
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const transcribeAudio = vi.fn().mockResolvedValue({
      text: "# Vision\nVoice-captured product idea",
      provider: "mock-transcription"
    });
    const telemetry = { increment: vi.fn(), observeDuration: vi.fn() };

    const service = new DocumentService(
      prisma,
      { getObjectStream: async () => ({ stream: Readable.from([retrieved]) }) } as any,
      jobs as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      telemetry as any
    );

    await service.processDocumentVersion("ver-audio", 1);

    retrieved.fill(0);
    expect(transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        buffer: Buffer.from("audio-bytes"),
        contentType: "audio/mpeg"
      })
    );
    expect(createSection).toHaveBeenCalled();
    expect(telemetry.increment).toHaveBeenCalledWith("orchestra_voice_transcriptions_total", {
      provider: "mock-transcription"
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "chunk_document",
      { documentVersionId: "ver-audio", parseRevision: 1 },
      expect.any(String)
    );
  });

  it("rejects the current unviewable version instead of silently opening an older parsed version", async () => {
    const telemetry = { increment: vi.fn(), observeDuration: vi.fn() };
    const auditRecord = vi.fn().mockResolvedValue(undefined);
    const documentVersionFindFirstOrThrow = vi
      .fn()
      .mockResolvedValueOnce({
        id: "ver-pending",
        status: "processing",
        parseRevision: 3,
        parseConfidence: null,
        sourceLabel: "Fresh upload",
        createdAt: new Date("2026-01-03T00:00:00.000Z"),
        processedAt: null
      })
      .mockResolvedValueOnce({
        id: "ver-ready",
        status: "ready",
        parseRevision: 2,
        parseConfidence: "0.900",
        sourceLabel: "Previous ready version",
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        processedAt: new Date("2026-01-02T01:00:00.000Z")
      });

    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-pending",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-03T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: documentVersionFindFirstOrThrow,
        findFirst: vi.fn().mockResolvedValue({
          id: "ver-ready",
          status: "ready",
          parseRevision: 2,
          parseConfidence: "0.900",
          sourceLabel: "Previous ready version",
          createdAt: new Date("2026-01-02T00:00:00.000Z"),
          processedAt: new Date("2026-01-02T01:00:00.000Z")
        })
      },
      documentSection: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            anchorId: "overview-1",
            pageNumber: 1,
            headingPath: ["Overview"],
            normalizedText: "Ready section",
            orderIndex: 0
          }
        ])
      },
      specChangeLink: {
        findMany: vi.fn().mockResolvedValue([])
      },
      project: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ orgId: "org-1" })
      },
      auditEvent: {
        create: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const service = new DocumentService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: auditRecord } as any,
      telemetry as any
    );

    await expect(service.getViewerPayload("project-1", "doc-1", "user-1")).rejects.toMatchObject({
      code: "document_version_not_viewable",
      statusCode: 409
    });
    expect(prisma.documentVersion.findFirst).not.toHaveBeenCalled();
    expect(telemetry.increment).not.toHaveBeenCalledWith(
      "orchestra_viewer_requests_total",
      expect.objectContaining({ action: "open_document", project_role: "manager" })
    );
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it("rejects an explicit unviewable version instead of silently falling back", async () => {
    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-ready",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-01T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "ver-processing",
          status: "processing",
          parseRevision: 3,
          parseConfidence: null,
          sourceLabel: "Fresh upload",
          createdAt: new Date("2026-01-03T00:00:00.000Z"),
          processedAt: null
        }),
        findFirst: vi.fn()
      }
    } as any;

    const service = new DocumentService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(
      service.getViewerPayload("project-1", "doc-1", "user-1", { versionId: "ver-processing" })
    ).rejects.toMatchObject({
      code: "document_version_not_viewable",
      statusCode: 409
    });
    expect(prisma.documentVersion.findFirst).not.toHaveBeenCalled();
  });

  it("rejects highlight citations from stale non-current document versions", async () => {
    const prisma = {
      document: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "doc-1",
          title: "Core PRD",
          kind: "prd",
          visibility: "internal",
          currentVersionId: "ver-current",
          projectId: "project-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-04T00:00:00.000Z")
        })
      },
      documentVersion: {
        findFirstOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          documentId: "doc-1",
          projectId: "project-1",
          status: "ready",
          parseRevision: where.id === "ver-current" ? 3 : 2,
          parseConfidence: "0.900",
          sourceLabel: where.id === "ver-current" ? "Current version" : "Old version",
          createdAt: new Date("2026-01-04T00:00:00.000Z"),
          processedAt: new Date("2026-01-04T01:00:00.000Z")
        })),
        findFirst: vi.fn()
      },
      socratesCitation: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "11111111-1111-1111-1111-111111111111",
          projectId: "project-1",
          citationType: "document_chunk",
          refId: "chunk-old"
        })
      },
      documentChunk: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "chunk-old",
          projectId: "project-1",
          documentVersionId: "ver-old",
          parseRevision: 2,
          sectionId: "sec-old",
          documentVersion: {
            id: "ver-old",
            documentId: "doc-1",
            projectId: "project-1",
            status: "ready",
            parseRevision: 2,
            document: {
              id: "doc-1",
              visibility: "internal",
              currentVersionId: "ver-current"
            }
          }
        })
      },
      documentSection: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "sec-old",
          projectId: "project-1",
          documentVersionId: "ver-old",
          parseRevision: 2,
          anchorId: "old-anchor",
          pageNumber: 1,
          headingPath: ["Old"],
          normalizedText: "Old text",
          orderIndex: 0
        }),
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-old",
            projectId: "project-1",
            documentVersionId: "ver-old",
            parseRevision: 2,
            anchorId: "old-anchor",
            pageNumber: 1,
            headingPath: ["Old"],
            normalizedText: "Old text",
            orderIndex: 0
          }
        ])
      },
      specChangeLink: {
        findMany: vi.fn().mockResolvedValue([])
      },
      project: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ orgId: "org-1" })
      }
    } as any;

    const service = new DocumentService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }) } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(
      service.getViewerPayload("project-1", "doc-1", "user-1", {
        highlightCitationId: "11111111-1111-1111-1111-111111111111"
      })
    ).rejects.toMatchObject({
      code: "stale_viewer_highlight",
      statusCode: 409
    });
  });

  it.each(["missing", "replaced", "wrong revision", "started", "failed", "dead", "wrong owner", "tampered"])(
    "denies an interrupted parse handoff to a %s child", async state => {
      const payload = { documentVersionId: "version", parseRevision: 2 };
      const parent = { id: "parent", idempotencyKey: "parse:version:2", jobType: "parse_document", attemptCount: 1,
        status: "completed", payloadJson: { ...payload, handoff: { receiptId: "child" } } };
      const child = { id: "child", idempotencyKey: "chunk:version:2", jobType: "chunk_document",
        status: "pending", attemptCount: 0, payloadJson: { ...payload } };
      if (state === "replaced") child.id = "other";
      if (state === "wrong revision") child.payloadJson.parseRevision++;
      if (state === "started") child.attemptCount++;
      if (state === "failed" || state === "dead") child.status = state;
      if (state === "wrong owner") child.jobType = "embed_document_chunks";
      if (state === "tampered") Object.assign(parent.payloadJson.handoff, { extra: true });
      const prisma = {
        documentVersion: { findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "version", projectId: "project", parseRevision: 2, document: { projectId: "project", currentVersionId: "version" }
        }) },
        jobRun: { upsert: vi.fn().mockResolvedValue(parent), findUnique: vi.fn().mockResolvedValue(state === "missing" ? null : child),
          updateMany: vi.fn() }
      };
      const storage = { getObject: vi.fn(), getObjectStream: vi.fn() };
      const jobs = { enqueue: vi.fn(), enqueueSourceRefresh: vi.fn() };
      const service = new DocumentService(prisma as any, storage as any, jobs, {} as any, {} as any, {} as any, {} as any, {} as any);
      await expect(service.processDocumentVersion("version", 2)).rejects.toMatchObject({ code: "source_access_changed" });
      expect(prisma.jobRun.updateMany).not.toHaveBeenCalled();
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(storage.getObject).not.toHaveBeenCalled();
      expect(storage.getObjectStream).not.toHaveBeenCalled();
    });

  it("embeds contextual chunk content while keeping raw chunk content intact", async () => {
    const embedText = vi.fn().mockResolvedValue(Array.from({ length: 1536 }, () => 0.1));
    const executeRaw = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      $queryRaw: vi.fn().mockResolvedValue([{ signature: "a3ad9ac2de734af2" }]),
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          projectId: "project-1",
          document: { projectId: "project-1", currentVersionId: "ver-1" },
          parseRevision: 2
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "ver-1",
            checksumSha256: "checksum-1",
            parseRevision: 2,
            processedAt: new Date("2026-01-01T00:00:00.000Z")
          }
        ]),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      document: {
        findMany: vi.fn().mockResolvedValue([{ id: "doc-1", currentVersionId: "ver-1" }])
      },
      documentChunk: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "chunk-1",
            content: "Raw viewer-safe requirement text.",
            contextualContent: "Core PRD > Billing\nRaw viewer-safe requirement text."
          }
        ])
      },
      socratesSuggestion: {
        deleteMany: vi.fn().mockResolvedValue(undefined)
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      $executeRawUnsafe: executeRaw
    } as any;
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };

    const service = new DocumentService(
      prisma,
      {} as any,
      jobs as any,
      { embedText } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await service.embedDocumentChunks("ver-1", 2);

    expect(embedText).toHaveBeenCalledWith("Core PRD > Billing\nRaw viewer-safe requirement text.");
    expect(executeRaw).toHaveBeenCalledWith(
      "UPDATE document_chunks SET embedding = CAST($1 AS extensions.vector) WHERE id = CAST($2 AS uuid)",
      expect.stringContaining("[0.1"),
      "chunk-1"
    );
    expect(jobs.enqueue).toHaveBeenCalledWith("generate_source_package", { projectId: "project-1" }, expect.any(String));
  });

  it("does not enqueue source-package or dashboard jobs after beta embeddings", async () => {
    const prisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-1",
          projectId: "project-1",
          document: { projectId: "project-1", currentVersionId: "ver-1" },
          parseRevision: 2
        }),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      documentChunk: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "chunk-1",
            content: "Raw beta memory text.",
            contextualContent: "Helios Beta\nRaw beta memory text."
          }
        ])
      },
      socratesSuggestion: {
        deleteMany: vi.fn().mockResolvedValue(undefined)
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      $executeRawUnsafe: vi.fn().mockResolvedValue(undefined)
    } as any;
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };

    const service = new DocumentService(
      prisma,
      {} as any,
      jobs as any,
      { embedText: vi.fn().mockResolvedValue(Array.from({ length: 1536 }, () => 0.1)) } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any,
      {
        ORCHESTRA_PROFILE: "mvp_beta",
        MVP_BETA_MODE: true
      } as any
    );

    await service.embedDocumentChunks("ver-1", 2);

    expect(jobs.enqueue).not.toHaveBeenCalledWith("generate_source_package", expect.anything(), expect.anything());
    expect(jobs.enqueue).not.toHaveBeenCalledWith("refresh_dashboard_snapshot", expect.anything(), expect.anything());
  });

  it("queues source package generation using only current parsed document versions", async () => {
    const processedAt = new Date("2026-01-04T00:00:00.000Z");
    const embedText = vi.fn().mockResolvedValue(Array.from({ length: 1536 }, () => 0.2));
    const expectedHash = createHash("sha256")
      .update(
        JSON.stringify([
          {
            id: "ver-current",
            checksumSha256: "current-checksum",
            parseRevision: 2,
            processedAt: processedAt.toISOString()
          },
          {
            id: "ver-partial",
            checksumSha256: "partial-checksum",
            parseRevision: 1,
            processedAt: processedAt.toISOString()
          }
        ])
      )
      .digest("hex")
      .slice(0, 16);

    const prisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      $queryRaw: vi.fn().mockResolvedValue([{ signature: expectedHash }]),
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-current",
          projectId: "project-1",
          document: { projectId: "project-1", currentVersionId: "ver-current" },
          parseRevision: 2
        }),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      documentChunk: {
        findMany: vi.fn().mockResolvedValue([{ id: "chunk-1", content: "Raw text", contextualContent: "Context\nRaw text" }])
      },
      socratesSuggestion: {
        deleteMany: vi.fn().mockResolvedValue(undefined)
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      $executeRawUnsafe: vi.fn().mockResolvedValue(undefined)
    } as any;
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const service = new DocumentService(
      prisma,
      {} as any,
      jobs as any,
      { embedText } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await service.embedDocumentChunks("ver-current", 2);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [sql, boundProject] = prisma.$queryRaw.mock.calls[0];
    expect(boundProject).toEqual("project-1");
    expect(sql.join("?")).toContain("v.id = d.current_version_id");
    expect(sql.join("?")).toContain("v.document_id = d.id AND v.project_id = d.project_id");
    expect(sql.join("?")).toContain("v.status IN ('ready', 'partial')");
    // Do not reset a running or previously acknowledged delivery when
    // concurrent uploads issue the same deterministic source identity.
    expect(prisma.jobRun.upsert).toHaveBeenCalledWith({
      where: { idempotencyKey: `source-package:project-1:${expectedHash}` },
      update: { idempotencyKey: `source-package:project-1:${expectedHash}` },
      create: { idempotencyKey: `source-package:project-1:${expectedHash}`, jobType: "generate_source_package",
        payloadJson: { projectId: "project-1" }, status: "pending" }
    });

    expect(jobs.enqueue).toHaveBeenCalledWith(
      "generate_source_package",
      { projectId: "project-1" },
      `source-package:project-1:${expectedHash}`
    );
  });

  it("moves document status from processing during parse to ready after embeddings", async () => {
    const parsePrisma = {
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "ver-status",
          projectId: "project-1",
          parseRevision: 1,
          fileKey: "storage-key",
          mimeType: "text/plain",
          fileSize: BigInt(Buffer.byteLength("The beta document moves through parse status.")),
          checksumSha256: createHash("sha256").update("The beta document moves through parse status.").digest("hex"),
          document: { title: "Status PRD", kind: "prd", projectId: "project-1", currentVersionId: "ver-status" }
        }),
        update: vi.fn().mockResolvedValue(undefined),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      documentChunk: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      documentSection: {
        deleteMany: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue(undefined)
      },
      jobRun: { upsert: vi.fn().mockResolvedValue(undefined) }
    } as any;
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const service = new DocumentService(
      parsePrisma,
      { getObjectStream: async () => ({ stream: Readable.from([Buffer.from("The beta document moves through parse status.")]) }) } as any,
      jobs as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await service.processDocumentVersion("ver-status", 1);

    expect(parsePrisma.documentVersion.update).toHaveBeenCalledWith({
      where: { id: "ver-status", parseRevision: 1, document: { currentVersionId: "ver-status", archivedAt: null } },
      data: { status: "processing" }
    });
    expect(parsePrisma.documentVersion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "ver-status", parseRevision: 1 },
        data: expect.objectContaining({ status: "processing" })
      })
    );

    const embedPrisma = {
      $queryRaw: vi.fn().mockResolvedValue([{ signature: "39270bda262c8140" }]),
      projectDriveFile: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn().mockResolvedValue({count:1}) },
      project: { findUnique: vi.fn().mockResolvedValue({ id: "project-1" }) },
      document: {
        findMany: vi.fn().mockResolvedValue([{ id: "doc-status", currentVersionId: "ver-status" }])
      },
      documentVersion: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "ver-status", projectId: "project-1", parseRevision: 1, document: { projectId: "project-1", currentVersionId: "ver-status" } }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "ver-status",
            checksumSha256: "checksum",
            parseRevision: 1,
            processedAt: new Date("2026-05-01T00:00:00.000Z"),
            status: "processing",
            createdAt: new Date("2026-05-01T00:00:00.000Z")
          }
        ]),
        updateMany: vi.fn().mockResolvedValue(undefined)
      },
      documentChunk: {
        findMany: vi.fn().mockResolvedValue([{ id: "chunk-status", content: "Ready text", contextualContent: "Status PRD\nReady text" }])
      },
      socratesSuggestion: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      jobRun: { upsert: vi.fn().mockResolvedValue(undefined) },
      $executeRawUnsafe: vi.fn().mockResolvedValue(undefined)
    } as any;
    const embedService = new DocumentService(
      embedPrisma,
      {} as any,
      jobs as any,
      { embedText: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]) } as any,
      { transcribeAudio: vi.fn() } as any,
      { ensureProjectManager: vi.fn(), ensureProjectAccess: vi.fn() } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    (embedService as any).env={RUNTIME_PROFILE:'desktop-local'};
    await embedService.embedDocumentChunks("ver-status", 1);
    expect(embedPrisma.projectDriveFile.updateMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({documentVersionId:'ver-status',metadataJson:{path:['desktop'],equals:true}}),data:expect.objectContaining({indexStatus:'indexed',lastError:null})}));

    expect(embedPrisma.documentVersion.updateMany).toHaveBeenCalledWith({
      where: { id: "ver-status", parseRevision: 1 },
      data: { status: "ready" }
    });
  });

  it("returns message evidence with linked documents, changes, and decisions", async () => {
    const prisma = {
      communicationMessage: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          senderLabel: "Client stakeholder",
          sentAt: new Date("2026-02-01T10:00:00.000Z"),
          bodyText: "We need the reporting feature to show weekly summaries.",
          messageType: "email",
          replyToMessageId: null,
          thread: {
            id: "thread-1",
            subject: "Reporting feature request",
            participantsJson: ["client@acme.com"],
            startedAt: new Date("2026-02-01T09:00:00.000Z"),
            lastMessageAt: new Date("2026-02-01T10:00:00.000Z")
          }
        })
      },
      specChangeLink: {
        findMany: vi.fn((args?: any) => {
          // First call: links from message / thread to proposals
          if (args?.where?.OR) {
            return Promise.resolve([
              {
                specChangeProposalId: "proposal-1",
                linkType: "message",
                linkRefId: "msg-1",
                proposal: {
                  id: "proposal-1",
                  title: "Add weekly reporting",
                  summary: "Client requested weekly reporting summaries",
                  proposalType: "requirement_update",
                  status: "accepted",
                  decisionRecordId: "decision-1",
                  decisionRecord: {
                    id: "decision-1",
                    title: "Weekly reporting accepted",
                    statement: "Implement weekly digest endpoint",
                    status: "accepted"
                  }
                }
              }
            ]);
          }
          // Second call: section links for the proposal
          if (args?.where?.specChangeProposalId?.in) {
            return Promise.resolve([
              { specChangeProposalId: "proposal-1", linkType: "document_section", linkRefId: "sec-1" }
            ]);
          }
          return Promise.resolve([]);
        })
      },
      documentSection: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-1",
            anchorId: "reporting",
            pageNumber: 5,
            headingPath: ["Features", "Reporting"],
            normalizedText: "The system shall support weekly reporting.",
            orderIndex: 10,
            documentVersionId: "ver-1",
            documentVersion: {
              documentId: "doc-1",
              document: { title: "Core PRD" }
            }
          }
        ])
      },
      auditEvent: {
        create: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const telemetry = { increment: vi.fn(), observeDuration: vi.fn() };

    const service = new DocumentService(
      withViewerGrants(prisma),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      {
        ensureProjectManager: vi.fn(),
        ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" })
      } as any,
      { record: vi.fn() } as any,
      telemetry as any
    );

    const result = await service.getMessageEvidence("project-1", "msg-1", "user-1");

    expect(result.message.id).toBe("msg-1");
    expect(result.message.senderLabel).toBe("Client stakeholder");
    expect(result.thread.id).toBe("thread-1");
    expect(result.thread.subject).toBe("Reporting feature request");

    expect(result.linkedDocuments).toHaveLength(1);
    expect(result.linkedDocuments[0]).toMatchObject({
      sectionId: "sec-1",
      anchorId: "reporting",
      pageNumber: 5,
      documentId: "doc-1",
      documentTitle: "Core PRD",
      openTarget: expect.objectContaining({ targetType: "document_section" })
    });

    expect(result.linkedChanges).toHaveLength(1);
    expect(result.linkedChanges[0]).toMatchObject({
      proposalId: "proposal-1",
      title: "Add weekly reporting",
      status: "accepted"
    });

    expect(result.linkedDecisions).toHaveLength(1);
    expect(result.linkedDecisions[0]).toMatchObject({
      id: "decision-1",
      title: "Weekly reporting accepted"
    });

    expect(result.openTargets.thread).toMatchObject({ targetType: "thread" });
    expect(result.openTargets.documents).toHaveLength(1);
  });

  it("returns empty linked arrays when message has no proposal associations", async () => {
    const prisma = {
      communicationMessage: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: "msg-orphan",
          threadId: "thread-orphan",
          senderLabel: "Client",
          sentAt: new Date("2026-03-01T08:00:00.000Z"),
          bodyText: "Just a general question.",
          messageType: "slack",
          replyToMessageId: null,
          thread: {
            id: "thread-orphan",
            subject: "General question",
            participantsJson: [],
            startedAt: new Date("2026-03-01T08:00:00.000Z"),
            lastMessageAt: new Date("2026-03-01T08:00:00.000Z")
          }
        })
      },
      specChangeLink: {
        findMany: vi.fn().mockResolvedValue([])
      },
      auditEvent: {
        create: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    const service = new DocumentService(
      withViewerGrants(prisma, "dev"),
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      {
        ensureProjectManager: vi.fn(),
        ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "dev" })
      } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    const result = await service.getMessageEvidence("project-1", "msg-orphan", "dev-1");

    expect(result.linkedDocuments).toEqual([]);
    expect(result.linkedChanges).toEqual([]);
    expect(result.linkedDecisions).toEqual([]);
    expect(result.openTargets.documents).toEqual([]);
  });

  it("rejects client role access to message evidence", async () => {
    const prisma = {} as any;

    const service = new DocumentService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { embedText: vi.fn() } as any,
      { transcribeAudio: vi.fn() } as any,
      {
        ensureProjectManager: vi.fn(),
        ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "client" })
      } as any,
      { record: vi.fn() } as any,
      { increment: vi.fn(), observeDuration: vi.fn() } as any
    );

    await expect(service.getMessageEvidence("project-1", "msg-1", "client-1")).rejects.toMatchObject({
      statusCode: 403,
      code: "client_message_access_forbidden"
    });
  });
});


describe("final upload authorization", () => {
  const signed = { userId: "user", orgId: "org", sessionId: "session", organizationMembershipId: "grant" };
  const manager = { isActive: true, projectRole: "manager", workspaceRoleDefault: "manager" };
  const grant = (overrides: object = {}) => ({
    $queryRaw: vi.fn().mockResolvedValueOnce([{ ...manager, ...overrides }])
      .mockResolvedValueOnce([{ expiresAt: new Date(Date.now() + 60000) }])
  });
  const check = (tx: ReturnType<typeof grant>, equal = false) => lockUploadAuthority(tx as any,
    { MVP_MODE: true, MVP_EQUAL_PROJECT_ACCESS: equal }, "project", "org", "user");

  it("uses the current project and workspace grant, including equal access mode", async () => {
    await withAuthenticatedRequest(signed, async () => {
      await expect(check(grant({ projectRole: "dev" }))).rejects.toMatchObject({ statusCode: 403 });
      await expect(check(grant({ workspaceRoleDefault: "dev" }))).resolves.toBeUndefined();
      await expect(check(grant({ workspaceRoleDefault: "client" }))).rejects.toMatchObject({ statusCode: 403 });
      await expect(check(grant({ projectRole: "client" }), true)).rejects.toMatchObject({ statusCode: 403 });
      await expect(check(grant({ isActive: false }), true)).rejects.toMatchObject({ statusCode: 403 });
      await expect(check(grant({ projectRole: "dev", workspaceRoleDefault: "dev" }), true)).resolves.toBeUndefined();
      await expect(check(grant({ workspaceRoleDefault: "client" }), true)).rejects.toMatchObject({ statusCode: 403 });
    });
    const tx = grant();
    await expect(withAuthenticatedRequest({ ...signed, orgId: "other" }, () => check(tx))).rejects.toMatchObject({ statusCode: 403 });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("discards a failed attempt without needing readback but keeps bytes on an unknown commit outcome", async () => {
    for (const state of ["storage", "revoked", "uncertain"] as const) {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValueOnce(state === "revoked" ? [] : [manager])
          .mockResolvedValueOnce([{ expiresAt: new Date(Date.now() + 60000) }]),
        document: { create: vi.fn(async () => ({ id: "doc" })), update: vi.fn() },
        documentVersion: { create: vi.fn(async () => ({ id: "version", status: "pending", parseRevision: 1 })) },
        jobRun: { upsert: vi.fn() }
      };
      const db = {
        project: { findUniqueOrThrow: vi.fn(async () => ({ id: "project", orgId: "org" })) },
        document: { findFirst: vi.fn(async () => null) },
        documentVersion: { findUnique: vi.fn().mockRejectedValue(new Error("Database unavailable")) },
        $transaction: vi.fn(async work => { await work(tx); throw new Error("Lost commit acknowledgement"); })
      };
      const storage = {
        putObject: vi.fn(async (_input: { key: string }) => { if (state === "storage") throw new Error("Lost write acknowledgement"); }),
        deleteObject: vi.fn().mockRejectedValueOnce(new Error("Lost delete acknowledgement")).mockResolvedValueOnce(undefined)
      };
      const jobs = { enqueue: vi.fn() };
      const docs = new DocumentService(db as any, storage as any, jobs as any, {} as any, {} as any,
        { ensureProjectMemberCanUploadContext: vi.fn() } as any, { recordWithClient: vi.fn() } as any, {} as any);
      const result = withAuthenticatedRequest(signed, () => docs.uploadFile({
        actorUserId: "user", projectId: "project", title: "Upload", kind: "other", visibility: "internal",
        contentType: "text/plain", fileName: "example.txt", buffer: Buffer.from("Synthetic upload")
      }));
      if (state !== "uncertain") {
        if (state === "storage") await expect(result).rejects.toThrow("Lost write acknowledgement");
        else await expect(result).rejects.toMatchObject({ statusCode: 403 });
        expect(db.documentVersion.findUnique).not.toHaveBeenCalled();
        const key = storage.putObject.mock.calls[0][0].key;
        expect(storage.deleteObject.mock.calls).toEqual([[key], [key]]);
      } else {
        await expect(result).rejects.toThrow("Lost commit acknowledgement");
        expect(db.documentVersion.findUnique).toHaveBeenCalledOnce();
        expect(storage.deleteObject).not.toHaveBeenCalled();
      }
      expect(jobs.enqueue).not.toHaveBeenCalled();
    }
  });

  it.each(["late", "own", "other"] as const)("protects bytes across a lost commit acknowledgement with a %s commit", async outcome => {
    const bytes = Buffer.from("Synthetic ambiguous upload");
    const files = new Map<string, Buffer>();
    type Stored = { id: string; fileKey: string };
    let staged: Stored;
    let committed: Stored | null = null;
    const tx = {
      ...grant(),
      document: { create: vi.fn(async () => ({ id: "doc" })), update: vi.fn() },
      documentVersion: { create: vi.fn(async ({ data }: { data: Stored }) => {
        staged = { id: data.id, fileKey: data.fileKey };
        return { ...staged, status: "pending", parseRevision: 1 };
      }) },
      jobRun: { upsert: vi.fn() }
    };
    const db = {
      project: { findUniqueOrThrow: vi.fn(async () => ({ id: "project", orgId: "org" })) },
      document: { findFirst: vi.fn(async () => null) },
      documentVersion: { findUnique: vi.fn(async () => committed) },
      $transaction: vi.fn(async work => {
        await work(tx);
        if (outcome === "own") committed = staged;
        if (outcome === "other") {
          committed = { id: staged.id, fileKey: "winner" };
          files.set("winner", bytes);
        }
        throw new Error("Lost commit acknowledgement");
      })
    };
    const storage = {
      putObject: vi.fn(async ({ key, body }: { key: string; body: Buffer }) => { files.set(key, body); }),
      deleteObject: vi.fn(async (key: string) => { files.delete(key); })
    };
    const jobs = { enqueue: vi.fn() };
    const docs = new DocumentService(db as any, storage as any, jobs as any, {} as any, {} as any,
      { ensureProjectMemberCanUploadContext: vi.fn() } as any, { recordWithClient: vi.fn() } as any, {} as any);
    await expect(withAuthenticatedRequest(signed, () => docs.uploadFile({
      actorUserId: "user", projectId: "project", title: "Upload", kind: "other", visibility: "internal",
      contentType: "text/plain", fileName: "example.txt", buffer: bytes
    }))).rejects.toThrow("Lost commit acknowledgement");
    expect(db.documentVersion.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: staged!.id }, select: { fileKey: true }
    });
    if (outcome === "late") {
      // A different connection saw no row. The original COMMIT only
      // becomes visible after the failed request has finished cleanup.
      expect(committed).toBeNull();
      committed = staged!;
    }
    const visible = await db.documentVersion.findUnique();
    expect(files.get(visible!.fileKey)).toEqual(bytes);
    expect([...files.keys()]).toEqual([visible!.fileKey]);
    expect(storage.deleteObject).toHaveBeenCalledTimes(outcome === "other" ? 1 : 0);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("checks the access token and refresh session after waiting for both locks", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      for (const expired of ["session", "access"]) {
        const tx = { $queryRaw: vi.fn().mockResolvedValueOnce([manager]).mockImplementationOnce(async () => {
          clock.mockReturnValue(now + 5000);
          return [{ expiresAt: new Date(now + (expired === "session" ? 2500 : 30000)) }];
        }) };
        clock.mockReturnValue(now);
        const accessExpiresAt = (now + (expired === "access" ? 2500 : 30000)) / 1000;
        await expect(withAuthenticatedRequest({ ...signed, accessExpiresAt }, () => check(tx))).rejects.toMatchObject({
          code: expired === "session" ? "session_revoked" : "access_token_expired"
        });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      }
    } finally {
      clock.mockRestore();
    }
  });
});
