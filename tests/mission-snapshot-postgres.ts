import { isDeepStrictEqual } from "node:util";
import type { AppContext } from "../src/types/index.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob } from "../src/lib/jobs/queue.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { DashboardService } from "../src/modules/dashboard/service.js";
import { parseDashboardEvidence } from "../src/lib/retrieval/dashboard-evidence.js";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { enqueueProjectDashboardRefreshByProjectId } from "../src/lib/dashboard/refresh.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import type { JobDispatcher } from "../src/lib/jobs/types.js";

export async function verifySnapshotGenerations(
  db: PrismaClient, runtime: PrismaClient, orgId: string, createdBy: string, runOnce: () => Promise<boolean>
) {
  const { id } = await db.project.create({ data: {
    orgId, createdBy, name: "Snapshot generation", slug: "snapshot-generation", status: "active"
  } });
  const queue = new PostgresJobDispatcher(runtime);
  const publish = (dispatcher: JobDispatcher = queue) =>
    enqueueProjectDashboardRefreshByProjectId(runtime, dispatcher, id, "snapshot_generation");
  const where = { jobType: "refresh_dashboard_snapshot", idempotencyKey: { contains: ":snapshot_generation:" } };
  const receipts = () => db.jobRun.findMany({ where, orderBy: { id: "asc" } });
  const deliveries = () => db.desktopJob.findMany({ where: { idempotencyKey: where.idempotencyKey } });
  const drain = async () => {
    for (let i = 0; i < 100; i++) {
      if ((await deliveries()).every(row => row.status === "completed")) break;
      assert.ok(await runOnce());
    }
    const ledger = await receipts(), transport = await deliveries();
    for (const row of ledger.filter(row => row.lastError !== "dashboard_dispatch_failed")) {
      assert.equal(row.status, "completed", "snapshot receipt must agree with its delivery");
      assert.equal(row.attemptCount, 1);
      assert.equal(transport.find(job => job.idempotencyKey === row.idempotencyKey)?.status, "completed");
    }
  };
  // Require a pair in one minute even when this test straddles a minute boundary.
  let observed = false;
  for (let i = 0; i < 3 && !observed; i++) {
    const before = await receipts();
    const bucket = new Date().toISOString().slice(0, 16);
    await Promise.all([publish(), publish()]);
    const issued = await receipts();
    await drain();
    const after = await receipts();
    assert.deepEqual(after.filter(row => before.some(old => old.id === row.id)), before);
    if (new Date().toISOString().slice(0, 16) !== bucket) continue;
    assert.equal(issued.length, before.length + 2);
    assert.equal((await deliveries()).length, issued.length);
    observed = before.some(row => row.idempotencyKey?.includes(bucket));
  }
  assert.ok(observed);
  const intact = await receipts();
  await publish({ async enqueue() { throw new Error("Private transport detail"); } });
  const failed = (await receipts()).filter(row => !intact.some(old => old.id === row.id));
  assert.equal(failed.length, 2);
  for (const row of failed) {
    assert.equal(row.status, "failed");
    assert.equal(row.lastError, "dashboard_dispatch_failed");
    assert.equal(row.attemptCount, 0);
    assert.ok(row.finishedAt);
  }
  await publish();
  await drain();
  const recovered = await receipts();
  assert.equal(recovered.length, intact.length + 4);
  assert.deepEqual(recovered.filter(row => failed.some(old => old.id === row.id)), failed);
  console.log("PASS same-minute project and organization refreshes coalesced pending work, preserved completed and failed receipts and delivered a fresh generation after dispatch failure");
  await verifySharedGenerations(db, runtime, orgId, id);
}

