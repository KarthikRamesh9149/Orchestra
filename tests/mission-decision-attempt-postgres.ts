import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { buildApp } from "../src/app/build-app.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { interruptedDecisionRecoveryPass } from "../src/lib/jobs/decision-recovery.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import { JobNames, type JobDispatcher, type JobName } from "../src/lib/jobs/types.js";
import { proposalReviewDigest } from "../src/modules/changes/decision-snapshot.js";
import { buildContext } from "../src/setup-context.js";
import type { AppContext } from "../src/types/index.js";
import { verifyDecisionDispatch } from "./mission-decision-dispatch-postgres.js";

// Pause immediately after the selected project lock in the original SQL
// transaction. The three project locks serialize graph, Brain and handoff.
function pauseAfterProject(prisma: PrismaClient, stage: number, token: number) {
  let count = 0;
  return new Proxy(prisma, { get(target, field) {
    const value = Reflect.get(target, field, target);
    if (field !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
    return (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) =>
      target.$transaction(async tx => fn(new Proxy(tx, { get(client, key) {
        const query = Reflect.get(client, key, client);
        if (key !== "$queryRaw") return typeof query === "function" ? query.bind(client) : query;
        return async (...args: Parameters<typeof client.$queryRaw>) => {
          const result = await client.$queryRaw(...args);
          const sql = Array.isArray(args[0]) ? args[0].join("?") : "";
          if (/FROM projects WHERE id =[\s\S]*FOR NO KEY UPDATE/u.test(sql) && ++count === stage) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${token}::bigint)`;
          }
          return result;
        };
      } })), options);
  } });
}

export async function verifyDecisionAttempts(db: PrismaClient, runtime: AppContext, orgId: string,
  actor: { id: string; headers: Record<string, string> }) {
  type Delivery = WorkerJobDescriptor & { name: JobName };
  const deliveries = new Map<string, Delivery>();
  const jobs: JobDispatcher = {
    async enqueue(name, payload, key) {
      const row = { id: normalizeBullMqJobId(key), name, data: structuredClone(payload), opts: { attempts: 3 } };
      if (deliveries.has(key)) assert.deepEqual(deliveries.get(key), row);
      else deliveries.set(key, row);
    },
    async enqueueDocumentStage(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    },
    async enqueueBrainStage(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    },
    async enqueueSourceRefresh(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    },
    async enqueueProjection(row) {
      // Inspect from an independent connection while the sender is active.
      // No broker delivery may expose an uncommitted handoff.
      const receipt = await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: row.idempotencyKey } });
      assert.deepEqual(receipt.payloadJson, row.payload);
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    }
  };
  const context = buildContext({ ...runtime, jobs, embeddingProvider: { async embedText() { return Array(1536).fill(0.25); } } });
  const app = await buildApp(context);
  const run = async (key: string, current = context) => {
    const delivery = deliveries.get(key);
    assert.ok(delivery, "Missing shared decision delivery");
    await runSharedJob(current, delivery, createJobHandlers(current)[delivery.name]);
  };
  const receipt = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  try {
    const { id: projectId } = await context.services.projectService.createProject({
      name: "Decision attempt ownership", orgId, actorUserId: actor.id
    });
    const path = "/v1/projects/" + projectId;
    const upload = await app.inject({ method: "POST", url: path + "/documents/upload", headers: actor.headers,
      payload: { kind: "prd", title: "Ownership review", visibility: "internal",
        pastedText: "# Approval review\n\nThe review workflow requires three reviewers and retains the decision." } });
    assert.equal(upload.statusCode, 200);
    const { documentVersionId } = upload.json().data;
    const { parseRevision } = await db.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId } });
    for (const key of [jobKeys.parseDocument, jobKeys.chunkDocument, jobKeys.embedDocumentChunks]) {
      await run(key(documentVersionId, parseRevision));
    }
    for (const stage of [JobNames.generateSourcePackage, JobNames.generateClarifiedBrief, JobNames.generateBrainGraph,
      JobNames.generateProductBrain, JobNames.generateLiveDoc]) {
      const key = [...deliveries].find(([, row]) => row.name === stage)?.[0];
      assert.ok(key, "Missing stage " + stage);
      await run(key);
    }
    const section = await db.documentSection.findFirstOrThrow({ where: { projectId, documentVersionId } });
    const node = await db.brainNode.findFirstOrThrow({ where: { projectId, artifactVersion: { status: "accepted" } } });
    const { id: proposalId } = await context.services.changeProposalService.create(projectId, actor.id, {
      title: "Review attribution", summary: "Preserve the record", proposalType: "decision_change",
      newUnderstanding: { text: "The review workflow requires three reviewers and retains the decision." },
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id], communicationMessageIds: [],
      externalEvidenceRefs: ["synthetic-source:" + documentVersionId]
    });
    const proposal = () => db.specChangeProposal.findUniqueOrThrow({
      where: { id: proposalId }, include: { links: true, decisionRecord: true }
    });
    const response = await app.inject({ method: "POST", headers: actor.headers,
      url: path + "/change-proposals/" + proposalId + "/accept", payload: { reviewedDigest: proposalReviewDigest(await proposal()) } });
    assert.equal(response.statusCode, 200);
    const approval = await proposal();
    assert.equal(approval.acceptedBy, actor.id);
    assert.ok(approval.decisionRecord?.acceptedAt);
    assert.equal(approval.acceptedBrainVersionId, null);
    const apply = jobKeys.applyAcceptedChange(proposalId);
    const liveKey = () => [...deliveries.keys()].find(key => key.endsWith(":" + proposalId + ":accepted_change_applied"));
    const state = async () => ({
      artifacts: await db.artifactVersion.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
      nodes: await db.brainNode.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
      proposal: await proposal(),
      revisions: await db.liveDocSectionRevision.count({ where: { projectId } }),
      audits: await db.auditEvent.count({ where: { projectId } }),
      child: liveKey()
    });
    // A replacement claims the exact message through the real queue path,
    // then fails transiently. The delayed worker cannot adopt that attempt,
    // publish effects, dispatch a child or overwrite the replacement outcome.
    const race = async (key: string, stage: number) => {
      const token = randomInt(1, 2_000_000_000);
      const paused = stage ? buildContext({ ...context, prisma: pauseAfterProject(context.prisma, stage, token) }) : context;
      const current = await receipt(key);
      const tasks: Promise<unknown>[] = [];
      let snapshot: Awaited<ReturnType<typeof state>> | undefined;
      try {
        await db.$transaction(async tx => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          if (stage) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${token}::bigint)`;
          else await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"live-doc:publish:" + projectId}, 0))`;
          let ended = false;
          tasks.push(run(key, paused).then(() => "unexpected_success", error => error.code).finally(() => { ended = true; }));
          const deadline = Date.now() + 5_000;
          for (;;) {
            const [waiting] = await db.$queryRaw<Array<{ pid: number }>>`
              SELECT pid FROM pg_stat_activity WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
                AND query ILIKE '%pg_advisory_xact_lock%' AND ${pid} = ANY(pg_blocking_pids(pid))`;
            if (waiting) break;
            assert.ok(!ended && Date.now() < deadline, "No decision publication barrier at stage " + stage);
            await delay(10);
          }
          snapshot = await state();
          const interruption = new Error("Simulated replacement interruption");
          await assert.rejects(runSharedJob(context, deliveries.get(key)!, async () => { throw interruption; }),
            error => error === interruption);
          const replacement = await receipt(key);
          assert.equal(replacement.attemptCount, current.attemptCount + 2);
          assert.equal(replacement.status, "pending");
          assert.equal(replacement.lastError, "handler_failed");
        }, { timeout: 13_000 });
      } finally { await Promise.all(tasks); }
      assert.equal(await tasks[0], "proposal_projection_mismatch");
      assert.deepEqual(await state(), snapshot);
      const latest = await receipt(key);
      assert.equal(latest.attemptCount, current.attemptCount + 2);
      assert.equal(latest.status, "pending");
      assert.equal(latest.lastError, "handler_failed");
      console.log("PASS superseded shared decision attempt withheld effects after waiting for",
        ["Live Doc publication", "graph", "Product Brain", "link and handoff"][stage]);
    };
    // A paused worker can still own a running SQL receipt after losing
    // Redis. The administrative connection advances only this fixture's
    // claim age. The restricted runtime scans, locks and rechecks access.
    const recover = async (key: string, running: boolean) => {
      const row = await receipt(key);
      assert.equal(row.status, running ? "running" : "pending");
      const attempts = row.attemptCount + 1;
      let retained = false, sent = 0, errors = 0;
      const broker: Parameters<typeof interruptedDecisionRecoveryPass>[1] = {
        async hasProjection(job) { return job.idempotencyKey !== key || retained; },
        async enqueueProjection(job, retry, beforeAdd, spent) {
          assert.equal(job.idempotencyKey, key);
          assert.equal(spent, row.attemptCount);
          assert.equal(retry, false);
          assert.ok(beforeAdd);
          await beforeAdd();
          assert.deepEqual(await db.$queryRaw`SELECT id FROM job_runs WHERE id = ${row.id}::uuid
            FOR NO KEY UPDATE SKIP LOCKED`, []);
          sent++;
          return "scheduled";
        }
      };
      const sweep = (max = attempts) => interruptedDecisionRecoveryPass(context.prisma, broker,
        { ...context.env, JOB_DEFAULT_ATTEMPTS: max }, () => { errors++; });
      await sweep()();
      assert.equal(sent, 0, "Fresh receipts must be left alone");
      const startedAt = new Date(Date.now() - 3_600_000);
      const stale = await db.jobRun.update({ where: { id: row.id }, data: { startedAt } });
      await sweep(row.attemptCount)();
      assert.equal(sent, 0, "No automatic recovery after exhaustion");
      retained = true;
      await sweep()();
      assert.equal(sent, 0, "A retained broker delivery takes precedence");
      retained = false;
      const { documentId } = await db.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId } });
      await db.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } });
      try {
        await sweep()();
        assert.equal(sent, 0, "A withdrawn source cannot authorize a reissue");
        assert.equal(errors, 1);
        assert.deepEqual(await receipt(key), stale);
      } finally {
        await db.document.update({ where: { id: documentId }, data: { archivedAt: null } });
      }
      await Promise.all([sweep()(), sweep()()]);
      await sweep()();
      assert.equal(errors, 1);
      assert.equal(sent, 1);
      assert.deepEqual(await receipt(key), { ...stale, lastError: "decision_redelivered" });
      console.log("PASS exact", row.status, "decision reissued once after broker loss, fresh, exhausted, retained and withdrawn cases withheld");
    };
    const count = (artifactType: "product_brain" | "live_doc") => db.artifactVersion.count({ where: { projectId, artifactType } });
    await verifyDecisionDispatch(db, context, projectId, proposalId, deliveries.get(apply)!);
    for (const stage of [1, 2, 3]) {
      await race(apply, stage);
      if (stage === 1) await recover(apply, false);
      assert.equal(await count("product_brain"), stage === 3 ? 2 : 1);
      assert.equal((await proposal()).acceptedBrainVersionId, null);
      assert.equal(liveKey(), undefined);
    }
    await run(apply);
    assert.equal((await receipt(apply)).status, "completed");
    assert.equal(await count("product_brain"), 2);
    assert.ok((await proposal()).acceptedBrainVersionId);
    const live = liveKey();
    assert.ok(live);
    await verifyDecisionDispatch(db, context, projectId, proposalId, deliveries.get(live)!, {
      versionId: (await proposal()).acceptedBrainVersionId!, acceptedBy: actor.id
    });
    await race(live, 0);
    assert.equal(await count("live_doc"), 1);
    const old = runSharedJob(context, deliveries.get(live)!, async (...args) => {
      await recover(live, true);
      await run(live);
      await createJobHandlers(context)[JobNames.generateLiveDoc](...args);
    });
    await assert.rejects(old, { code: "proposal_projection_mismatch" });
    assert.equal((await receipt(live)).status, "completed");
    assert.equal(await count("live_doc"), 2);
    assert.deepEqual((await proposal()).decisionRecord, approval.decisionRecord);
    const completed = await state();
    await run(apply);
    await run(live);
    assert.deepEqual(await state(), completed);
    console.log("PASS signed approval retained one decision, one linked Brain and one Live Doc across retries and replays");
  } finally { await app.close(); }
}
