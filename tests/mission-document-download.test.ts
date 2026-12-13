import jwt from "@fastify/jwt";
import Fastify from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { get, type IncomingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { toAppError } from "../src/app/errors.js";
import { registerDocumentRoutes } from "../src/modules/documents/routes.js";

// Use the signed organization + project guard and Node's real HTTP serializer.
// Only the database and already-verified source snapshot are synthetic.
async function fixture(fileName: string, fault?: "header" | "media") {
  const app = Fastify();
  const userId = randomUUID(), orgId = randomUUID(), projectId = randomUUID();
  const documentId = randomUUID(), versionId = randomUUID();
  const source = Buffer.from("Synthetic private document");
  const checksumSha256 = createHash("sha256").update(source).digest("hex");
  const stream = Readable.from([source]);
  const closed = vi.fn();
  stream.once("close", closed);
  const read = vi.fn(async () => ({
    stream, fileName, versionId, checksumSha256, size: source.length,
    contentType: fault === "media" ? "text/plain\r\nInvalid: header" : "text/plain",
    grantBinding: "a".repeat(64),
  }));
  const member = { id: randomUUID(), userId, projectId, projectRole: "manager", isActive: true };
  const appContext = {
    env: { RUNTIME_PROFILE: "self-hosted" },
    prisma: {
      organizationMembership: { findUnique: async () => ({
        id: randomUUID(), userId, organizationId: orgId, isActive: true, user: { isActive: true },
        workspaceRoleDefault: "manager", globalRole: "user",
      }) },
      projectMember: { findFirst: async () => member },
    },
    services: { documentService: { getOriginalFile: read } },
  };
  Object.assign(app, { appContext });
  app.register(jwt, { secret: randomUUID() });
  app.addHook("onRequest", async (request, reply) => {
    Object.assign(request, { appContext });
    if (fault === "header") {
      const set = reply.header.bind(reply);
      reply.header = (name, value) => {
        if (name === "content-disposition") throw new Error(fileName);
        return set(name, value);
      };
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const mapped = toAppError(error);
    return reply.status(mapped.statusCode).send({ code: mapped.code, message: mapped.message });
  });
  app.register(registerDocumentRoutes);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const url = `${origin}/projects/${projectId}/documents/${documentId}/file?versionId=${versionId}`;
  const token = app.jwt.sign({ typ: "access", userId, orgId });
  const fetchFile = (signed = true) => new Promise<{ status?: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    get(url, {
      headers: signed ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000), agent: false,
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
  return { app, fetchFile, source, member, read, stream, closed, versionId, checksumSha256 };
}

it.each([
  ["Résumé 你好 (v2)'📄.txt", "Résumé 你好 (v2)'📄.txt"],
  ["file\r\nX-Test: /private\\\u202ehidden\ud800.txt", "file__X-Test: _private__hidden_.txt"],
  ["📄".repeat(500) + ".txt", "📄".repeat(45) + ".txt"],
  ["Design brief.txt", "Design brief.txt"],
  ['"Café" ; 100% * \nquarterly.txt', '"Café" ; 100% * _quarterly.txt'],
])("streams a bounded Unicode disposition over authenticated HTTP (case %#)", async (title, expected) => {
  const { app, fetchFile, source, member, read, stream, closed, versionId, checksumSha256 } = await fixture(title);
  try {
    expect((await fetchFile(false)).status).toBe(401);
    member.projectRole = "client";
    const denied = await fetchFile();
    expect(denied.status).toBe(403);
    expect(denied.headers["content-disposition"]).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    member.projectRole = "manager";
    const { status, body, headers } = await fetchFile();
    expect(status).toBe(200);
    expect(body).toEqual(source);
    expect(headers["x-orchestra-document-version"]).toBe(versionId);
    expect(headers["x-orchestra-document-sha256"]).toBe(checksumSha256);
    expect(headers["x-orchestra-document-grant"]).toBeUndefined();
    expect(headers["x-test"]).toBeUndefined();
    const disposition = headers["content-disposition"]!;
    expect(disposition.length).toBeLessThan(700);
    const match = /^inline; filename="([a-zA-Z0-9 ._-]{1,96}\.txt)"; filename\*=UTF-8''([-a-zA-Z0-9._~%]+)$/.exec(disposition);
    expect(match).not.toBeNull();
    expect(decodeURIComponent(match![2])).toBe(expected);
    if (title === "Design brief.txt") expect(match![1]).toBe(title);
    expect(stream.destroyed).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
  } finally { await app.close(); }
});

it.each(["header", "media"] as const)("releases a verified snapshot on a %s fault without sending its metadata", async fault => {
  const title = "private-source.txt";
  const { app, fetchFile, source, stream, closed, versionId, checksumSha256 } = await fixture(title, fault);
  try {
    const { status, body, headers } = await fetchFile();
    expect(stream.destroyed).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
    expect(status).toBe(503);
    expect(JSON.parse(body.toString()).code).toBe("document_bytes_unavailable");
    expect(headers["cache-control"]).toContain("no-store");
    for (const name of ["content-disposition", "x-orchestra-document-version", "x-orchestra-document-sha256", "x-orchestra-document-grant"]) {
      expect(headers[name]).toBeUndefined();
    }
    for (const secret of [source.toString(), title, versionId, checksumSha256]) expect(body.toString()).not.toContain(secret);
  } finally { await app.close(); }
});