async function verifySharedGenerations(db: PrismaClient, runtime: PrismaClient, orgId: string, projectId: string) {
  const name = JobNames.refreshDashboardSnapshot;
  const service = (prisma: PrismaClient) => new DashboardService(prisma, {} as never, {} as never,
    { increment() {}, observeDuration() {} } as never);
  const context = { prisma: runtime, services: { dashboardService: service(runtime) } } as AppContext;
  const handler = createJobHandlers(context)[name];
  const snapshots = () => db.dashboardSnapshot.findMany({ where: { projectId }, orderBy: { id: "asc" } });
  const defects: string[] = [];
  for (const fail of [true, false]) {
    const reason = fail ? "late_failure" : "late_success";
    const idempotencyKey = jobKeys.refreshDashboardSnapshot("project", projectId,
      reason + ":" + new Date().toISOString().slice(0, 16));
    const data = { scope: "project", orgId, projectId, idempotencyKey, reason };
    const job = { id: normalizeBullMqJobId(idempotencyKey), name, data };
    const receipt = await db.jobRun.create({ data: {
      idempotencyKey, jobType: name, status: "pending", payloadJson: data
    } });
    const ledger = () => db.jobRun.findUniqueOrThrow({ where: { id: receipt.id } });
    const before = await snapshots();
    // Pause after the first real SQL write. A competing worker must be able
    // to win the next attempt and commit its own projections independently.
    function barrier() {
      let resolve!: () => void;
      const promise = new Promise<void>(ready => { resolve = ready; });
      return { promise, resolve };
    }
    const blocked = barrier(), release = barrier();
    let entered = false;
    const delayed = runtime.$extends({ query: { dashboardSnapshot: {
      async create({ args, query }) {
        const row = await query(args);
        if (args.data.scope === "mission_control") {
          entered = true;
          blocked.resolve();
          await release.promise;
          if (fail) throw new Error("Late dashboard worker failure");
        }
        return row;
      }
    } } });
    const late = createJobHandlers({ services: { dashboardService: service(delayed as unknown as PrismaClient) } } as AppContext)[name];
    const first = runSharedJob({ ...context, prisma: delayed as unknown as PrismaClient }, job, late)
      .then(() => "completed", (error: unknown) => {
        if (!entered) throw error;
        return "rejected";
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([blocked.promise, first.then(() => assert.fail("First worker did not reach snapshot insertion")),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Missing dashboard write")), 5000); })]);
      await runSharedJob(context, job, handler);
      const winner = await ledger(), published = await snapshots();
      assert.equal(winner.status, "completed");
      assert.equal(winner.attemptCount, 2);
      const next = published.filter(snapshot => !before.some(old => old.id === snapshot.id));
      assert.equal(next.length, 2);
      assert.deepEqual(next.find(row => row.scope === "mission_control")?.payloadJson,
        {scope:"mission_control",kind:"refresh",version:1});
      assert(parseDashboardEvidence(projectId, next.find(row => row.scope === "project")?.payloadJson));
      assert.deepEqual(published.filter(row => before.some(old => old.id === row.id)), before);
      release.resolve();
      const outcome = await first;
      if (outcome !== "rejected" || !isDeepStrictEqual(await ledger(), winner)) defects.push(reason + " overwrote completion");
      if (published.length !== before.length + 2 || !isDeepStrictEqual(await snapshots(), published))
        defects.push(reason + " published unowned snapshot");
      await runSharedJob(context, job, handler);
      if (!isDeepStrictEqual(await ledger(), winner) || !isDeepStrictEqual(await snapshots(), published))
        defects.push(reason + " replayed completion");
      for (const tampered of [
        { ...job, id: job.id + "|other" }, { ...job, name: JobNames.parseDocument },
        { ...job, data: { ...data, reason: "forged" } }, { ...job, data: { ...data, bypass: true } }
      ]) {
        let invoked = false;
        const rejected = await runSharedJob(context, tampered, async () => { invoked = true; }).then(() => false, () => true);
        if (!rejected || invoked) defects.push("unverified dashboard identity " + tampered.name);
      }
    } finally {
      if (timer) clearTimeout(timer);
      release.resolve();
      await first;
    }
  }
  assert.deepEqual(defects, []);
  console.log("PASS shared dashboard worker fenced stale success and failure after insertion, rejected identity changes and ignored completed duplicates");
}
