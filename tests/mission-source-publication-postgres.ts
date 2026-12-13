import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import { buildApp } from "../src/app/build-app.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import { JobNames, type JobDispatcher, type JobName } from "../src/lib/jobs/types.js";
import { authorizeProjectLineage, readLineage } from "../src/lib/retrieval/lineage.js";
import { sourceRefreshSignature } from "../src/modules/documents/source-refresh-signature.js";
import { buildContext } from "../src/setup-context.js";
import type { AppContext } from "../src/types/index.js";
import { verifyDesktopClaimRecovery } from "./mission-desktop-claim-postgres.js";

// The decision suite owns this socket-only database. Only delivery is held in
// memory. Producers, signed routes, worker claims, publication and retries run
// against the restricted runtime role. The builder observes and controls locks.
export async function verifySourcePublication(
  db: PrismaClient, runtime: AppContext, orgId: string, actor: { id: string; headers: Record<string, string> },
  runDesktopOnce: () => Promise<boolean>
) {
  const { id: projectId } = await db.project.create({ data: {
    orgId, createdBy: actor.id, name: "Source barrier", slug: "source-barrier", status: "active",
    members: { create: [{ userId: actor.id, projectRole: "manager", isActive: true }] }
  } });
  type Delivery = WorkerJobDescriptor & { name: JobName };
  const held = new Map<string, Delivery>();
  const jobs: JobDispatcher = {
    async enqueue(name, payload, key) {
      const delivery = { name, data: structuredClone(payload), id: normalizeBullMqJobId(key), opts: { attempts: 2 } };
      if (held.has(key)) assert.deepEqual(held.get(key), delivery);
      else held.set(key, delivery);
    },
    async enqueueBrainStage(request) {
      await jobs.enqueue(request.name, request.payload, request.idempotencyKey);
      return "scheduled";
    },
    async enqueueSourceRefresh(request) {
      await jobs.enqueue(request.name, request.payload, request.idempotencyKey);
      return "scheduled";
    }
  };
  const context = buildContext({ ...runtime, jobs });
  const app = await buildApp(context);
  const handlers = createJobHandlers(context);
  const deliver = (job: Delivery) => runSharedJob(context, job, handlers[job.name]);
  const issued = (key: string) => {
    const job = held.get(key);
    assert.ok(job, "Expected producer to issue " + key);
    return job;
  };
  const ledger = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  const path = "/v1/projects/" + projectId;
  const upload = async (title: string) => {
    const response = await app.inject({
      method: "POST", url: path + "/documents/upload", headers: actor.headers,
      payload: { kind: "reference", title, visibility: "internal",
        pastedText: "# " + title + " workflow\n\nThe " + title + " workflow requires a manager to retain approval records." }
    });
    assert.equal(response.statusCode, 200, response.json().error?.code);
    return response.json().data.documentVersionId as string;
  };
  const prepare = async (id: string) => {
    const { parseRevision } = await db.documentVersion.findUniqueOrThrow({ where: { id } });
    for (const key of [jobKeys.parseDocument, jobKeys.chunkDocument]) {
      await deliver(issued(key(id, parseRevision)));
    }
    return issued(jobKeys.embedDocumentChunks(id, parseRevision));
  };
  const finish = async (embedding: Delivery) => {
    assert.equal(embedding.name, JobNames.embedDocumentChunks);
    await deliver(embedding);
    const key = jobKeys.generateSourcePackage(projectId, await sourceRefreshSignature(context.prisma, projectId));
    assert.equal(issued(key).name, JobNames.generateSourcePackage);
    const row = await ledger(key);
    assert.equal(row.status, "pending");
    assert.equal(row.attemptCount, 0);
    return key;
  };
  const index = async (id: string) => finish(await prepare(id));
  try {
    const alpha = await upload("Alpha");
    const first = await index(alpha);
    const beta = await upload("Beta");
    // Parse and chunk now share-lock the owning project at commit. Finish
    // those real deliveries before the observer fences the embedding stage.
    const betaEmbedding = await prepare(beta);
    const running: Promise<void>[] = [];
    let failure: unknown;
    const track = <T>(task: Promise<T>) => {
      running.push(task.then(() => {}, error => { failure ??= error; }));
      return task;
    };
    const projectLock = "%FROM projects%FOR NO KEY UPDATE%";
    const awaitBlocked = async (blocker: number, count: number, pattern = projectLock, role = "decision_runtime") => {
      const deadline = Date.now() + 5000;
      for (;;) {
        if (failure) throw failure;
        const [{ waiting, direct, waiter }] = await db.$queryRaw<Array<{ waiting: number; direct: boolean; waiter: number }>>`
          SELECT count(*)::int AS waiting, bool_or(${blocker}=ANY(pg_blocking_pids(pid))) AS direct, min(pid) AS waiter
          FROM pg_stat_activity WHERE usename = ${role}::name AND wait_event_type = 'Lock'
            AND query ILIKE ${pattern} AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (waiting === count && direct) return waiter;
        if (Date.now() > deadline) assert.fail("Expected " + count + " " + role + " sessions waiting for " + pattern);
        await delay(10);
      }
    };
    let second: string;
    try {
      // Embedding and source publication both acquire the same project lock.
      // Queue Beta, a second observer, then Alpha's publisher, in that order.
      // The first observer must release its lock before awaiting either job.
      const { observer } = await db.$transaction(async tx => {
        const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`
          SELECT pg_backend_pid() AS blocker FROM projects WHERE id = ${projectId}::uuid FOR NO KEY UPDATE`;
        const indexing = track(finish(betaEmbedding));
        const embeddingPid = await awaitBlocked(blocker, 1);
        const observer = track(db.$transaction(async nextTx => {
          const [{ fence }] = await nextTx.$queryRaw<Array<{ fence: number }>>`
            SELECT pg_backend_pid() AS fence FROM projects WHERE id = ${projectId}::uuid FOR NO KEY UPDATE`;
          const next = await indexing;
          assert.notEqual(first, next);
          assert.ok(["ready", "partial"].includes((await db.documentVersion.findUniqueOrThrow({ where: { id: beta } })).status));
          await awaitBlocked(fence, 1);
          track(deliver(issued(next)));
          await awaitBlocked(fence, 2);
          for (const key of [first, next]) assert.equal((await ledger(key)).status, "running");
          assert.equal(await db.artifactVersion.count({ where: { projectId, artifactType: "source_package" } }), 0);
          return next;
        }, { timeout: 20_000 }));
        await awaitBlocked(embeddingPid, 1, projectLock, "builder");
        track(deliver(issued(first)));
        await awaitBlocked(blocker, 2);
        assert.equal((await ledger(first)).status, "running");
        assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: beta } })).status, "processing");
        assert.equal(jobKeys.generateSourcePackage(projectId, await sourceRefreshSignature(context.prisma, projectId)), first);
        return { observer };
      }, { timeout: 20_000 });
      second = await observer;
    } finally {
      await Promise.all(running);
    }
    if (failure) throw failure;
    for (const key of [first, second]) {
      await deliver(issued(key));
      const row = await ledger(key);
      assert.equal(row.status, "completed");
      assert.equal(row.attemptCount, 1);
      assert.ok(row.finishedAt && !row.lastError);
    }
    assert.equal(await db.jobRun.count({ where: {
      jobType: JobNames.generateSourcePackage, payloadJson: { path: ["projectId"], equals: projectId }
    } }), 2);
    assert.equal(await db.auditEvent.count({ where: { projectId, eventType: "source_package_generated" } }), 1);
    const verifyPins = async (artifactType: "source_package" | "product_brain" | "live_doc") => {
      const versions = await db.artifactVersion.findMany({ where: { projectId, artifactType } });
      assert.equal(versions.length, 1, artifactType);
      assert.equal(versions[0].status, "accepted");
      const refs = readLineage(versions[0].payloadJson);
      assert.ok(refs);
      assert.deepEqual(refs.filter(pin => pin.kind === "document_version").map(pin => pin.id).sort(), [alpha, beta].sort());
      assert.deepEqual(await authorizeProjectLineage(context.prisma, projectId, [refs]), [true]);
    };
    await verifyPins("source_package");
    for (const name of [JobNames.generateClarifiedBrief, JobNames.generateBrainGraph,
      JobNames.generateProductBrain, JobNames.generateLiveDoc]) {
      const tasks = [...held.values()].filter(job => job.name === name);
      assert.equal(tasks.length, 1, name);
      await deliver(tasks[0]);
    }
    await verifyPins("product_brain");
    await verifyPins("live_doc");
    for (const suffix of ["/brain/current", "/live-doc/current"]) {
      const read = await app.inject({ method: "GET", headers: actor.headers, url: path + suffix });
      assert.equal(read.statusCode, 200, read.json().error?.code);
    }
    console.log("PASS two signed uploads waited at the project fence, published both sources through Live Doc and closed each original shared producer key once");

    // Block the first INSERT while both signed rebuilds see a missing key.
    // A read followed by a conditional create would lose one caller here.
    const requests: Promise<number>[] = [];
    const rebuild = async () => (await app.inject({
      method: "POST", headers: actor.headers, url: path + "/brain/rebuild", payload: {}
    })).statusCode;
    await db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE job_runs IN SHARE MODE`;
      const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`SELECT pg_backend_pid() AS blocker`;
      requests.push(rebuild(), rebuild());
      await awaitBlocked(blocker, 2, "%INSERT INTO%job_runs%");
    }, { timeout: 10_000 });
    assert.deepEqual(await Promise.all(requests), [200, 200]);
    const deferred = [...held.entries()].filter(([key, job]) =>
      job.name === JobNames.generateSourcePackage && key !== first && key !== second);
    assert.equal(deferred.length, 1);
    const [[key, request]] = deferred;
    await deliver(request);
    assert.equal((await ledger(key)).status, "completed");
    assert.equal((await ledger(key)).attemptCount, 1);
    await verifyPins("source_package");
    console.log("PASS two simultaneous signed rebuilds with a missing key shared one producer receipt and one publication");

    async function cycle(mode: "shared" | "desktop") {
      const local = mode === "desktop";
      const client = local ? await buildApp(runtime) : app;
      const { id } = await db.project.create({ data: {
        orgId, createdBy: actor.id, name: mode, slug: "return-" + mode, status: "active",
        members: { create: [{ userId: actor.id, projectRole: "manager", isActive: true }] }
      } });
      const base = "/v1/projects/" + id;
      const headers = actor.headers;
      const consumed = new Set(held.keys());
      const drain = async () => {
        for (let n = 0; n < 80; n++) {
          if (local) {
            if (!await runDesktopOnce()) return;
          } else {
            const next = [...held].find(([key]) => !consumed.has(key));
            if (!next) return;
            const [key, job] = next;
            consumed.add(key);
            if (job.name !== JobNames.refreshDashboardSnapshot) await deliver(job);
          }
        }
        assert.fail("Source cycle did not drain");
      };
      const add = async (title: string, wait = true) => {
        const response = await client.inject({ method: "POST", headers, url: base + "/documents/upload",
          payload: { kind: "reference", title, visibility: "internal",
            pastedText: "# " + title + " workflow\n\nThe " + title + " workflow must preserve a manager's records." } });
        assert.equal(response.statusCode, 200, response.json().error?.code);
        if (wait) await drain();
        return response.json().data as { documentId: string; documentVersionId: string };
      };
      const rebuild = async () => {
        const response = await client.inject({ method: "POST", headers, url: base + "/brain/rebuild", payload: {} });
        assert.equal(response.statusCode, 200, response.json().error?.code);
        return response.json().data.signature as string;
      };
      const receipts = () => db.jobRun.findMany({ where: {
        jobType: { in: [JobNames.generateSourcePackage, JobNames.generateClarifiedBrief, JobNames.generateBrainGraph,
          JobNames.generateProductBrain, JobNames.generateLiveDoc] }, payloadJson: { path: ["projectId"], equals: id }
      }, orderBy: { id: "asc" } });
      try {
        const alpha = await add("Amber");
        const first = await rebuild();
        await drain();
        const beta = await add("Azure");
        const before = await receipts();
        const archive = await client.inject({ method: "DELETE", headers, url: base + "/documents/" + beta.documentId });
        assert.equal(archive.statusCode, 200, archive.json().error?.code);
        const keys = await Promise.all([rebuild(), rebuild()]);
        await drain();
        const state = await client.inject({ method: "GET", headers, url: base + "/brain/current" });
        assert.equal(state.statusCode, 200);
        const rows = await receipts();
        const pending = rows.filter(row => row.status !== "completed" || row.attemptCount !== 1);
        const current = state.json().data.currentBrain;
        if (!current || pending.length) {
          console.log("Cycle check", mode, "signed Brain", Boolean(current), "unsettled", pending.map(row =>
            [row.jobType, row.status, row.attemptCount]));
          return false;
        }
        assert.equal(keys[0], keys[1]);
        assert.notEqual(keys[0], first);
        assert.deepEqual(rows.filter(row => before.some(old => old.id === row.id)), before);
        assert.equal(rows.length - before.length, 5);
        const live = await client.inject({ method: "GET", headers, url: base + "/live-doc/current" });
        assert.equal(live.statusCode, 200, live.json().error?.code);
        assert.doesNotMatch(state.body + live.body, /Azure/);
        assert.match(state.body, /Amber/);
        for (const artifactType of ["source_package", "clarified_brief", "brain_graph", "product_brain", "live_doc"] as const) {
          const versions = await db.artifactVersion.findMany({ where: { projectId: id, artifactType }, orderBy: { versionNumber: "asc" } });
          assert.deepEqual(versions.map(v => v.status), ["superseded", "superseded", "accepted"], artifactType);
          const refs = readLineage(versions[2].payloadJson);
          assert.ok(refs);
          assert.deepEqual(refs.filter(pin => pin.kind === "document_version").map(pin => pin.id), [alpha.documentVersionId]);
          assert.deepEqual(await authorizeProjectLineage(context.prisma, id, [refs]), [true]);
          if (artifactType === "product_brain") assert.equal(current.artifactId, versions[2].id);
        }
        assert.equal(await db.auditEvent.count({ where: { projectId: id, eventType: "source_package_generated" } }), 3);
        await rebuild();
        await drain();
        assert.deepEqual(await receipts(), rows);
        if (local) {
          // Simulate a retained failure before the next reconciliation sweep.
          // The domain receipt is still pending. A duplicate insert cannot
          // move the failed desktop delivery into its runnable queue.
          const slate = await add("Slate", false);
          const waiting = () => db.desktopJob.findFirst({ where: {
            name: JobNames.generateClarifiedBrief, status: "queued", payload: { path: ["projectId"], equals: id }
          } });
          for (let n = 0; n < 25 && !await waiting(); n++) await runDesktopOnce();
          const child = await waiting();
          assert.ok(child);
          await db.desktopJob.update({ where: { id: child.id }, data: { status: "failed", attempts: 1, fence: 1n, failureCode: "handler_failed" } });
          assert.equal((await ledger(child.idempotencyKey)).status, "pending");
          const retry = await client.inject({ method: "POST", headers, url: base + "/brain/rebuild", payload: {} });
          assert.equal(retry.statusCode, 409);
          assert.equal(retry.json().error.code, "source_refresh_unavailable");
          assert.equal((await db.desktopJob.findUniqueOrThrow({ where: { id: child.id } })).status, "failed");
          console.log("PASS signed desktop rebuild reported a retained failed child before reconciliation without resetting it");

          const request = () => client.inject({ method: "POST", headers, url: base + "/brain/rebuild", payload: {} });
          const retained = () => db.desktopJob.findUniqueOrThrow({ where: { id: child.id } });
          await runDesktopOnce();
          const failed = await ledger(child.idempotencyKey);
          assert.equal(failed.status, "failed");
          assert.equal(failed.attemptCount, 1);
          const blocked = async () => {
            const before = await retained();
            assert.equal((await request()).statusCode, 409);
            assert.deepEqual(await retained(), before);
            assert.deepEqual(await ledger(child.idempotencyKey), failed);
          };
          await db.desktopJobCancellation.create({ data: { jobId: child.id } });
          await blocked();
          await db.desktopJobCancellation.delete({ where: { jobId: child.id } });
          for (const change of [
            { maxAttempts: 1 }, { status: "cancelled" }, { payload: { projectId } }, { attempts: 2 }
          ]) {
            await db.desktopJob.update({ where: { id: child.id }, data: change });
            await blocked();
            await db.desktopJob.update({ where: { id: child.id }, data: {
              maxAttempts: child.maxAttempts, status: "failed", payload: { projectId: id }, attempts: 1
            } });
          }
          // Change the source or revoke the grant while the request waits.
          // Neither stale decision may write the old child.
          for (const revoke of [false, true]) {
            let paused: Promise<number> | undefined;
            await db.$transaction(async tx => {
              const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`
                SELECT pg_backend_pid() AS blocker FROM desktop_jobs WHERE id = ${child.id}::uuid FOR UPDATE`;
              paused = request().then(result => result.statusCode);
              await awaitBlocked(blocker, 1, "%FROM desktop_jobs%FOR UPDATE%");
              if (revoke) await tx.projectMember.updateMany({
                where: { projectId: id, userId: actor.id }, data: { isActive: false }
              });
              else await tx.document.update({ where: { id: slate.documentId }, data: { archivedAt: new Date() } });
            }, { timeout: 10_000 });
            assert.equal(await paused, revoke ? 403 : 409);
            assert.equal((await retained()).status, "failed");
            assert.deepEqual(await ledger(child.idempotencyKey), failed);
            if (revoke) await db.projectMember.updateMany({
              where: { projectId: id, userId: actor.id }, data: { isActive: true }
            });
            else await db.document.update({ where: { id: slate.documentId }, data: { archivedAt: null } });
          }
          // Force the second write to fail after the durable queue transition.
          await db.$executeRaw`CREATE FUNCTION stop_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$`;
          await db.$executeRaw`CREATE TRIGGER fail_receipt BEFORE UPDATE ON job_runs FOR EACH ROW
            WHEN (OLD.status='failed' AND NEW.status='pending') EXECUTE FUNCTION stop_refresh()`;
          try {
            const previous = await retained();
            assert.equal((await request()).statusCode, 500);
            assert.deepEqual(await retained(), previous);
            assert.deepEqual(await ledger(child.idempotencyKey), failed);
          } finally { await db.$executeRaw`DROP TRIGGER fail_receipt ON job_runs`; }
          console.log("PASS source and authority changes during the retry wait and a failed receipt write preserved both rows");
          const replies = await Promise.all([request(), request()]);
          assert.deepEqual(replies.map(row => row.statusCode), [200, 200]);
          const retried = await retained();
          assert.equal(retried.status, "queued");
          assert.equal(retried.attempts, 1);
          assert.equal(retried.fence, 1n);
          assert.equal(retried.failureCode, null);
          assert.ok(retried.availableAt > retried.updatedAt);
          const pending = await ledger(child.idempotencyKey);
          assert.equal(pending.id, failed.id);
          assert.equal(pending.status, "pending");
          assert.equal(pending.attemptCount, 1);
          assert.equal(pending.lastError, null);
          assert.equal(pending.finishedAt, null);
          await db.desktopJob.update({ where: { id: child.id }, data: { availableAt: new Date(0) } });
          await drain();
          assert.equal((await retained()).status, "completed");
          assert.equal((await ledger(child.idempotencyKey)).attemptCount, 2);
          assert.equal((await ledger(child.idempotencyKey)).status, "completed");
          assert.equal((await client.inject({ method: "GET", headers, url: base + "/live-doc/current" })).statusCode, 200);
          const active = await db.artifactVersion.findFirstOrThrow({ where: { projectId: id, artifactType: "live_doc", status: "accepted" } });
          assert.ok(readLineage(active.payloadJson)?.some(pin => pin.kind === "document_version" && pin.id === slate.documentVersionId));
          console.log("PASS signed desktop retries recovered only the reconciled current child once and preserved cancellation, identity and attempt limits");

          // Fail an actual source worker. Its upload-issued digest differs
          // from the manual rebuild digest, including after an earlier archive.
          const failUploadSource = async (title: string) => {
            await db.$executeRaw`CREATE TRIGGER fail_refresh BEFORE INSERT ON audit_events FOR EACH ROW
              WHEN (NEW.event_type='source_package_generated') EXECUTE FUNCTION stop_refresh()`;
            try {
              const document = await add(title);
              const signature = await sourceRefreshSignature(runtime.prisma, id);
              const idempotencyKey = jobKeys.generateSourcePackage(id, signature);
              const job = await db.desktopJob.findUniqueOrThrow({ where: {
                name_idempotencyKey: { name: JobNames.generateSourcePackage, idempotencyKey }
              } });
              assert.equal(job.status, "failed");
              assert.equal((await ledger(idempotencyKey)).status, "failed");
              return { job, document, signature };
            } finally { await db.$executeRaw`DROP TRIGGER fail_refresh ON audit_events`; }
          };
          const firstFailure = await failUploadSource("Quartz");
          assert.equal(await rebuild(), firstFailure.signature);
          const key = firstFailure.job.idempotencyKey;
          assert.equal((await ledger(key)).status, "pending");
          await db.desktopJob.update({ where: { id: firstFailure.job.id }, data: { availableAt: new Date(0) } });
          await drain();
          assert.equal((await ledger(key)).status, "completed");
          assert.equal((await ledger(key)).attemptCount, 2);
          const older = await failUploadSource("Onyx");
          await db.$executeRaw`DROP FUNCTION stop_refresh()`;
          assert.equal((await client.inject({ method: "DELETE", headers,
            url: base + "/documents/" + older.document.documentId })).statusCode, 200);
          await rebuild();
          await drain();
          assert.deepEqual(await db.desktopJob.findUniqueOrThrow({ where: { id: older.job.id } }), older.job);
          assert.equal((await ledger(older.job.idempotencyKey)).status, "failed");
          console.log("PASS an upload failure retried its original active key and an archived input never restarted its obsolete failure");

        }
        return true;
      } finally {
        if (local) await client.close();
      }
    }
    assert.deepEqual([await cycle("shared"), await cycle("desktop")], [true, true]);
    console.log("PASS shared and desktop A, A+B, archive B, rebuild A preserved receipts and returned only A through signed Live Doc");
    await verifyDesktopClaimRecovery(db, runtime, orgId, actor, runDesktopOnce);

    // Replace a blocked worker and hold the new owner before its service
    // begins. A stale acknowledgement check alone would still publish here.
    const extra = await index(await upload("Kestrel"));
    const target = issued(extra);
    const sourceCount = () => db.artifactVersion.count({ where: { projectId, artifactType: "source_package" } });
    const before = await sourceCount();
    let start!: () => void;
    const gate = new Promise<void>(resume => { start = resume; });
    let stale: Promise<unknown> | undefined, replacement: Promise<void> | undefined;
    try {
      await db.$transaction(async tx => {
        const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`
          SELECT pg_backend_pid() AS blocker FROM projects WHERE id = ${projectId}::uuid FOR NO KEY UPDATE`;
        stale = deliver(target).catch(error => error);
        await awaitBlocked(blocker, 1);
        replacement = runSharedJob(context, target, async (payload, issued) => {
          await gate;
          await handlers[target.name](payload, issued);
        });
        const deadline = Date.now() + 4000;
        while ((await ledger(extra)).attemptCount < 2) {
          if (Date.now() > deadline) assert.fail("Replacement did not claim the waiting job");
          await delay(10);
        }
      }, { timeout: 10_000 });
      assert.equal((await stale as { code?: string }).code, "source_refresh_mismatch");
      assert.equal(await sourceCount(), before);
      assert.equal((await ledger(extra)).status, "running");
    } finally {
      start();
      await replacement;
    }
    assert.equal(await sourceCount(), before + 1);
    assert.equal((await ledger(extra)).status, "completed");
    console.log("PASS replaced shared attempt published nothing and could not acknowledge the replacement");

    const activeBriefKey = async () => jobKeys.generateClarifiedBrief(projectId, (await db.artifactVersion.findFirstOrThrow({
      where: { projectId, artifactType: "source_package", status: "accepted" }
    })).id);
    const older = await activeBriefKey();
    await deliver(issued(await index(await upload("Violet"))));
    const newer = await activeBriefKey();
    assert.notEqual(newer, older);
    await deliver(issued(older));
    assert.equal((await ledger(older)).status, "completed");
    assert.equal((await ledger(newer)).status, "pending");
    assert.equal((await ledger(newer)).attemptCount, 0);
    await assert.rejects(runSharedJob(context, { ...issued(newer), attemptsMade: 1 }, async () => {
      throw new Error("synthetic failure");
    }));
    assert.equal((await ledger(newer)).status, "failed");
    assert.equal(await rebuild(), 200);
    assert.equal((await ledger(newer)).status, "pending");
    await deliver(issued(newer));
    assert.equal((await ledger(newer)).status, "completed");
    assert.equal((await ledger(newer)).attemptCount, 2);
    assert.equal((await ledger(older)).attemptCount, 1);
    console.log("PASS delayed brief settled only its own key and a signed rebuild retried the active failed child");

    // Pause a genuine brief just after publication commit and before the
    // child handoff. Its replacement finishes and the graph fails terminally.
    await deliver(issued(await index(await upload("Cedar"))));
    const parent = await activeBriefKey();
    let signal!: () => void, release!: () => void;
    const committed = new Promise<void>(resolve => { signal = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let pause = true;
    const gated = new Proxy(context.prisma, { get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const result = await Reflect.apply(value, target, args);
        if (pause) { pause = false; signal(); await resume; }
        return result;
      };
    } });
    const delayed = buildContext({ ...context, prisma: gated });
    const staleParent = runSharedJob(delayed, issued(parent), createJobHandlers(delayed)[JobNames.generateClarifiedBrief])
      .catch(error => error);
    try {
      await Promise.race([committed, staleParent.then(() => assert.fail("Brief never reached the handoff barrier"))]);
      await deliver(issued(parent));
      const accepted = await db.artifactVersion.findFirstOrThrow({
        where: { projectId, artifactType: "clarified_brief", status: "accepted" }
      });
      const graph = jobKeys.generateBrainGraph(projectId, accepted.id);
      await assert.rejects(runSharedJob(context, { ...issued(graph), attemptsMade: 1 },
        async () => { throw new Error("synthetic graph failure"); }));
      const failed = await ledger(graph);
      assert.equal(failed.status, "failed");
      release();
      assert.equal((await staleParent).code, "source_refresh_mismatch");
      assert.deepEqual(await ledger(graph), failed);
      assert.equal((await ledger(parent)).status, "completed");
      assert.equal((await ledger(parent)).attemptCount, 2);
      console.log("PASS a delayed post-commit parent could not restage its replacement's exhausted child");
    } finally { release(); }
  } finally {
    await app.close();
  }
}
