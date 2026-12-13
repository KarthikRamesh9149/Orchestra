import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { stableBodyHash } from "../src/lib/communications/idempotency.js";
import { withCommittedWorkerRead } from "../src/lib/jobs/committed-read.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { hybridRetrieve } from "../src/lib/retrieval/hybrid.js";
import { canReadCommunicationChunk, canReadCommunicationMessage } from "../src/lib/retrieval/source-access.js";
import { AuditService } from "../src/modules/audit/service.js";
import { MessageIndexingService } from "../src/modules/communications/message-indexing.service.js";
import { MessageIngestionService } from "../src/modules/communications/message-ingestion.service.js";

// Only the disposable cluster started by scripts/desktop/mission-decisions.ts --messages.
// A second connection edits or withdraws sources while a real fenced worker is running.
export async function verifyMessageIndex(db: PrismaClient, options: { databaseUrl: string }) {
  const runtime = new PrismaClient({ datasourceUrl: options.databaseUrl });
  const org = await db.organization.create({data: {name: "Message revisions", slug: "message-test"}});
  const user = await db.user.create({data: {
    orgId: org.id, email: "owner@example.invalid", normalizedEmail: "owner@example.invalid",
    globalRole: "owner", workspaceRoleDefault: "manager", displayName: "Fixture"
  }});
  const member = {organizationId: org.id, userId: user.id};
  await db.organizationMembership.upsert({where: {organizationId_userId: member},
    create: {...member, globalRole: "owner", workspaceRoleDefault: "manager"}, update: {}});
  const {id: projectId} = await db.project.create({data: {
    orgId: org.id, name: "Message revisions", slug: "messages", status: "active", createdBy: user.id
  }});
  await db.projectMember.create({data: {projectId, userId: user.id, projectRole: "manager"}});
  const allowed = {desktop: true, channelIds: ["C1"]};
  const {id: connectorId} = await db.communicationConnector.create({data: {
    projectId, provider: "slack", accountLabel: "Local synthetic", createdBy: user.id,
    status: "connected", configJson: allowed
  }});
  const connector = { id: connectorId };
  const connect = () => db.communicationConnector.update({where: connector,
    data: { status: "connected", configJson: allowed, providerCursorJson: {} }});
  const queue = new PostgresJobDispatcher(runtime);
  const jobs: Array<{payload: unknown; key: string}> = [];
  const ingest = new MessageIngestionService(runtime, {enqueue: async (name, payload, key) => {
    assert.equal(name, JobNames.indexCommunicationMessage);
    jobs.push({payload, key});
  }}, true);
  async function write(n: number, bodyText: string) {
    const providerMessageId = "C1:" + n;
    const result = await ingest.ingestNormalizedBatch({
      projectId, connectorId, provider: "slack",
      threads: [{ providerThreadId: providerMessageId, subject: "Test channel", participants: [] }],
      messages: [{ providerMessageId, senderLabel: "User", sentAt: "2026-01-01T00:00:00.000Z", bodyText, messageType: "user" }]
    });
    const message = await db.communicationMessage.findUniqueOrThrow({
      where: {connectorId_providerMessageId: {connectorId, providerMessageId}}
    });
    const job = jobs.shift();
    assert.ok(job);
    assert.equal(job.key, jobKeys.indexCommunicationMessage(message.id, stableBodyHash(bodyText)));
    return {message, job, result};
  }
  const chunks = (messageId: string) => db.communicationMessageChunk.findMany({where: {messageId},
    include: { message: true, thread: true, connector: true }});
  const vector = Array.from({length: 1536}, (_, index) => Number(index === 0));
  const errors: unknown[] = [];
  let calls = 0;
  let beforeDispatch: (() => Promise<unknown>) | undefined;
  let duringCall: (() => Promise<unknown>) | undefined;
  let activeFacade: PrismaClient | undefined;
  const provider = {embedText: async (_text: string) => {
    const gate = beforeDispatch;
    beforeDispatch = undefined;
    if (gate) await gate();
    await verifyAiDispatch();
    calls++;
    const callback = duringCall;
    duringCall = undefined;
    if (callback) await callback();
    return vector;
  }};
  const flags = {BETA_COMMUNICATION_AUTO_CLASSIFY_ENABLED: false, BETA_COMMUNICATION_CHANGE_DETECTION_ENABLED: false};
  const worker = new PostgresWorker(runtime, tx => {
    activeFacade = tx;
    const indexing = new MessageIndexingService(tx, provider, new AuditService(tx), new PostgresJobDispatcher(tx), flags);
    const handlers = createJobHandlers({services: { communicationsService: { indexing } }} as never);
    return {[JobNames.indexCommunicationMessage]: async payload => {
      const [mode] = await withCommittedWorkerRead(tx, fresh => fresh.$queryRaw<Array<{readonly: string}>>`
        SELECT current_setting('transaction_read_only') AS readonly`);
      assert.equal(mode?.readonly, "on");
      await handlers[JobNames.indexCommunicationMessage](payload);
    }};
  }, error => errors.push(error));
  const run = async (job: {payload: unknown; key: string}, expectedCalls: number) => {
    const before = calls;
    await queue.enqueue(JobNames.indexCommunicationMessage, job.payload, job.key);
    assert.equal(await worker.runOnce(), true);
    if (errors.length) throw errors[0];
    assert.equal(calls - before, expectedCalls);
    assert.equal((await db.desktopJob.findFirstOrThrow({where:{idempotencyKey: job.key}})).status, "completed");
  };
  const search = (query: string) => runtime.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return hybridRetrieve(tx as PrismaClient, {embedText: async () => assert.fail("Retrieval invoked an embedding")}, org.id, {
      actorUserId: user.id, projectId, query, queryEmbedding: vector, intent: "original_source", topK: 8,
      minScore: 0, isClientContext: false, acceptedTruthBoost: 1.2, docWeight: 1, commWeight: 1,
      domains: {includeDocuments: false, includeBrainNodes: false, includeProductBrain: false, includeChanges: false,
        includeDecisions: false, includeDashboard: false, includeCommunications: true}
    });
  }, { isolationLevel: "RepeatableRead" });
  try {
    await (await import("./mission-worker-sweep-postgres.js")).verifyIndependentSweep(db, runtime, org.id, projectId, user.id);
    const initial = await write(1, "Cinnabar calibration");
    await run(initial.job, 1);
    const [first] = await chunks(initial.message.id);
    assert.ok(first && canReadCommunicationChunk(first));
    assert.ok((await search("Cinnabar")).some(row => row.sourceBodyHash === initial.message.bodyHash));
    assert.ok(activeFacade);
    await assert.rejects(withCommittedWorkerRead(activeFacade, async () => true), /no longer active/);
    console.log("PASS the real worker used a bounded read-only committed-state reader and published an exact revision");

    const edited = await write(1, "Marigold replacement");
    assert.equal(edited.result.updatedRevisionCount, 1);
    assert.equal((await chunks(initial.message.id)).length, 0);
    const stale = await db.communicationMessageChunk.create({data: {
      messageId: first.messageId, threadId: first.threadId, projectId, connectorId, provider: "slack",
      content: first.content, lexicalContent: first.lexicalContent, chunkIndex: 0, tokenCount: first.tokenCount,
      metadataJson: {sourceBodyHash: initial.message.bodyHash}
    }});
    await db.$executeRaw`UPDATE communication_message_chunks SET embedding = ${"[" + vector.join(",") + "]"}::extensions.vector WHERE id=${stale.id}::uuid`;
    assert.equal((await chunks(initial.message.id)).some(canReadCommunicationChunk), false);
    assert.equal((await search("Cinnabar")).length, 0);
    const fallback = await search("Marigold");
    assert.ok(fallback.some(row => row.content === edited.message.bodyText && row.sourceBodyHash === edited.message.bodyHash));
    assert.equal((await chunks(initial.message.id))[0]?.id, stale.id);
    await db.communicationMessageChunk.update({where:{id:stale.id},data:{metadataJson:{}}});
    assert.equal((await search("Cinnabar")).length, 0);
    await run(edited.job, 1);
    assert.ok((await chunks(initial.message.id)).every(canReadCommunicationChunk));
    console.log("PASS edit retired the index, stale and unpinned text failed lexical and vector retrieval, current text stayed readable");

    const pending = await write(2, "Queued old revision");
    const updated = await write(2, "Newer revision");
    const mixed = await search("Newer");
    assert.ok(mixed.some(row => row.messageId === updated.message.id && row.content === updated.message.bodyText));
    await run(pending.job, 0);
    assert.equal((await chunks(pending.message.id)).length, 0);
    await run(updated.job, 1);
    assert.equal((await chunks(updated.message.id))[0]?.content, "Newer revision");
    console.log("PASS an older queued key could not process its replacement");
    await db.communicationThread.update({where: {id:updated.message.threadId},data:{subject:"Updated label"}});
    assert.equal((await chunks(updated.message.id)).length, 0);
    console.log("PASS mixed indexes retained current lexical evidence and thread changes invalidated stale context");
    for (const [n, before] of [[61, true], [62, false]] as const) {
      const current = await write(n, "Synthetic workspace transition ".repeat(550));
      const archive = async () => {
        await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
        const stale = await activeFacade!.project.findUniqueOrThrow({ where: { id: projectId } });
        assert.equal(stale.status, "active");
      };
      if (before) beforeDispatch = archive;
      else duringCall = archive;
      await run(current.job, before ? 0 : 1);
      assert.equal((await chunks(current.message.id)).length, 0);
      assert.equal((await db.project.findUniqueOrThrow({ where: { id: projectId } })).status, "archived");
      await db.project.update({ where: { id: projectId }, data: { status: "active" } });
    }
    console.log("PASS archiving the workspace before dispatch or after one chunk stopped message indexing with no publication");
    const withdrawn = await write(3, "Withdrawn before claim");
    await db.communicationConnector.update({where: connector, data:{status:"revoked",providerCursorJson:{}}});
    await run(withdrawn.job, 0);
    assert.equal((await chunks(withdrawn.message.id)).length, 0);
    console.log("PASS revoked queued work reached no provider and wrote no chunks");

    await connect();
    const multiple = await write(4, "Tangerine ".repeat(1200));
    duringCall = async () => {
      await db.communicationConnector.update({where: connector, data:{configJson:{desktop:true,channelIds:[]}}});
      const old = await activeFacade!.communicationMessage.findUniqueOrThrow({
        where:{id:multiple.message.id},include:{thread:true,connector:true}});
      assert.ok(canReadCommunicationMessage(old), "The test must exercise a stale outer snapshot");
    };
    await run(multiple.job, 1);
    assert.equal((await chunks(multiple.message.id)).length, 0);
    assert.equal((await search("Marigold")).length, 0);
    console.log("PASS channel removal during the first embedding stopped all later calls despite a stale Serializable snapshot");

    await connect();
    const changed = await write(5, "Single chunk before revision");
    duringCall = () => db.communicationMessage.update({where: {id:changed.message.id},
      data:{bodyText:"Single chunk after revision",bodyHash:stableBodyHash("Single chunk after revision")}});
    await run(changed.job, 1);
    assert.equal((await chunks(changed.message.id)).length, 0);
    console.log("PASS edit during the last embedding prevented stale publication");

    const retained = await write(6, "Current retained Skylark");
    await db.communicationConnector.update({where: connector, data: {
      status:"revoked", providerCursorJson:{desktopRetained:true},configJson:allowed
    }});
    await run(retained.job, 1);
    assert.ok((await search("Skylark")).some(row => row.messageId === retained.message.id));
    await db.communicationMessage.update({where: {id:retained.message.id}, data:{rawMetadataJson:{desktopWithdrawn:true}}});
    assert.equal((await chunks(retained.message.id)).length, 0);
    assert.ok(!(await search("Skylark")).some(row => row.messageId === retained.message.id));
    console.log("PASS explicit retention remained usable until a separate provider withdrawal");
  } finally {
    await worker.close();
    await runtime.$disconnect();
  }
}
