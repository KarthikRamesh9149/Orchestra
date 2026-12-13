import Fastify from "fastify";
import { randomUUID, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { toAppError } from "../src/app/errors.js";
import { registerDocumentRoutes } from "../src/modules/documents/routes.js";
import { DocumentService } from "../src/modules/documents/service.js";

// This fixture exercises route serialization in both runtime profiles.
// tests/mission-history-postgres.ts exercises the real signed access guard.
vi.mock("../src/app/auth.js", () => ({ internalAuthGuard: (handler: unknown) => handler, requireManager: vi.fn() }));
const projectId = randomUUID(), documentId = randomUUID(), versionId = randomUUID();
const path = `/projects/${projectId}/documents/${documentId}/file`;
const source = "Synthetic confidential original";
const checksumSha256 = createHash("sha256").update(source).digest("hex");
const read = vi.fn(async () => ({
  versionId, checksumSha256, grantBinding: "a".repeat(64), contentType: "text/plain",
  size: Buffer.byteLength(source), stream: Readable.from([Buffer.from(source)]), fileName: "private-title.txt",
}));

function endpoint(profile = "hosted", documentService: Pick<DocumentService, "getOriginalFile"> = { getOriginalFile: read }) {
  const app = Fastify();
  const appContext = { env: { RUNTIME_PROFILE:profile }, services: { documentService } };
  Object.assign(app, {appContext});
  app.addHook("onRequest", async request => {
    Object.assign(request, {appContext, authUser:{userId:"synthetic"}});
  });
  app.setErrorHandler((error, _request, reply) => {
    const mapped = toAppError(error);
    return reply.status(mapped.statusCode).send({code:mapped.code,message:mapped.message});
  });
  app.register(registerDocumentRoutes);
  return app;
}

afterEach(() => read.mockClear());

it.each(["intact", "altered", "truncated", "unavailable", "replaced"])(
  "checks the real service snapshot before HTTP success or verification (%s)", async fault => {
    const doc = { id: documentId, projectId, currentVersionId: versionId, title: "private-title" };
    const version = { id: versionId, projectId, documentId, checksumSha256, status: "ready", parseRevision: 1,
      mimeType: "text/plain", fileKey: "private-location", fileSize: BigInt(Buffer.byteLength(source)) };
    const member = { projectRole: "manager", id: "member", updatedAt: new Date(0) };
    const db = {
      document: { findFirstOrThrow: async () => ({ ...doc }) },
      documentVersion: { findFirstOrThrow: async () => ({ ...version }) },
      projectMember: { findFirst: async () => member }
    };
    const storage = { getObjectStream: async () => {
      if (fault === "unavailable") throw Object.assign(new Error(version.fileKey), { statusCode: 400 });
      const bytes = Buffer.from(source);
      if (fault === "altered") bytes[0] ^= 1;
      return { size: bytes.length, stream: Readable.from((async function* () {
        yield fault === "truncated" ? bytes.subarray(1) : bytes;
        if (fault === "replaced") doc.currentVersionId = randomUUID();
      })()) };
    } };
    const service = new DocumentService(db as any, storage as any, {} as any, {} as any, {} as any,
      { ensureProjectAccess: async () => member } as any, {} as any, {} as any, { RUNTIME_PROFILE: "self-hosted" } as any);
    const app = endpoint("self-hosted", service);
    try {
      for (const suffix of ["", "&verify=1"]) {
        doc.currentVersionId = versionId;
        const response = await app.inject({ url: path + "?versionId=" + versionId + suffix });
        if (fault === "intact") {
          expect(response.statusCode).toBe(200);
          if (suffix) expect(response.json().data).toEqual({ versionId, checksumSha256 });
          else {
            expect(response.body).toBe(source);
            expect(response.headers["content-length"]).toBe(String(version.fileSize));
          }
          continue;
        }
        expect(response.statusCode).toBe(fault === "unavailable" ? 503 : 409);
        expect(response.json().code).toBe(fault === "unavailable" ? "document_bytes_unavailable" :
          fault === "replaced" ? "source_access_changed" : "document_bytes_changed");
        for (const text of [source, doc.title, version.fileKey, checksumSha256, versionId]) expect(response.body).not.toContain(text);
        for (const key of ["content-disposition", "x-orchestra-document-sha256", "x-orchestra-document-version", "x-orchestra-document-grant"])
          expect(response.headers[key]).toBeUndefined();
      }
    } finally { await app.close(); }
  });

it.each(["hosted","desktop-local"])("returns only the authorized file identity for %s", async profile => {
  const app = endpoint(profile);
  try {
    const response = await app.inject({url:path+"?versionId="+versionId});
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(source);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["x-orchestra-document-version"]).toBe(versionId);
    expect(response.headers["x-orchestra-document-sha256"]).toBe(checksumSha256);
    expect(response.headers["x-orchestra-document-grant"]).toBe(profile==="desktop-local"?"a".repeat(64):undefined);
    expect(read).toHaveBeenCalledWith(projectId,documentId,"synthetic",expect.any(AbortSignal));
  } finally { await app.close(); }
});

it("rechecks the current file without transferring another copy or disclosing the native grant", async () => {
  const app = endpoint("desktop-local");
  try {
    const response = await app.inject({url:path+"?versionId="+versionId+"&verify=1"});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({data:{versionId,checksumSha256},meta:null,error:null});
    expect(response.headers["x-orchestra-document-grant"]).toBeUndefined();
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect((await read.mock.results[0]!.value).stream.destroyed).toBe(true);
  } finally { await app.close(); }
});

it.each(["","&verify=1"])("rejects a replaced visible version before sending bytes or metadata (%s)", async suffix => {
  const app = endpoint("desktop-local");
  try {
    const response = await app.inject({url:path+"?versionId="+randomUUID()+suffix});
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("source_access_changed");
    for (const text of [source,"private-title",checksumSha256,versionId]) expect(response.body).not.toContain(text);
    for (const key of ["content-disposition","x-orchestra-document-sha256","x-orchestra-document-version","x-orchestra-document-grant"])
      expect(response.headers[key]).toBeUndefined();
    expect((await read.mock.results[0]!.value).stream.destroyed).toBe(true);
  } finally { await app.close(); }
});

it.each(["?versionId=", "?versionId=bad", "?verify=1", "?versionId="+versionId+"&versionId="+versionId])(
  "rejects an invalid or ambiguous version expectation (%s)", async suffix => {
    const app = endpoint();
    try {
      const response = await app.inject({url:path+suffix});
      expect(response.statusCode).toBe(400);
      expect(read).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
