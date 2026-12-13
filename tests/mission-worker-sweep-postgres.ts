import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { JobNames } from "../src/lib/jobs/types.js";

export async function verifyIndependentSweep(
  db: PrismaClient, runtime: PrismaClient, orgId: string, projectId: string, userId: string
) {
  const queue = new PostgresJobDispatcher(runtime);
  const doc = await db.document.create({ data: {
    projectId, uploadedBy: userId, title: "Sweep", visibility: "internal", kind: "reference"
  } });
  const version = await db.documentVersion.create({ data: {
    projectId, documentId: doc.id, uploadedBy: userId, fileKey: "synthetic/sweep", checksumSha256: "0".repeat(64),
    fileSize: 1, mimeType: "text/plain", status: "processing"
  } });
  const research = await db.deepResearchRun.create({ data: {
    projectId, orgId, createdByUserId: userId, status: "queued", researchFocus: "Inspect the sweep",
    outputFormat: "report", privacyMode: "internal_plus_web", webSearchRequested: false, sourcesJson: ["docs"]
  } });
  const cancelled = [
    { name: JobNames.parseDocument, payload: { documentVersionId: version.id, parseRevision: version.parseRevision } },
    { name: JobNames.deepResearchRun, payload: { runId: research.id, projectId } }
  ];
  for (const { name, payload } of cancelled) {
    const idempotencyKey = "sweep-" + name;
    await db.jobRun.create({ data: { idempotencyKey, jobType: name, status: "pending", payloadJson: payload } });
    await queue.enqueue(name, payload, idempotencyKey);
    const job = await db.desktopJob.findFirstOrThrow({ where: { idempotencyKey } });
    assert.ok(await queue.cancel(job.id));
  }
  const independent = "sweep-independent";
  await queue.enqueue(JobNames.refreshDashboardSnapshot, {}, independent);
  let called = 0;
  const errors: unknown[] = [];
  const worker = new PostgresWorker(runtime, () => ({
    [JobNames.refreshDashboardSnapshot]: async () => { called++; }
  }), error => errors.push(error), 400);
  let tick: Promise<boolean> | undefined;
  const pending = () => db.jobRun.count({ where: { idempotencyKey: { startsWith: "sweep-" }, status: "pending" } });
  try {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM document_versions WHERE id=${version.id}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM deep_research_runs WHERE id=${research.id}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM job_runs WHERE idempotency_key LIKE 'sweep-%' FOR UPDATE`;
      tick = worker.runOnce();
      const result = await Promise.race([tick, delay(2000, "timeout", { ref: false })]);
      assert.equal(result, true, "An unrelated lock must not consume a new delivery's lease");
      assert.equal(called, 1);
      assert.equal(await pending(), 2);
      const done = await db.desktopJob.findFirstOrThrow({ where: { idempotencyKey: independent } });
      assert.equal(done.status, "completed");
      assert.equal(done.attempts, 1);
    });
  } finally {
    await tick;
  }
  assert.equal(await worker.runOnce(), false);
  assert.equal(await pending(), 0);
  assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } })).status, "failed");
  assert.equal((await db.deepResearchRun.findUniqueOrThrow({ where: { id: research.id } })).status, "failed");
  assert.equal(await db.jobRun.count({ where: { lastError: "cancelled", status: "failed", idempotencyKey: { startsWith: "sweep-" } } }), 2);
  assert.deepEqual(errors, []);
  console.log("PASS three locked failure targets did not consume an independent lease and reconciled after release");
}
