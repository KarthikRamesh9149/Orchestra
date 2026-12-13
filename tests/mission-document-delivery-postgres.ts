import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { JobNames, type JobDispatcher } from "../src/lib/jobs/types.js";
import { DocumentService } from "../src/modules/documents/service.js";

// Part of --drive. All changes during reads commit on the second connection.
export async function verifyDocumentDelivery(db: PrismaClient, engine: Awaited<ReturnType<typeof createLocalEngine>>,
  { id: userId, orgId }: { id: string; orgId: string }, email: string) {
  const { prisma, services, storage, transcriptionProvider, telemetry, env } = engine.context;
  const projectId = randomUUID();
  await db.project.create({ data: { id: projectId, orgId, createdBy: userId, status: "active", name: "Delivery fixture", slug: "delivery-fixture" } });
  await db.projectMember.create({ data: { projectId, userId, projectRole: "manager" } });
  const docs = Array.from({ length: 257 }, (_, i) => ({
    id: randomUUID(), currentVersionId: randomUUID(), projectId, uploadedBy: userId,
    title: "Private delivery " + i, visibility: "internal" as const, kind: "reference" as const,
    createdAt: new Date(Date.now() - i * 1000)
  }));
  const first = docs[0], versionId = first.currentVersionId;
  const versions = docs.map(doc => ({
    id: doc.currentVersionId, projectId, documentId: doc.id, uploadedBy: userId,
    fileKey: "fixture/" + doc.id, checksumSha256: createHash("sha256").update(doc.id).digest("hex"), fileSize: 8, mimeType: "text/plain", status: "ready" as const
  }));
  const historical = { ...versions[0], id: randomUUID(), checksumSha256: createHash("sha256").update("historical fixture").digest("hex"), fileKey: "fixture/history" };
  await db.document.createMany({ data: docs });
  await db.documentVersion.createMany({ data: [...versions, historical] });
  await db.documentVersion.update({ where: { id: versionId }, data: { sourceLabel: "google_drive" } });
  const connection = await db.projectDriveConnection.create({ data: {
    projectId, orgId, connectedByUserId: userId, status: "connected", accessMode: "selected_files", credentialRef: "synthetic-fixture", connectedAt: new Date()
  } });
  const root = await db.projectDriveSyncRoot.create({ data: {
    projectId, orgId, connectionId: connection.id, name: "Source", googleFileId: "selected", selected: true,
    rootType: "selected_file", includeChildren: false, mimeTypeAllowlist: ["text/plain"]
  } });
  const file = await db.projectDriveFile.create({ data: {
    projectId, orgId, connectionId: connection.id, driveFileId: "selected", documentId: first.id,
    documentVersionId: versionId, name: "Private fixture source", ownersSummary: "Private fixture owner",
    mimeType: "text/plain", indexStatus: "indexed"
  } });
  const select = (selected: boolean) => db.projectDriveSyncRoot.update({ where: { id: root.id }, data: { selected } });

  // Two vector writes and a committed source receipt must survive the first
  // interrupted publish, even when the worker is reconstructed for retry.
  await db.documentVersion.update({ where: { id: versionId }, data: { status: "processing" } });
  await db.documentChunk.createMany({ data: [0, 1].map(chunkIndex => ({
    projectId, documentVersionId: versionId, parseRevision: 1, chunkIndex,
    content: "Synthetic text", lexicalContent: "Synthetic text", tokenCount: 2
  })) });
  const embedKey = jobKeys.embedDocumentChunks(versionId, 1);
  const ledger = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  let calls = 0;
  const dispatched: string[] = [];
  const jobs: JobDispatcher = {
    async enqueue(name) { assert.equal(name, JobNames.refreshDashboardSnapshot); },
    async enqueueSourceRefresh(request, retry) {
      assert(!retry);
      dispatched.push(request.idempotencyKey);
      assert.equal((await ledger(embedKey)).status, "completed");
      assert.equal((await ledger(request.idempotencyKey)).status, "pending");
      assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } })).status, "ready");
      if (dispatched.length === 1) throw new Error("Synthetic send interrupted");
      return "scheduled";
    }
  };
  const embed = () => new DocumentService(prisma, storage, jobs, { embedText: async () => {
    calls++;
    return Array(1536).fill(0.25);
  } }, transcriptionProvider, services.projectService, services.auditService, telemetry,
  { ...env, RUNTIME_PROFILE: "self-hosted", ORCHESTRA_PROFILE: "full", MVP_BETA_MODE: false }).embedDocumentChunks(versionId, 1);
  await assert.rejects(embed(), /Synthetic send interrupted/);
  assert.equal((await ledger(embedKey)).status, "completed");
  assert.equal((await ledger(dispatched[0])).lastError, "dispatch_failed");
  assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } })).status, "ready");
  const sourceWhere = { idempotencyKey: dispatched[0] };
  await db.jobRun.update({ where: sourceWhere, data: { lastError: "handler_failed", attemptCount: 1 } });
  await assert.rejects(embed(), { code: "source_refresh_unavailable" });
  assert.equal((await ledger(dispatched[0])).lastError, "handler_failed");
  await db.jobRun.update({ where: sourceWhere, data: { lastError: "dispatch_failed", attemptCount: 0 } });
  await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
  await assert.rejects(embed(), { code: "source_access_changed" });
  await db.project.update({ where: { id: projectId }, data: { status: "active" } });
  await db.documentVersion.update({ where: { id: versionId }, data: { parseRevision: 2 } });
  await assert.rejects(embed(), { code: "source_access_changed" });
  await db.documentVersion.update({ where: { id: versionId }, data: { parseRevision: 1 } });
  await select(false);
  await assert.rejects(embed(), { code: "source_access_changed" });
  await select(true);
  await db.document.update({ where: { id: first.id }, data: { currentVersionId: historical.id } });
  await assert.rejects(embed(), { code: "source_access_changed" });
  await db.document.update({ where: { id: first.id }, data: { currentVersionId: versionId } });
  assert.equal(dispatched.length, 1);
  assert.equal((await ledger(dispatched[0])).lastError, "dispatch_failed");
  await embed();
  await embed();
  assert.equal(calls, 2);
  assert.deepEqual(dispatched, [dispatched[0], dispatched[0]]);
  assert.equal((await ledger(embedKey)).attemptCount, 1);
  assert.equal((await ledger(dispatched[0])).status, "pending");
  console.log("PASS committed embedding recovery sent the same outstanding receipt after restart, denied withdrawal and replacement, two synthetic calls total");

  const secret = randomUUID() + randomUUID();
  await db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(secret, 4) } });
  const { accessToken } = await services.authService.login({ email, password: secret, sessionMode: "bearer" });
  const headers = { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + accessToken };
  const get = (suffix: string) => engine.app.inject({ url: "/v1/projects/" + projectId + "/documents" + suffix, headers });
  const detail = "/" + first.id;
  const allowed = await get(detail);
  assert.equal(allowed.statusCode, 200);
  assert(allowed.json().data.versions.some((v: { id: string }) => v.id === historical.id));
  assert.equal(allowed.json().data.source.ownersSummary, "Private fixture owner");
  // Both responses have zero visible items. Only the off-page totals change.
  const page = "?page=258&pageSize=1";
  const empty = (await get(page)).json();
  assert.equal(empty.meta.totalCount, 257);
  assert.deepEqual(empty.data, []);
  let mode = "page", reached = false;
  const hooked = prisma.$extends({ query: {
    document: { async findMany({ args, query }) {
      const rows = await query(args);
      if (!reached && mode === "page" && args.skip === 256) {
        await select(false);
        reached = true;
      }
      return rows;
    } },
    projectDriveFile: { async findFirst({ args, query }) {
      const row = await query(args);
      if (!reached && mode === "owner") {
        await db.projectDriveFile.update({ where: { id: file.id }, data: { ownersSummary: "Replacement" } });
        reached = true;
      }
      return row;
    } },
    projectNotionResource: { async findFirst({ args, query }) {
      const row = await query(args);
      if (!reached && mode === "history") {
        // The current version is untouched. An older binding is no longer readable.
        await db.documentVersion.update({ where: { id: historical.id }, data: { sourceLabel: "notion" } });
        reached = true;
      }
      if (!reached && mode === "logout") {
        await db.refreshToken.updateMany({ where: { userId, orgId, revokedAt: null }, data: { revokedAt: new Date() } });
        reached = true;
      }
      return row;
    } }
  } });
  Reflect.set(services.documentService, "prisma", hooked);
  try {
    for (mode of ["page", "owner", "history", "logout"]) {
      reached = false;
      const response = await get(mode === "page" ? page : detail);
      assert(reached, mode + " barrier did not execute");
      assert.equal(response.statusCode, 409, mode);
      assert.equal(response.json().data, null);
      assert.doesNotMatch(response.body, /Private delivery|Private fixture|totalCount|Replacement/);
      if (mode === "page") await select(true);
      if (mode === "history") await db.documentVersion.update({ where: { id: historical.id }, data: { sourceLabel: null } });
    }
  } finally {
    Reflect.set(services.documentService, "prisma", prisma);
  }
  console.log("PASS signed metadata withheld off-page counts, owner changes, withdrawn history and session loss, keeping authorized history readable");
}
