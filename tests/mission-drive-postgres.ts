import { verifyDriveSettings } from "./mission-drive-settings-postgres.js";
import { verifyDocumentDelivery } from "./mission-document-delivery-postgres.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { uploadNativeEvidence } from "../src/desktop/native-upload.js";
import { authorizeActiveOrganization } from "../src/lib/auth/authorization.js";
import { createLocalEngine } from "../src/desktop/engine.js";
import { findStoredDesktopDriveRevision, ingestDesktopDrive } from "../src/desktop/drive-ingest.js";
import { applyDesktopSourceAccess } from "../src/desktop/source-access.js";
import { CredentialVault } from "../src/lib/communications/credential-vault.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { authorizeDocumentEvidence } from "../src/lib/retrieval/source-access.js";
import { JobNames, type JobDispatcher } from "../src/lib/jobs/types.js";
import { MessageIngestionService } from "../src/modules/communications/message-ingestion.service.js";
import { SyncService } from "../src/modules/communications/sync.service.js";
import { DocumentService } from "../src/modules/documents/service.js";
import { GoogleDriveService } from "../src/modules/google-drive/service.js";

// scripts/desktop/mission-decisions.ts --drive, isolated Unix socket only.
// The second Prisma client observes commits independently of the runtime.
export async function verifyDrive(db: PrismaClient, options: { databaseUrl: string; installationRoot: string }) {
  const engine = await createLocalEngine(options);
  const { prisma, storage, transcriptionProvider, services, telemetry, env } = engine.context;
  const { projectService, auditService } = services;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network calls forbidden in the offline document fixture"); };
  try {
    const { id: orgId } = await db.organization.create({ data: { name: "Test bindings", slug: "test-bindings" } });
    const email = "fixture@example.invalid";
    const { id } = await db.user.create({ data: {
      email, normalizedEmail: email, orgId, globalRole: "owner", displayName: "Fixture", workspaceRoleDefault: "manager"
    } });
    const actor = { id, orgId };
    await db.organizationMembership.upsert({
      where: { organizationId_userId: { organizationId: orgId, userId: id } },
      create: { organizationId: orgId, userId: id, globalRole: "owner", workspaceRoleDefault: "manager" }, update: {}
    });
    const { id: projectId } = await projectService.createProject({ orgId, actorUserId: id, name: "Synthetic revisions" });
    const drain = async () => {
      for (let i = 0; i < 40; i++) if (!await engine.worker.runOnce()) return;
      assert.fail("Worker did not finish");
    };
    await drain();
    const bytes = "Only the synthetic reviewer may approve this document. ";
    const file = (fileId: string, version = "1", content = bytes) => ({
      operation: "desktop.drive.ingest", projectId, fileId, version, modifiedTime: "2026-09-13T01:00:00Z",
      name: "Same title", fileName: "Same title.txt", mimeType: "text/plain", contentType: "text/plain",
      base64: Buffer.from(content).toString("base64")
    });
    const ingest = (fileId: string, version = "1", content = bytes) =>
      ingestDesktopDrive(prisma, actor, file(fileId, version, content), services.documentService);
    const withdraw = (resourceId: string) => applyDesktopSourceAccess(db, actor, {
      operation: "desktop.source.access", provider: "drive", resourceId, action: "withdraw"
    });
    const parseWhere = (versionId: string) => ({
      name_idempotencyKey: { name: JobNames.parseDocument, idempotencyKey: jobKeys.parseDocument(versionId, 1) }
    });
    let observed = false;
    const first = await ingestDesktopDrive(prisma, actor, file("alpha"), {
      uploadFile: input => services.documentService.uploadFile({
        ...input, bindSource: async (tx, revision) => {
          await input.bindSource!(tx, revision);
          assert.equal(await db.documentVersion.count({ where: { id: revision.documentVersionId } }), 0);
          assert.equal(await db.projectDriveSyncRoot.count({ where: { projectId, googleFileId: "alpha" } }), 0);
          assert.equal(await db.desktopJob.findUnique({ where: parseWhere(revision.documentVersionId) }), null);
          assert.equal(await engine.worker.runOnce(), false);
          observed = true;
        }
      })
    });
    assert.ok(observed && first.documentVersionId);
    const firstId = first.documentVersionId;
    assert.equal((await db.desktopJob.findUniqueOrThrow({ where: parseWhere(firstId) })).status, "queued");
    assert.equal((await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: jobKeys.parseDocument(firstId, 1) } })).status, "pending");
    assert.equal(await db.projectDriveFile.count({ where: { documentVersionId: firstId, driveFileId: "alpha" } }), 1);
    // Simulate the interrupted, pre-atomic build using only this new fixture's own rows.
    await db.desktopJob.delete({ where: parseWhere(firstId) });
    await db.jobRun.delete({ where: { idempotencyKey: jobKeys.parseDocument(firstId, 1) } });
    assert.equal(await findStoredDesktopDriveRevision(prisma, actor, {
      operation: "desktop.drive.revision", projectId, fileId: "alpha", version: "1", modifiedTime: file("alpha").modifiedTime
    }), null);
    assert.equal((await ingest("alpha")).documentVersionId, firstId);
    assert.equal((await ingest("alpha")).documentVersionId, firstId);
    const second = await ingest("beta");
    assert.notEqual(first.documentId, second.documentId);
    assert.equal(await db.desktopJob.count({ where: { name: JobNames.parseDocument, status: "queued" } }), 2);
    await drain();
    assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: firstId } })).status, "partial");
    assert.equal((await db.desktopJob.findUniqueOrThrow({ where: parseWhere(firstId) })).attempts, 1);
    console.log("PASS atomic desktop binding, interrupted upload recovery, one parse per file and distinct equal-title documents");

    const before = await db.documentVersion.count({ where: { projectId } });
    await assert.rejects(ingestDesktopDrive(prisma, actor, file("alpha", "2", bytes + "Change"), {
      uploadFile: input => services.documentService.uploadFile({
        ...input, bindSource: async (tx, revision) => {
          await withdraw("alpha");
          await input.bindSource!(tx, revision);
        }
      })
    }));
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: first.documentId! } })).currentVersionId, firstId);
    assert.equal(await db.projectDriveSyncRoot.count({ where: { projectId, selected: true, googleFileId: "alpha" } }), 0);
    assert.equal(await db.documentVersion.count({ where: { projectId } }), before);
    assert.equal(await db.desktopJob.count({ where: { status: "queued" } }), 0);
    assert.equal((await ingest("alpha")).documentVersionId, firstId);
    await assert.rejects(ingestDesktopDrive(prisma, actor, file("demoted"), {
      uploadFile: input => services.documentService.uploadFile({
        ...input, bindSource: async (tx, revision) => {
          await db.projectMember.updateMany({ where: { projectId, userId: id }, data: { projectRole: "dev" } });
          await input.bindSource!(tx, revision);
        }
      })
    }), /Manager access changed/);
    await db.projectMember.updateMany({ where: { projectId, userId: id }, data: { projectRole: "manager" } });
    assert.equal(await db.projectDriveSyncRoot.count({ where: { projectId, googleFileId: "demoted" } }), 0);
    assert.equal(await db.documentVersion.count({ where: { projectId } }), before);
    console.log("PASS withdrawal or demotion during binding rolls back the pointer, version, root and queued work");

    const interrupted = await ingest("interrupted");
    const interruptedId = interrupted.documentVersionId!;
    await withdraw("interrupted");
    await drain();
    assert.equal((await db.desktopJob.findUniqueOrThrow({ where: parseWhere(interruptedId) })).status, "failed");
    assert.equal((await ingest("interrupted")).status, "pending");
    const repaired = await db.desktopJob.findUniqueOrThrow({ where: parseWhere(interruptedId) });
    assert.equal(repaired.status, "queued");
    assert.equal(repaired.attempts, 1);
    await db.desktopJob.update({ where: { id: repaired.id }, data: { availableAt: new Date(0) } });
    await drain();
    assert.equal((await db.desktopJob.findUniqueOrThrow({ where: parseWhere(interruptedId) })).attempts, 2);
    const cancelled = await ingest("cancelled");
    const cancelledId = cancelled.documentVersionId!;
    const stopped = await db.desktopJob.findUniqueOrThrow({ where: parseWhere(cancelledId) });
    assert.equal(await new PostgresJobDispatcher(prisma).cancel(stopped.id), true);
    await drain();
    assert.equal((await ingest("cancelled")).status, "failed");
    assert.equal((await db.desktopJob.findUniqueOrThrow({ where: { id: stopped.id } })).status, "cancelled");
    assert.equal(await db.desktopJobCancellation.count({ where: { jobId: stopped.id } }), 1);
    console.log("PASS fresh authorized import recovers a failed parse once, cancellation remains terminal");

    // Run an actual Serializable worker with a fake provider. A second
    // connection commits a change during the first of several embedding calls.
    for (const changed of ["withdraw", "revision"]) {
      const current = await ingest(changed, "1", bytes.repeat(500));
      const versionId = current.documentVersionId!;
      const failures: unknown[] = [];
      let calls = 0;
      const worker = new PostgresWorker(prisma, tx => {
        const docs = new DocumentService(tx, storage, new PostgresJobDispatcher(tx), {
          async embedText() {
            calls++;
            if (calls === 1) {
              if (changed === "withdraw") await withdraw(changed);
              else await db.documentVersion.update({ where: { id: versionId }, data: { parseRevision: 2, status: "pending" } });
            }
            return Array(1536).fill(0.1);
          }
        }, transcriptionProvider, projectService, auditService, telemetry, { ...env, MVP_BETA_MODE: true });
        return {
          [JobNames.parseDocument]: async () => { await docs.processDocumentVersion(versionId, 1); },
          [JobNames.chunkDocument]: async () => { await docs.chunkDocumentVersion(versionId, 1); },
          [JobNames.embedDocumentChunks]: async () => { await docs.embedDocumentChunks(versionId, 1); },
          [JobNames.refreshDashboardSnapshot]: async () => {}
        };
      }, error => failures.push(error));
      for (let i = 0; i < 8 && await worker.runOnce(); i++) { /* consume this import only */ }
      assert.ok(await db.documentChunk.count({ where: { documentVersionId: versionId } }) > 1);
      assert.equal(calls, 1);
      assert.equal(failures.length, 1);
      assert.equal((failures[0] as { code?: string }).code, "source_access_changed");
      const [vectors] = await db.$queryRaw<Array<{ total: number }>>`SELECT COUNT(*)::int AS total FROM document_chunks
        WHERE document_version_id=${versionId}::uuid AND embedding IS NOT NULL`;
      assert.equal(vectors.total, 0);
      const saved = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
      assert.equal(saved.status, changed === "withdraw" ? "failed" : "pending");
      assert.equal(saved.parseRevision, changed === "withdraw" ? 1 : 2);
      if (changed === "withdraw") {
        assert.equal((await ingest(changed, "1", bytes.repeat(500))).status, "pending");
        const retry = await db.desktopJob.findUniqueOrThrow({ where: { name_idempotencyKey: {
          name: JobNames.embedDocumentChunks, idempotencyKey: jobKeys.embedDocumentChunks(versionId, 1)
        } } });
        assert.equal(retry.status, "queued");
        assert.equal((await db.desktopJob.findUniqueOrThrow({ where: parseWhere(versionId) })).attempts, 1);
        await db.desktopJob.update({ where: { id: retry.id }, data: { availableAt: new Date(0) } });
        await drain();
        assert.equal((await db.desktopJob.findUniqueOrThrow({ where: { id: retry.id } })).status, "completed");
      }
    }
    console.log("PASS committed withdrawal and reparse each stop the second provider call and prevent stale vector publication");

    // Hosted dispatcher runs immediately, using a separate connection to
    // assert that the binding and parse ledger precede delivery.
    const hosted = { ...env, RUNTIME_PROFILE: "self-hosted" as const, MVP_BETA_MODE: true };
    let interrupt: "drop" | "error" | "chunk" | "embed" | null = null;
    const deliveries: string[] = [];
    const queue: JobDispatcher = { async enqueue(name, data, key) {
      const { documentVersionId, parseRevision } = data as { documentVersionId: string; parseRevision: number };
      if (name === JobNames.chunkDocument && interrupt === "chunk") return;
      if (name === JobNames.embedDocumentChunks && interrupt === "embed") throw new Error("Offline simulated queue outage");
      if (name === JobNames.parseDocument) {
        const row = await db.documentVersion.findUniqueOrThrow({
          where: { id: documentVersionId }, include: { driveFiles: true, notionResources: true }
        });
        assert.equal(row.driveFiles.length + row.notionResources.length, row.sourceLabel ? 1 : 0);
        assert.equal((await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: key } })).status, "pending");
        deliveries.push(key);
        if (interrupt === "drop") return;
        if (interrupt === "error") throw new Error("Offline simulated queue outage");
        await hostedDocs.processDocumentVersion(documentVersionId, parseRevision);
      } else if (name === JobNames.chunkDocument) await hostedDocs.chunkDocumentVersion(documentVersionId, parseRevision);
      else if (name === JobNames.embedDocumentChunks) await hostedDocs.embedDocumentChunks(documentVersionId, parseRevision);
      else assert.fail("Unexpected offline dispatch");
    } };
    const hostedDocs = new DocumentService(prisma, storage, queue,
      { embedText: async () => Array(1536).fill(0.1) }, transcriptionProvider, projectService, auditService, telemetry, hosted);
    const drive = new GoogleDriveService(prisma, hosted, projectService, auditService, queue, hostedDocs);
    const connection = await db.projectDriveConnection.create({ data: {
      projectId, orgId, connectedByUserId: id, status: "connected", accessMode: "selected_files", credentialRef: "synthetic-fixture", connectedAt: new Date()
    } });
    for (const googleFileId of ["one", "two", "rejected"]) await db.projectDriveSyncRoot.create({ data: {
      projectId, orgId, connectionId: connection.id, name: "Same title", googleFileId, selected: true,
      rootType: "selected_file", includeChildren: false, mimeTypeAllowlist: ["text/plain"]
    } });
    let downloads = 0;
    const syncDrive = async (fileId: string, version = "1", content = bytes, name = "Same title") => {
      Object.assign(drive, { downloadOrExportFile: async () => {
        downloads++;
        return { fileName: "fixture.txt", buffer: Buffer.from(content), contentType: "text/plain" };
      } });
      const counters = { filesDownloaded: 0, filesIndexed: 0, filesFailed: 0, filesSkipped: 0 };
      await (drive as any).processDriveFile(connection, "", { id: fileId, name, version, mimeType: "text/plain" }, counters, false);
      assert.equal(counters.filesFailed, 0);
      return db.projectDriveFile.findUniqueOrThrow({ where: { projectId_driveFileId: { projectId, driveFileId: fileId } } });
    };
    interrupt = "drop";
    const one = await syncDrive("one");
    assert.equal(one.indexStatus, "pending");
    interrupt = null;
    const recovered = await syncDrive("one");
    assert.equal(recovered.indexStatus, "indexed");
    assert.equal(recovered.documentVersionId, one.documentVersionId);
    assert.deepEqual(deliveries, [jobKeys.parseDocument(one.documentVersionId!, 1), jobKeys.parseDocument(one.documentVersionId!, 1)]);
    const two = await syncDrive("two");
    assert.notEqual(one.documentId, two.documentId);
    assert.notEqual(one.documentVersionId, two.documentVersionId);
    const changed = await syncDrive("one", "2", bytes + "Edited.", "Renamed");
    assert.equal(changed.documentId, one.documentId);
    assert.notEqual(changed.documentVersionId, one.documentVersionId);
    const restored = await syncDrive("one", "3");
    assert.equal(restored.documentVersionId, one.documentVersionId);
    assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: one.documentVersionId! } })).parseRevision, 2);
    const previousDownloads = downloads;
    await db.projectDriveSyncRoot.updateMany({ where: { connectionId: connection.id, googleFileId: "rejected" }, data: { selected: false } });
    await syncDrive("rejected");
    assert.equal(downloads, previousDownloads);
    console.log("PASS hosted Drive immediate worker, keyed redelivery after a dropped dispatch, identity, rename, revert and denied download");

    for (const stage of ["chunk", "embed"] as const) {
      const operationId = randomUUID();
      const repeat = () => hostedDocs.uploadFile({
        operationId, projectId, actorUserId: id, title: "Interrupt " + stage, visibility: "internal", kind: "reference",
        buffer: Buffer.from(bytes), fileName: "offline.txt", contentType: "text/plain"
      });
      interrupt = stage;
      if (stage === "chunk") await repeat();
      else await assert.rejects(repeat(), { code: "document_dispatch_failed" });
      interrupt = null;
      assert.equal((await repeat()).documentVersionId, operationId);
      assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: operationId } })).status, "ready");
      for (const key of [jobKeys.parseDocument, jobKeys.chunkDocument, jobKeys.embedDocumentChunks]) {
        const ledger = await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: key(operationId, 1) } });
        assert.equal(ledger.status, "completed");
        assert.equal(ledger.attemptCount, 1);
      }
    }
    console.log("PASS hosted retries resume at a dropped chunk or rejected embedding without repeating completed effects");

    const notion = await db.communicationConnector.create({ data: {
      projectId, provider: "notion", accountLabel: "Offline fixture", createdBy: id, status: "connected",
      configJson: { selectedNotionPageIds: ["page-a", "page-b"] }
    } });
    const sync = new SyncService(prisma, hosted, projectService, auditService, queue, new CredentialVault(hosted), new Map(),
      new MessageIngestionService(prisma, queue), telemetry, hostedDocs);
    const page = async (providerResourceId: string, content = bytes, title = "Same title") => {
      await (sync as any).persistDocumentWorkspaceResources({
        connector: notion, projectId, skippedResources: [], resources: [{
          provider: "notion", providerResourceId, resourceType: "page", selectedResourceId: providerResourceId, title,
          content, contentHash: createHash("sha256").update(content).digest("hex")
        }]
      });
      return db.projectNotionResource.findUniqueOrThrow({ where: { projectId_connectorId_notionResourceId: {
        projectId, connectorId: notion.id, notionResourceId: providerResourceId
      } } });
    };
    interrupt = "error";
    await assert.rejects(page("page-a"), { code: "document_dispatch_failed" });
    interrupt = null;
    const a = await page("page-a");
    const b = await page("page-b");
    assert.equal(a.indexStatus, "ready");
    assert.equal(b.indexStatus, "ready");
    const renamed = await page("page-a", bytes + "Changed.", "New title");
    assert.equal(renamed.documentId, a.documentId);
    assert.notEqual(renamed.documentVersionId, a.documentVersionId);
    const local = await hostedDocs.uploadFile({
      projectId, actorUserId: id, kind: "reference", title: "Same title", visibility: "internal",
      fileName: "local.txt", contentType: "text/plain", buffer: Buffer.from(bytes)
    });
    assert.equal(new Set([one.documentId, two.documentId, a.documentId, b.documentId, local.documentId]).size, 5);
    const canRead = async (documentVersionId: string) => (await authorizeDocumentEvidence(prisma, projectId,
      [{ documentVersionId, documentVersion: { sourceLabel: "notion" } }])).length > 0;
    const select = (configJson: Record<string, string[] | boolean>) =>
      db.communicationConnector.update({ where: { id: notion.id }, data: { configJson } });
    await select({ selectedNotionRootIds: ["PAGEA"] });
    assert.equal(await canRead(renamed.documentVersionId!), true);
    assert.equal(await canRead(b.documentVersionId!), false);
    await db.projectNotionResource.update({ where: { id: b.id }, data: { resourceType: "child_page", selectedResourceId: "page-a" } });
    assert.equal(await canRead(b.documentVersionId!), true);
    await select({ selectedNotionPageIds: ["page-a"], includeChildPages: false });
    assert.equal(await canRead(b.documentVersionId!), false);
    await db.projectNotionResource.update({ where: { id: b.id }, data: { resourceType: "database_item", selectedResourceId: "db-a" } });
    await select({ selectedNotionDatabaseIds: ["db-a"] });
    assert.equal(await canRead(b.documentVersionId!), true);
    await select({ selectedNotionDataSourceIds: ["db-a"], includeDatabaseItems: false });
    assert.equal(await canRead(b.documentVersionId!), false);
    await select({ selectedNotionPageIds: [] });
    assert.equal(await canRead(renamed.documentVersionId!), false);
    await assert.rejects(hostedDocs.getDocument(projectId, a.documentId!, id), { code: "source_access_changed" });
    await assert.rejects(page("page-a", bytes + "Stale grant."));
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: a.documentId! } })).currentVersionId, renamed.documentVersionId);
    console.log("PASS Notion rejected dispatch recovery, distinct Drive, Notion and local files, and stale grant rollback");
    await verifyHostedSyncRace(connection.id, one.documentVersionId!);
    async function verifyHostedSyncRace(connectionId: string, versionId: string) {
      const tasks: Array<Parameters<GoogleDriveService["runSyncJob"]>[0]> = [];
      let saved = 0;
      const observer = new GoogleDriveService(prisma, {
        ...hosted, NODE_ENV: "test", GOOGLE_DRIVE_CONNECTOR_ENABLED: true, BETA_GOOGLE_DRIVE_ENABLED: true,
        BETA_GOOGLE_DRIVE_PICKER_ENABLED: true, GOOGLE_DRIVE_CLIENT_ID: "synthetic-drive",
        BETA_GOOGLE_DRIVE_WEBHOOKS_ENABLED: true, GOOGLE_DRIVE_WEBHOOKS_ENABLED: true,
        GOOGLE_DRIVE_WEBHOOK_TOKEN_SECRET: randomUUID(), GOOGLE_DRIVE_WEBHOOK_URL: "https://example.invalid/webhook",
        GOOGLE_DRIVE_CLIENT_SECRET: "synthetic-drive", GOOGLE_DRIVE_REDIRECT_URI: "https://example.invalid/callback"
      }, projectService, auditService,
        { async enqueue(name, data) {
          assert.equal(name, JobNames.syncGoogleDriveConnection);
          tasks.push(data as typeof tasks[number]);
        } }, hostedDocs, {
          getCredential: async () => ({
            accessToken: "synthetic-token", refreshToken: "synthetic-refresh", expiresAt: new Date(Date.now() + 300_000).toISOString()
          }),
          putCredential: async () => { saved++; return { ref: "synthetic-fixture" }; },
          revokeCredential: async () => undefined
        } as unknown as CredentialVault);
      await verifyDriveSettings(db, engine, observer, {
        userId: id, email, projectId, orgId, connectionId,
        versions: [versionId, two.documentVersionId!]
      });
      const queueSync = async () => {
        await observer.triggerSync(projectId, id, { syncType: "manual" });
        return tasks.shift()!;
      };
      const row = () => db.projectDriveConnection.findUniqueOrThrow({ where: { id: connectionId } });
      const readable = async () => (await authorizeDocumentEvidence(prisma, projectId, [
        { documentVersionId: versionId, documentVersion: { sourceLabel: "google_drive" } }
      ])).length > 0;
      const list = () => observer.listFiles(projectId, id, { limit: 50, includeTrashed: false, includeUnsupported: true });
      const choose = (ids: string[]) => observer.updateSyncRoots(projectId, id, {
        roots: ids.map(googleFileId => ({ rootType: "selected_file", selected: true, includeChildren: false,
          googleFileId, name: "Confidential " + googleFileId }))
      });
      const watchToken = randomUUID();
      const channel = await db.projectDriveWatchChannel.create({ data: {
        projectId, orgId, connectionId, channelId: randomUUID(), tokenHash: createHash("sha256").update(watchToken).digest("hex")
      } });
      const notification = await observer.handleWebhook({
        "x-goog-channel-id": channel.channelId, "x-goog-channel-token": watchToken
      });
      assert(notification.syncQueued);
      assert.equal((await db.auditEvent.findFirstOrThrow({
        where: { entityId: channel.id, eventType: "google_drive.webhook_received" }
      })).actorUserId, null);
      const queuedNotice = tasks.shift()!;
      const activeSync = await queueSync();
      let scopedCalls = 0;
      Object.assign(observer, { runSyncPass: async () => {
        scopedCalls++;
        const syncing = await row();
        await choose(["two", "one"]);
        assert.deepEqual(await row(), syncing, "an identical selection preserves the active attempt");
        await choose(["two"]);
        assert.equal(await readable(), false);
      } });
      await assert.rejects(observer.runSyncJob(activeSync), { code: "google_drive_sync_superseded" });
      await assert.rejects(observer.runSyncJob(queuedNotice), { code: "google_drive_sync_superseded" });
      assert.equal(scopedCalls, 1);
      assert.equal((await row()).status, "connected");
      assert.equal(await db.projectDriveSyncRun.count({ where: {
        id: { in: [activeSync.syncRunId, queuedNotice.syncRunId] }, status: "failed",
        errorCode: "sync_superseded", finishedAt: { not: null }
      } }), 2);
      await choose(["one", "two"]);
      await db.projectDriveWatchChannel.update({ where: { id: channel.id }, data: { status: "expired" } });
      console.log("PASS Drive webhook audit used a system event, exact replay preserved a running sync and a replacement retired two attempts");

      let calls = 0;
      let barrier: () => Promise<void> = async () => {};
      Object.assign(observer, {
        revokeGoogleCredential: async () => true,
        runSyncPass: async () => { calls++; await barrier(); }
      });
      assert.equal(await readable(), true);
      const before = await list();
      assert.ok(before.items.some(file => file.documentVersionId === versionId));
      assert.ok(!JSON.stringify(before).includes("synthetic-fixture"));
      const hostedIds = new Set((await db.projectDriveFile.findMany({
        where: { projectId, connectionId }, select: { id: true }
      })).map(file => file.id));
      const retained = before.items.filter(file => !hostedIds.has(file.id));
      assert.ok(retained.length > 0, "the independent desktop copies remain available");
      const first = await queueSync();
      await assert.rejects(observer.runSyncJob({ ...first, projectId: randomUUID() }), { code: "google_drive_sync_superseded" });
      await assert.rejects(observer.runSyncJob({ ...first, syncType: "webhook" }), { code: "google_drive_sync_superseded" });
      assert.equal(calls, 0);
      await observer.runSyncJob(first);
      await observer.runSyncJob(first);
      assert.equal(calls, 1, "redelivery of a completed run must not contact the provider again");
      const old = await queueSync();
      const rotate = async () => {
        await db.projectDriveConnection.update({ where: { id: connectionId },
          data: { status: "connected", credentialRef: randomUUID(), connectedAt: new Date(), lastErrorCode: null } });
      };
      await rotate();
      await assert.rejects(observer.runSyncJob(old), { code: "google_drive_sync_superseded" });
      assert.equal(calls, 1);
      const replaced = await queueSync();
      barrier = async () => { await rotate(); throw new Error("synthetic transient response"); };
      await assert.rejects(observer.runSyncJob(replaced));
      assert.equal((await row()).status, "connected");
      assert.equal((await row()).lastErrorCode, null);
      const queued = await queueSync();
      const running = await queueSync();
      barrier = async () => {
        assert.equal((await row()).status, "syncing");
        await observer.disconnect(projectId, id);
        assert.equal(await readable(), false);
      };
      await assert.rejects(observer.runSyncJob(running));
      await assert.rejects(observer.runSyncJob(queued));
      assert.equal(calls, 3);
      assert.equal((await row()).status, "disconnected");
      assert.equal((await row()).credentialRef, null);
      assert.equal(await readable(), false);
      assert.deepEqual(await list(), { items: retained, meta: { hasMore: false, nextCursor: null } });
      assert.equal(await db.projectDriveSyncRun.count({ where: {
        id: { in: [running.syncRunId, queued.syncRunId, replaced.syncRunId, old.syncRunId] },
        status: "failed", errorCode: "sync_superseded", finishedAt: { not: null }
      } }), 4);
      console.log("PASS shared Drive completed replay, replaced queued and failing jobs, disconnect during final provider response and stale retry");

      await db.projectDriveConnection.update({ where: { id: connectionId }, data: {
        status: "connected", credentialRef: "synthetic-renewed", connectedAt: new Date(), disconnectedAt: null
      } });
      const retry = await queueSync();
      barrier = async () => { throw new Error("401 unauthorized"); };
      let refreshed = 0;
      Object.assign(observer, { refreshAccessToken: async () => {
        refreshed++;
        await observer.disconnect(projectId, id);
        return { accessToken: "late-reply", expiresIn: 300 };
      } });
      await assert.rejects(observer.runSyncJob(retry), { code: "google_drive_sync_superseded" });
      assert.equal(refreshed, 1);
      assert.equal(calls, 4);
      assert.equal(saved, 0);
      assert.equal((await row()).status, "disconnected");

      await db.projectDriveConnection.update({ where: { id: connectionId }, data: {
        status: "connected", credentialRef: "synthetic-newer", connectedAt: new Date(), disconnectedAt: null
      } });
      const superseded = await queueSync();
      const newer = await queueSync();
      barrier = async () => {
        barrier = async () => {};
        await observer.runSyncJob(newer);
        throw new Error("synthetic response from the older attempt");
      };
      await assert.rejects(observer.runSyncJob(superseded), { code: "google_drive_sync_superseded" });
      await assert.rejects(observer.runSyncJob(superseded), { code: "google_drive_sync_superseded" });
      assert.equal(calls, 6);
      assert.equal((await row()).status, "connected");
      assert.equal((await row()).lastErrorCode, null);
      assert.equal((await db.projectDriveSyncRun.findUniqueOrThrow({ where: { id: newer.syncRunId } })).status, "completed");
      let exposedDuringCleanup = true;
      Object.assign(observer, { revokeGoogleCredential: async () => {
        exposedDuringCleanup = await readable();
        throw new Error("synthetic revocation service outage");
      } });
      await assert.rejects(observer.disconnect(projectId, id), { code: "google_drive_provider_revoke_failed" });
      assert.equal(exposedDuringCleanup, false);
      assert.equal((await row()).status, "disconnected");
      assert.equal(await readable(), false);
      console.log("PASS overlapping attempts and provider cleanup outage preserve the latest authorized outcome");

      const oauth = await observer.initiateConnect({ projectId, actorUserId: id, accessMode: "selected_files" });
      Object.assign(observer, {
        revokeGoogleCredential: async () => true,
        exchangeCode: async () => ({ accessToken: "synthetic-oauth", scopes: ["https://www.googleapis.com/auth/drive.file"] }),
        fetchAbout: async () => { await observer.disconnect(projectId, id); return { sub: "synthetic-sub" }; }
      });
      await assert.rejects(observer.handleOAuthCallback({ code: "synthetic-code", state: new URL(oauth.redirectUrl).searchParams.get("state")! }));
      const closed = await db.projectDriveConnection.findUniqueOrThrow({ where: { id: oauth.connectionId } });
      assert.equal(closed.status, "disconnected");
      assert.equal(closed.credentialRef, null);
      assert.equal(saved, 0);
      console.log("PASS late token refresh and OAuth callback cannot resurrect a disconnected grant or reinsert a credential");

      const older = await observer.initiateConnect({ projectId, actorUserId: id, accessMode: "selected_files" });
      const callback = (url: string) => observer.handleOAuthCallback({
        code: "synthetic-code", state: new URL(url).searchParams.get("state")!
      });
      let replacementId: string | undefined;
      Object.assign(observer, { fetchAbout: async () => {
        const replacement = await observer.initiateConnect({ projectId, actorUserId: id, accessMode: "selected_files" });
        Object.assign(observer, { fetchAbout: async () => ({ sub: "replacement-account" }) });
        replacementId = (await callback(replacement.redirectUrl)).connectionId;
        return { sub: "older-account" };
      } });
      await assert.rejects(callback(older.redirectUrl));
      assert.ok(replacementId);
      const replacement = await db.projectDriveConnection.findUniqueOrThrow({ where: { id: replacementId } });
      assert.equal(replacement.status, "connected");
      assert.equal(replacement.googleAccountSub, "replacement-account");
      assert.equal(saved, 1, "only the latest authorization may publish to the vault");
      assert.equal((await db.projectDriveConnection.findUniqueOrThrow({ where: { id: older.connectionId } })).credentialRef, null);
      console.log("PASS delayed OAuth authorization cannot supersede a completed replacement account");

      // Simulate a workspace upgraded from a build that left older OAuth
      // grants active. Replacement must retire those while preserving native copies.
      await db.projectDriveConnection.update({ where: { id: connectionId }, data: {
        status: "connected", credentialRef: "obsolete-synthetic", disconnectedAt: null
      } });
      assert.equal(await readable(), true);
      const final = await observer.initiateConnect({ projectId, actorUserId: id, accessMode: "selected_files" });
      await callback(final.redirectUrl);
      assert.equal((await row()).status, "disconnected");
      assert.equal((await row()).credentialRef, null);
      assert.equal((await db.projectDriveConnection.findUniqueOrThrow({ where: { id: replacementId } })).status, "disconnected");
      assert.equal(await readable(), false);
      assert.deepEqual(await list(), { items: retained, meta: { hasMore: false, nextCursor: null } });
      console.log("PASS completed OAuth replacement retired older hosted grants and kept separately authorized native copies");
    }
    await verifyDocumentDelivery(db, engine, actor, email);
    await verifyNativeUploads(engine, db, actor);
  } finally {
    globalThis.fetch = originalFetch;
    await engine.close();
  }
}

