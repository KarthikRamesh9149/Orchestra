import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer as readBytes } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import { buildApp } from "../src/app/build-app.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import { JobNames, type JobDispatcher, type JobName } from "../src/lib/jobs/types.js";
import { buildContext } from "../src/setup-context.js";
import type { AppContext } from "../src/types/index.js";

type Actor = { id: string; headers: Record<string, string> };

// The decision runner owns the socket-only cluster. The builder observes locks
// and changes grants. All requests and handlers use the restricted runtime role.
export async function verifyWorkerOwnership(db: PrismaClient, runtime: AppContext, orgId: string,
  manager: (name: string) => Promise<Actor>) {
  const project = async (actor: Actor) => (await db.project.create({ data: {
    orgId, createdBy: actor.id, name: "Worker ownership", slug: randomUUID(), status: "active",
    members: { create: { userId: actor.id, projectRole: "manager", isActive: true } }
  } })).id;
  type Delivery = WorkerJobDescriptor & { name: JobName };
  const held = new Map<string, Delivery>();
  let interrupt: JobName | null = null;
  const retainedFailures = new Set<string>();
  const retried: string[] = [];
  const jobs: JobDispatcher = {
    async enqueue(name, payload, key) {
      if (name === interrupt) {
        interrupt = null;
        throw new Error("Synthetic transport interruption");
      }
      const job = { id: normalizeBullMqJobId(key), name, data: structuredClone(payload), opts: { attempts: 1 } };
      if (held.has(key)) assert.deepEqual(held.get(key), job);
      else held.set(key, job);
    },
    async enqueueDocumentStage(stage, beforeMutation) {
      const key = stage.idempotencyKey;
      if (retainedFailures.has(key)) {
        assert.ok(beforeMutation);
        await beforeMutation();
        // The independent connection can read the previously committed
        // receipt but cannot change it while the broker retry is in flight.
        const prior = await receipt(key);
        assert.equal(prior.status, "pending");
        assert.equal(prior.attemptCount, 0);
        assert.deepEqual(await db.$queryRaw`SELECT id FROM job_runs WHERE id = ${prior.id}::uuid
          FOR NO KEY UPDATE SKIP LOCKED`, []);
        const old = held.get(key);
        assert.equal(old?.name, stage.name);
        assert.deepEqual(old?.data, stage.payload);
        assert.equal(old?.id, normalizeBullMqJobId(key));
        retainedFailures.delete(key);
        retried.push(key);
      }
      await jobs.enqueue(stage.name, stage.payload, key);
      return "scheduled";
    },
    async enqueueSourceRefresh(job) {
      await jobs.enqueue(job.name, job.payload, job.idempotencyKey);
      return "scheduled";
    },
    async enqueueBrainStage(job) {
      await jobs.enqueue(job.name, job.payload, job.idempotencyKey);
      return "scheduled";
    }
  };
  let calls = 0;
  let embed = async () => Array<number>(1536).fill(0.25);
  const context = buildContext({ ...runtime, jobs, embeddingProvider: { async embedText() { calls++; return embed(); } } });
  const app = await buildApp(context);
  const desktop = await buildApp(runtime);
  const handlers = createJobHandlers(context);
  const run = async (key: string) => {
    const job = held.get(key);
    assert.ok(!retainedFailures.has(key), "A retained failure did not move to waiting");
    assert.ok(job, "Missing delivery " + key);
    await runSharedJob(context, job, handlers[job.name]);
  };
  const receipt = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  const actor = await manager("worker-owner");
  // The recovery and ownership fixtures have separate signed users and
  // Fastify instances. Each retains the standard upload limit of 20.
  const recoveryApp = await buildApp(context);
  const recoveryActor = await manager("worker-recovery");
  const sendUpload = (client: typeof app, owner: Actor, name: string, id: string) =>
    client.inject({ method: "POST", headers: owner.headers, url: "/v1/projects/" + id + "/documents/upload",
      payload: { kind: "reference", title: name, visibility: "internal",
        pastedText: "# First task\n\nKeep " + name + " records for review.\n\n# Second task\n\nRequire a manager for approval." } });
  const uploads = (client: typeof app, owner: Actor) => async (name: string, existing?: string) => {
    const id = existing ?? await project(owner);
    const result = await sendUpload(client, owner, name, id);
    assert.equal(result.statusCode, 200);
    const version = result.json().data.documentVersionId as string;
    const { parseRevision } = await db.documentVersion.findUniqueOrThrow({ where: { id: version } });
    return { id, version, parse: jobKeys.parseDocument(version, parseRevision),
      chunk: jobKeys.chunkDocument(version, parseRevision), embed: jobKeys.embedDocumentChunks(version, parseRevision) };
  };
  const upload = uploads(app, actor);
  const recoveryUpload = uploads(recoveryApp, recoveryActor);
  const vectors = (version: string) => db.$queryRaw<Array<{ id: string; sample: number | null }>>`
    SELECT id, split_part(ltrim(embedding::text, '['), ',', 1)::real AS sample
    FROM document_chunks WHERE document_version_id = ${version}::uuid ORDER BY chunk_index`;
  const sections = (version: string) => db.documentSection.findMany({
    where: { documentVersionId: version }, orderBy: { orderIndex: "asc" }, select: { id: true }
  });
  const rebuild = (id: string, who = actor, local = false) => (local ? desktop : app).inject({
    method: "POST", url: "/v1/projects/" + id + "/brain/rebuild", headers: who.headers, payload: {}
  });
  const stage = async (id: string, name: JobName) => {
    const receipt = await db.jobRun.findFirstOrThrow({ where: { jobType: name, payloadJson: { path: ["projectId"], equals: id } } });
    assert.ok(receipt.idempotencyKey);
    return receipt.idempotencyKey;
  };

  const unreadable = () => {
    const storage = Object.create(context.storage) as typeof context.storage;
    storage.getObjectStream = async () => { throw new Error("Synthetic read failure"); };
    return buildContext({ ...context, storage });
  };
  const failures: string[] = [];
  const check = async (label: string, test: () => Promise<void>) => {
    try { await test(); console.log("PASS " + label); }
    catch (error) {
      failures.push(label);
      console.error("FAIL", label, error instanceof Error ? error.name : "unknown",
        error instanceof Error ? error.stack?.split("\n").filter(line => line.includes("mission-worker-ownership")).slice(0, 2) : "");
    }
  };
  try {
    for (const stage of ["parse", "chunk", "embed"] as const) {
      await check("reauthorized upload recovered retained unclaimed " + stage + " without a duplicate", async () => {
        const title = "Retained " + stage;
        const work = await recoveryUpload(title);
        if (stage !== "parse") await run(work.parse);
        if (stage === "embed") await run(work.chunk);
        const key = work[stage];
        const original = await receipt(key);
        const version = await db.documentVersion.findUniqueOrThrow({ where: { id: work.version } });
        await db.document.update({ where: { id: version.documentId }, data: { archivedAt: new Date() } });
        for (let i = 0; i < 3; i++) await assert.rejects(run(key), { code: "source_access_changed" });
        assert.deepEqual(await receipt(key), original);
        retainedFailures.add(key);
        await db.document.update({ where: { id: version.documentId }, data: { archivedAt: null } });
        const again = await recoveryUpload(title, work.id);
        assert.equal(again.version, work.version);
        assert.equal(retried.filter(k => k === key).length, 1);
        assert.deepEqual(await receipt(key), original);
        if (stage === "parse") await run(work.parse);
        if (stage !== "embed") await run(work.chunk);
        await run(work.embed);
        assert.equal((await receipt(key)).attemptCount, 1);
        assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: work.version } })).status, "ready");
      });
    }

    await check("a delayed upload and a delayed worker could not revive an executed terminal failure", async () => {
      const title = "Delayed upload";
      const work = await recoveryUpload(title);
      const job = held.get(work.parse)!;
      let release!: () => void, sawSender!: () => void, sawWorker!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const senderReady = new Promise<void>(resolve => { sawSender = resolve; });
      const workerReady = new Promise<void>(resolve => { sawWorker = resolve; });
      const gated = new Proxy(context.prisma, { get(target, property) {
        const delegate = Reflect.get(target, property, target);
        if (property !== "jobRun") return typeof delegate === "function" ? delegate.bind(target) : delegate;
        return new Proxy(target.jobRun, { get(rows, method) {
          if (method !== "findUnique") return Reflect.get(rows, method);
          return async (query: Parameters<typeof rows.findUnique>[0]) => {
            const observed = await rows.findUnique(query);
            if (query.where.idempotencyKey === work.parse) { sawSender(); await gate; }
            return observed;
          };
        } });
      } });
      const delayed = await buildApp(buildContext({ ...context, prisma: gated }));
      const stale = runSharedJob(context, job, async (...args) => {
        sawWorker();
        await gate;
        await handlers[job.name](...args);
      }).then(() => "unexpected_success", error => error.code);
      const upload = sendUpload(delayed, recoveryActor, title, work.id).then(result => result.statusCode);
      try {
        await Promise.all([
          Promise.race([senderReady, upload.then(() => assert.fail("No delivery observation"))]),
          Promise.race([workerReady, stale.then(() => assert.fail("No worker observation"))])
        ]);
        const broken = unreadable();
        await assert.rejects(runSharedJob(broken, job, createJobHandlers(broken)[job.name]),
          { code: "document_bytes_unavailable" });
        const terminal = await receipt(work.parse);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.attemptCount, 1);
        retainedFailures.add(work.parse);
        release();
        assert.equal(await upload, 409);
        assert.equal(await stale, "source_access_changed");
        assert.deepEqual(await receipt(work.parse), terminal);
        assert.equal(retried.includes(work.parse), false);
        assert.equal(retainedFailures.has(work.parse), true);
        assert.equal(held.has(work.chunk), false);
      } finally {
        release();
        await Promise.allSettled([upload, stale]);
        await delayed.close();
        retainedFailures.delete(work.parse);
      }
      // A separate operator delivery observes the failed receipt itself.
      await run(work.parse);
      assert.equal((await receipt(work.parse)).attemptCount, 2);
      assert.ok((await sections(work.version)).length);
    });

    await check("a final pre-claim denial closed the prior attempt without resetting its budget", async () => {
      const title = "Interrupted backoff";
      const work = await recoveryUpload(title);
      const job = held.get(work.parse)!;
      const version = () => db.documentVersion.findUniqueOrThrow({ where: { id: work.version } });
      const first = await version();
      const broken = unreadable();
      const attempt = (attemptsMade: number, current = context) => runSharedJob(current,
        { ...job, attemptsMade, opts: { attempts: 3 } }, createJobHandlers(current)[job.name]);
      await assert.rejects(attempt(0, broken), { code: "document_bytes_unavailable" });
      const pending = await receipt(work.parse);
      assert.equal(pending.status, "pending");
      assert.equal(pending.attemptCount, 1);
      await db.document.update({ where: { id: first.documentId }, data: { archivedAt: new Date() } });
      try {
        await assert.rejects(attempt(1), { code: "source_access_changed" });
        assert.deepEqual(await receipt(work.parse), pending);
        await assert.rejects(attempt(2), { code: "source_access_changed" });
        assert.deepEqual(await version(), first);
      } finally {
        await db.document.update({ where: { id: first.documentId }, data: { archivedAt: null } });
      }
      const terminal = await receipt(work.parse);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.lastError, "source_access_changed");
      assert.ok(terminal.finishedAt);
      assert.equal(terminal.attemptCount, 1);
      retainedFailures.add(work.parse);
      try {
        const replay = await sendUpload(recoveryApp, recoveryActor, title, work.id);
        assert.equal(replay.statusCode, 200);
        assert.equal(replay.json().data.status, "failed");
        assert.equal((await version()).status, "failed");
        assert.deepEqual(await receipt(work.parse), terminal);
        assert.equal(retried.includes(work.parse), false);
      } finally { retainedFailures.delete(work.parse); }
      await run(work.parse);
      assert.equal((await receipt(work.parse)).attemptCount, 2);
      await run(work.chunk);
      await run(work.embed);
      assert.equal((await version()).status, "ready");
    });

    for (const fault of ["replaced", "truncated"] as const) {
      await check("rejected " + fault + " document bytes before publication, original still recoverable", async () => {
        const work = await recoveryUpload("File " + fault);
        const job = held.get(work.parse)!;
        const storage = Object.create(context.storage);
        storage.getObjectStream = async (key: string) => {
          const { stream } = await context.storage.getObjectStream(key);
          const bytes = await readBytes(stream);
          assert.ok(bytes.length);
          bytes[0] = bytes[0] ^ 1;
          return { size: bytes.length, stream: Readable.from([fault === "truncated" ? bytes.subarray(1) : bytes]) };
        };
        const altered = buildContext({ ...context, storage });
        await assert.rejects(runSharedJob(altered, job, createJobHandlers(altered)[job.name]),
          { code: "document_bytes_changed" });
        assert.equal((await receipt(work.parse)).status, "failed");
        assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: work.version } })).status, "failed");
        assert.deepEqual(await sections(work.version), []);
        assert.equal(held.has(work.chunk), false);
        await run(work.parse);
        assert.ok((await sections(work.version)).length);
        assert.equal((await receipt(work.parse)).attemptCount, 2);
      });
    }

    for (const recovery of ["redelivery", "reprocess"] as const) {
      await check("chunk transaction rollback exposed terminal failure and recovered via " + recovery, async () => {
        const work = await recoveryUpload("Failed chunk " + recovery);
        await run(work.parse);
        const version = () => db.documentVersion.findUniqueOrThrow({ where: { id: work.version } });
        const original = await version();
        const parsed = await sections(work.version);
        assert.equal(original.status, "processing");
        const job = held.get(work.chunk)!;
        assert.match(work.version, /^[0-9a-f-]{36}$/);
        await db.$executeRawUnsafe("ALTER TABLE document_chunks ADD CONSTRAINT simulate_transaction_failure " +
          "CHECK (document_version_id <> '" + work.version + "'::uuid) NOT VALID");
        try {
          const observed = [];
          for (let attempt = 1; attempt <= 3; attempt++) {
            await assert.rejects(runSharedJob(context, { ...job, attemptsMade: attempt - 1, opts: { attempts: 3 } },
              handlers[job.name]), error => /simulate_transaction_failure/.test(String(error)));
            const ledger = await receipt(work.chunk);
            observed.push([ledger.attemptCount, ledger.status, (await version()).status]);
            assert.deepEqual(await sections(work.version), parsed);
            assert.deepEqual(await vectors(work.version), []);
            assert.equal(held.has(work.embed), false);
            assert.equal(await db.jobRun.count({ where: { idempotencyKey: work.embed } }), 0);
          }
          assert.deepEqual(observed, [[1, "pending", "processing"], [2, "pending", "processing"], [3, "failed", "failed"]]);
        } finally {
          await db.$executeRawUnsafe("ALTER TABLE document_chunks DROP CONSTRAINT simulate_transaction_failure");
        }
        if (recovery === "redelivery") {
          await run(work.chunk);
          assert.equal((await receipt(work.chunk)).attemptCount, 4);
          assert.deepEqual(await sections(work.version), parsed);
          assert.equal((await version()).status, "processing");
          await run(work.embed);
        } else {
          const result = await recoveryApp.inject({ method: "POST", headers: recoveryActor.headers, payload: {},
            url: "/v1/projects/" + work.id + "/documents/" + original.documentId + "/reprocess" });
          assert.equal(result.statusCode, 200);
          const revision = (await version()).parseRevision;
          assert.equal(revision, original.parseRevision + 1);
          await assert.rejects(run(work.chunk), { code: "source_access_changed" });
          for (const key of [jobKeys.parseDocument, jobKeys.chunkDocument, jobKeys.embedDocumentChunks])
            await run(key(work.version, revision));
          assert.equal((await receipt(work.chunk)).status, "failed");
        }
        assert.equal((await version()).status, "ready");
        assert.ok((await vectors(work.version)).length);
      });
    }

    await check("replaced embedding could neither overwrite the winner nor dispatch its next chunk", async () => {
      const work = await upload("Ownership");
      await run(work.parse);
      await run(work.chunk);
      const inputs = await vectors(work.version);
      assert.ok(inputs.length >= 2);
      const before = calls;
      let reached!: () => void, resume!: () => void;
      const paused = new Promise<void>(resolve => { reached = resolve; });
      const gate = new Promise<void>(resolve => { resume = resolve; });
      embed = async () => {
        reached();
        await gate;
        return Array<number>(1536).fill(0.75);
      };
      const stale = run(work.embed).catch(error => error);
      try {
        await Promise.race([paused, stale.then(() => assert.fail("No embedding dispatch"))]);
        embed = async () => Array<number>(1536).fill(0.25);
        await run(work.embed);
        assert.ok((await vectors(work.version)).every(row => row.sample === 0.25));
      } finally { resume(); }
      assert.equal((await stale).code, "source_access_changed");
      assert.ok((await vectors(work.version)).every(row => row.sample === 0.25));
      assert.equal(calls - before, inputs.length + 1);
      const winning = await receipt(work.embed);
      assert.equal(winning.attemptCount, 2);
      assert.equal(winning.status, "completed");
    });

    await check("a changed chunk rejected the in-flight vector and all later dispatches", async () => {
      const work = await upload("Changed chunk");
      await run(work.parse); await run(work.chunk);
      const [first] = await vectors(work.version);
      const before = calls;
      embed = async () => {
        await db.documentChunk.update({ where: { id: first.id }, data: { contextualContent: "Updated input" } });
        return Array<number>(1536).fill(0.75);
      };
      try {
        await assert.rejects(run(work.embed), { code: "source_access_changed" });
        assert.ok((await vectors(work.version)).every(row => row.sample === null));
        assert.equal(calls - before, 1);
      } finally {
        embed = async () => Array<number>(1536).fill(0.25);
      }
    });

    for (const replay of ["parse", "chunk"] as const) {
      await check("a replaced " + replay + " owner could not mutate the winner's ready evidence", async () => {
        const work = await upload("Replace " + replay);
        if (replay === "chunk") await run(work.parse);
        const delivery = held.get(work[replay])!;
        let reached!: () => void, resume!: () => void;
        const paused = new Promise<void>(resolve => { reached = resolve; });
        const gate = new Promise<void>(resolve => { resume = resolve; });
        let pause = true;
        const gated = new Proxy(context.prisma, { get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: unknown[]) => {
            if (pause) { pause = false; reached(); await gate; }
            return Reflect.apply(value, target, args);
          };
        } });
        const delayed = buildContext({ ...context, prisma: gated });
        const stale = runSharedJob(delayed, delivery, createJobHandlers(delayed)[delivery.name]).catch(error => error);
        const snapshot = async () => ({
          sections: await sections(work.version), vectors: await vectors(work.version),
          status: (await db.documentVersion.findUniqueOrThrow({ where: { id: work.version } })).status,
          receipts: await Promise.all([work.parse, work.chunk, work.embed].map(receipt)), calls
        });
        let before;
        try {
          await Promise.race([paused, stale.then(() => assert.fail("Publication did not wait"))]);
          assert.equal((await receipt(work[replay])).status, "running");
          if (replay === "parse") await run(work.parse);
          await run(work.chunk); await run(work.embed);
          before = await snapshot();
          assert.equal(before.status, "ready");
          assert.equal((await receipt(work[replay])).attemptCount, 2);
        } finally { resume(); }
        assert.equal((await stale).code, "source_access_changed");
        assert.deepEqual(await snapshot(), before);
      });
      await check("redelivery of " + replay + " left an already queued child untouched", async () => {
        const work = await upload("Queued " + replay);
        if (replay === "chunk") await run(work.parse);
        const next = replay === "parse" ? work.chunk : work.embed;
        await run(work[replay]);
        const original = await receipt(next);
        assert.equal(original.status, "pending");
        held.delete(next);
        await run(work[replay]);
        assert.equal(held.has(next), false);
        assert.deepEqual(await receipt(next), original);
        assert.equal((await receipt(work[replay])).attemptCount, 1);
      });
      await check("completed " + replay + " replay preserved sections, chunk IDs, vectors, status and receipts", async () => {
        const work = await upload("Completed " + replay);
        await run(work.parse); await run(work.chunk); await run(work.embed);
        const snapshot = async () => ({
          sections: await sections(work.version), vectors: await vectors(work.version),
          status: (await db.documentVersion.findUniqueOrThrow({ where: { id: work.version } })).status,
          receipts: await Promise.all([work.parse, work.chunk, work.embed].map(receipt)), calls
        });
        const before = await snapshot();
        assert.equal(before.status, "ready");
        await run(work[replay]);
        await run(work.embed);
        assert.deepEqual(await snapshot(), before);
      });
      await check("lost " + replay + " handoff retried the existing child without regenerating parent data", async () => {
        const work = await upload("Interrupted " + replay);
        if (replay === "chunk") await run(work.parse);
        interrupt = replay === "parse" ? JobNames.chunkDocument : JobNames.embedDocumentChunks;
        await assert.rejects(run(work[replay]));
        const child = replay === "parse" ? work.chunk : work.embed;
        const ids = async () => [await sections(work.version), await vectors(work.version)];
        const before = await ids();
        assert.equal((await receipt(work[replay])).status, "completed");
        const original = await receipt(child);
        await run(work[replay]);
        assert.deepEqual(await ids(), before);
        assert.equal((await receipt(child)).id, original.id);
        assert.equal((await receipt(work[replay])).attemptCount, 1);
        await run(child);
        if (replay === "parse") await run(work.embed);
        assert.ok((await vectors(work.version)).every(row => row.sample === 0.25));
      });
    }

    await check("the publisher could still acquire its receipt while a signed rebuild waited on its project", async () => {
      const work = await upload("Lock order");
      await run(work.parse); await run(work.chunk); await run(work.embed);
      const key = await stage(work.id, JobNames.generateSourcePackage);
      const job = held.get(key)!;
      await runSharedJob(context, job, async () => {
        let pending!: Promise<number>;
        await db.$transaction(async tx => {
          const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`
            SELECT pg_backend_pid() AS blocker FROM projects WHERE id = ${work.id}::uuid FOR NO KEY UPDATE`;
          pending = rebuild(work.id).then(response => response.statusCode);
          const deadline = Date.now() + 4000;
          for (;;) {
            const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`
              SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='decision_runtime'
                AND query ILIKE '%projects%FOR NO KEY UPDATE%' AND wait_event_type='Lock'
                AND ${blocker}=ANY(pg_blocking_pids(pid))) AS waiting`;
            if (waiting) break;
            if (Date.now() > deadline) assert.fail("Expected a rebuild at the publication fence");
            await delay(10);
          }
          const rows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM job_runs WHERE idempotency_key = ${key} AND status = 'running' FOR NO KEY UPDATE NOWAIT`;
          assert.equal(rows.length, 1);
        }, { timeout: 10_000 });
        assert.equal(await pending, 200);
        assert.equal((await receipt(key)).status, "running");
      });
      assert.equal((await receipt(key)).attemptCount, 1);
    });

    for (const local of [false, true]) {
      for (const fault of ["grant", "role", "project", "session", "plan", ...(local ? [] : ["rearm"])]) {
        await check((local ? "desktop" : "shared") + " rebuild rolled back a blocked " + fault + " change", async () => {
          const who = await manager("worker-" + (local ? "local-" : "shared-") + fault);
          const id = await project(who);
          const version = randomUUID();
          const document = await db.document.create({ data: {
            projectId: id, kind: "reference", title: "Open item", visibility: "internal", uploadedBy: who.id, currentVersionId: version
          } });
          await db.documentVersion.create({ data: { id: version, documentId: document.id, projectId: id,
            fileKey: randomUUID(), checksumSha256: randomUUID(), fileSize: 8, mimeType: "text/plain", status: "ready", uploadedBy: who.id } });
          let failed;
          if (fault === "rearm") {
            interrupt = JobNames.generateSourcePackage;
            assert.ok((await rebuild(id, who)).statusCode >= 500);
            failed = await receipt(await stage(id, JobNames.generateSourcePackage));
            assert.equal(failed.status, "failed");
            assert.equal(failed.lastError, "dispatch_failed");
          }
          let pending!: Promise<number>;
          await db.$transaction(async tx => {
            await tx.$executeRaw`LOCK TABLE job_runs IN SHARE MODE`;
            const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`SELECT pg_backend_pid() AS blocker`;
            pending = rebuild(id, who, local).then(response => response.statusCode);
            const deadline = Date.now() + 4000;
            for (;;) {
              const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`
                SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='decision_runtime'
                  AND query ILIKE '%INSERT INTO%job_runs%' AND wait_event_type='Lock'
                  AND ${blocker}=ANY(pg_blocking_pids(pid))) AS waiting`;
              if (waiting) break;
              if (Date.now() > deadline) assert.fail("Expected a staged producer");
              await delay(10);
            }
            if (fault === "grant" || fault === "rearm") await tx.projectMember.updateMany({ where: { projectId: id }, data: { isActive: false } });
            if (fault === "role") await tx.projectMember.updateMany({ where: { projectId: id }, data: { projectRole: "dev" } });
            if (fault === "project") await tx.project.update({ where: { id }, data: { status: "archived" } });
            if (fault === "session") await tx.refreshToken.updateMany({ where: { userId: who.id }, data: { revokedAt: new Date() } });
            if (fault === "plan") await tx.document.update({ where: { id: document.id }, data: { archivedAt: new Date() } });
          }, { timeout: 10_000 });
          assert.ok([401, 403, 409].includes(await pending));
          if (failed) assert.deepEqual(await receipt(failed.idempotencyKey!), failed);
          assert.equal(await db.jobRun.count({ where: { payloadJson: { path: ["projectId"], equals: id } } }), failed ? 1 : 0);
          assert.equal(await db.desktopJob.count({ where: { payload: { path: ["projectId"], equals: id } } }), 0);
          assert.ok(![...held.values()].some(job => (job.data as { projectId: string }).projectId === id));
        });
      }
    }

    for (const [from, to] of [
      [JobNames.generateClarifiedBrief, JobNames.generateBrainGraph],
      [JobNames.generateBrainGraph, JobNames.generateProductBrain],
      [JobNames.generateProductBrain, JobNames.generateLiveDoc]
    ] as const) {
      await check("signed rebuild recovered interrupted " + from + " handoff without resetting an executed child", async () => {
        const work = await upload(from);
        await run(work.parse); await run(work.chunk); await run(work.embed);
        for (const name of [JobNames.generateSourcePackage, JobNames.generateClarifiedBrief, JobNames.generateBrainGraph]) {
          if (name === from) break;
          await run(await stage(work.id, name));
        }
        const parent = await stage(work.id, from);
        interrupt = to;
        await assert.rejects(run(parent));
        const child = await stage(work.id, to);
        const prior = await receipt(child);
        assert.equal(prior.lastError, "dispatch_failed");
        assert.equal(prior.attemptCount, 0);
        assert.equal((await rebuild(work.id)).statusCode, 200);
        await run(parent);
        assert.equal((await receipt(child)).id, prior.id);
        assert.equal((await receipt(child)).status, "pending");
        await run(child);
        assert.equal((await receipt(child)).status, "completed");
        assert.equal((await receipt(child)).attemptCount, 1);
        assert.equal((await receipt(parent)).status, "completed");
      });
    }
    assert.deepEqual(failures, []);
    await (await import("./mission-brain-generation-postgres.js")).verifyBrainGeneration(
      db, runtime, orgId, await manager("brain-generation"));
  } finally {
    await recoveryApp.close();
    await desktop.close();
    await app.close();
  }
}