async function verifyNativeUploads(engine: Awaited<ReturnType<typeof createLocalEngine>>, db: PrismaClient,
  { id: userId, orgId }: { id: string; orgId: string }) {
  const { prisma, services, storage } = engine.context;
  const { id: projectId } = await services.projectService.createProject({
    orgId, actorUserId: userId, name: "Native upload qualification"
  });
  const command = { operation: "evidence.upload", projectId, selectionId: randomUUID() };
  const bytes = Buffer.from("Selected project notes. This revision has a separate file identity.");
  const selection = { fileName: "notes.txt", contentType: "text/plain", base64: bytes.toString("base64"),
    sourceKey: createHash("sha256").update("synthetic-folder/notes.txt").digest("hex") };
  const upload = async () => uploadNativeEvidence(prisma, await authorizeActiveOrganization(prisma, userId, orgId),
    command, selection, services.documentService);
  const member = { projectId_userId: { projectId, userId } };
  const org = { organizationId_userId: { organizationId: orgId, userId } };
  const counts = async () => ({
    documents: await db.document.count({ where: { projectId } }),
    versions: await db.documentVersion.count({ where: { projectId } }),
    uploads: await db.auditEvent.count({ where: { projectId, eventType: "document_uploaded" } }),
    jobs: await db.desktopJob.count(),
    ledger: await db.jobRun.count()
  });
  // A multi-organization user can have legitimate manager grants in both.
  // The installation is bound to only one organization.
  const other = await db.organization.create({ data: { name: "Second tenant", slug: "native-other" } });
  await db.organizationMembership.create({ data: {
    organizationId: other.id, userId, globalRole: "owner", workspaceRoleDefault: "manager"
  } });
  const foreign = await services.projectService.createProject({ orgId: other.id, actorUserId: userId, name: "Foreign project" });
  const authority = await authorizeActiveOrganization(prisma, userId, orgId);
  const baseline = await counts();
  const put = storage.putObject.bind(storage);
  storage.putObject = async () => assert.fail("A foreign tenant must never reach storage");
  try {
    await assert.rejects(uploadNativeEvidence(prisma, authority, { ...command, projectId: foreign.id },
      selection, services.documentService), { code: "project_access_denied" });
    assert.equal(await db.document.count({ where: { projectId: foreign.id } }), 0);
  } finally {
    storage.putObject = put;
  }
  console.log("PASS native owner cannot stage a file in another tenant despite manager rights in both");
  for (const loss of ["member", "role", "organization", "replacement", "workspace", "user", "archived"] as const) {
    let key = "";
    storage.putObject = async input => {
      const result = await put(input);
      key = result.key;
      assert.deepEqual(await storage.getObject(key), bytes);
      // The authority check at command entry already passed. Commit this
      // change on the other connection before the write returns to the caller.
      if (loss === "member") await db.projectMember.update({ where: member, data: { isActive: false } });
      if (loss === "role") await db.projectMember.update({ where: member, data: { projectRole: "dev" } });
      if (loss === "organization") await db.organizationMembership.update({ where: org, data: { isActive: false } });
      if (loss === "replacement") await db.organizationMembership.update({ where: org, data: { id: randomUUID() } });
      if (loss === "archived") await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
      if (loss === "workspace") await db.organizationMembership.update({ where: org, data: { workspaceRoleDefault: "client" } });
      if (loss === "user") await db.user.update({ where: { id: userId }, data: { isActive: false } });
      return result;
    };
    try {
      await assert.rejects(upload(), { code: "project_access_denied" }, "native upload lost " + loss);
      assert.ok(key, "native upload reached storage before losing " + loss);
      assert.deepEqual(await counts(), baseline);
      await assert.rejects(storage.getObject(key), { code: "ENOENT" });
    } finally {
      storage.putObject = put;
      await db.project.update({ where: { id: projectId }, data: { status: "active" } });
      await db.user.update({ where: { id: userId }, data: { isActive: true } });
      await db.organizationMembership.update({ where: org, data: { isActive: true, workspaceRoleDefault: "manager" } });
      await db.projectMember.update({ where: member, data: { isActive: true, projectRole: "manager" } });
    }
  }
  console.log("PASS native command rolled back staged files, versions, jobs and audit on project, role, organization, membership replacement, workspace, user or archive changes");
  // Dashboard refreshes share the queue and can coalesce by minute. Count
  // parse jobs explicitly, then verify replay preserves the entire queue.
  const parseJobs = () => db.desktopJob.count({ where: { name: JobNames.parseDocument } });
  const beforeParse = await parseJobs();
  const saved = await upload();
  const version = await db.documentVersion.findUniqueOrThrow({ where: { id: saved.documentVersionId } });
  assert.deepEqual(await storage.getObject(version.fileKey), bytes);
  assert.equal(version.uploadedBy, userId);
  const idempotencyKey = jobKeys.parseDocument(version.id, version.parseRevision);
  const parse = await db.desktopJob.findUniqueOrThrow({ where: {
    name_idempotencyKey: { name: JobNames.parseDocument, idempotencyKey }
  } });
  assert.equal(parse.status, "queued");
  assert.deepEqual(parse.payload, { documentVersionId: version.id, parseRevision: version.parseRevision });
  assert.equal((await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } })).status, "pending");
  const published = await counts();
  assert.equal(published.documents, 1);
  assert.equal(published.versions, 1);
  assert.equal(published.uploads, 1);
  assert.equal((await upload()).documentVersionId, saved.documentVersionId);
  assert.equal(await parseJobs(), beforeParse + 1);
  assert.deepEqual(await counts(), published);
  console.log("PASS authorized native evidence preserved exact bytes, owner, source identity and a single parse job on replay");
}
