import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import type { JobDispatcher } from "../src/lib/jobs/types.js";
import { liveDocProjection, stageDecisionProjection } from "../src/modules/changes/decision-projection.js";
import type { AppContext } from "../src/types/index.js";

// Called only inside the disposable signed decision fixture. The broker
// callback starts the real SQL claim before the send transaction settles.
export async function verifyDecisionDispatch(db: PrismaClient, context: AppContext, projectId: string,
  proposalId: string, delivery: WorkerJobDescriptor, applied?: { versionId: string; acceptedBy: string }) {
  const idempotencyKey = applied
    ? liveDocProjection(projectId, proposalId, applied.acceptedBy, applied.versionId).idempotencyKey
    : jobKeys.applyAcceptedChange(proposalId);
  const receipt = () => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  const original = await receipt();
  assert.equal(original.status, "pending");
  assert.equal(original.attemptCount, 0);
  const denied = { code: "proposal_projection_retry_unavailable" };
  const interrupted = new Error("Synthetic interrupted delivery");
  const transport = new Error("Synthetic broker failure");
  const waiting: Promise<unknown>[] = [];
  let sends = 0, effects = 0, failSend = true;
  const jobs: JobDispatcher = {
    async enqueue() { assert.fail("Unexpected generic dispatch"); },
    async enqueueProjection(projection, retry, beforeMutation) {
      sends++;
      assert.ok(beforeMutation);
      await beforeMutation();
      assert.equal(retry, true);
      assert.equal(projection.idempotencyKey, idempotencyKey);
      assert.deepEqual(await db.$queryRaw`SELECT id FROM job_runs WHERE id = ${original.id}::uuid
        FOR NO KEY UPDATE SKIP LOCKED`, []);
      let ended = false;
      waiting.push(runSharedJob(context, delivery, async (_payload, _refresh, _tx, _document, attempt) => {
        effects++;
        assert.deepEqual(attempt?.claim, { id: original.id, attemptCount: 4 });
        throw interrupted; // Keep this receipt available to the publication races that follow.
      }).then(() => "unexpected success", error => error).finally(() => { ended = true; }));
      const deadline = Date.now() + 5_000;
      for (;;) {
        const [blocked] = await db.$queryRaw<Array<{ pid: number }>>`
          SELECT pid FROM pg_stat_activity WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
            AND query ILIKE '%FROM job_runs%FOR SHARE%' AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (blocked) break;
        assert.ok(!ended && Date.now() < deadline, "Fast decision delivery did not wait on the sender");
        await delay(10);
      }
      assert.equal(effects, 0);
      if (failSend) throw transport;
      return "scheduled";
    }
  };
  const stage = (retry: boolean) => context.prisma.$transaction(tx =>
    stageDecisionProjection(tx, jobs, projectId, proposalId, retry, applied));

  // Keep an initial sender alive while the recovery delivery spends its
  // three attempts. The adapter has no retained entry to deduplicate an add.
  const delayed = await stage(false);
  assert.ok(delayed);
  assert.equal(delivery.opts?.attempts, 3);
  for (let attemptsMade = 0; attemptsMade < 3; attemptsMade++) {
    await assert.rejects(runSharedJob(context, { ...delivery, attemptsMade }, async () => { throw interrupted; }),
      error => error === interrupted);
  }
  const exhausted = await receipt();
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.attemptCount, 3);
  await assert.rejects(delayed(context.prisma), denied);
  await assert.rejects(runSharedJob(context, delivery, async () => { effects++; }), denied);
  assert.equal(sends, 0);
  assert.deepEqual(await receipt(), exhausted);

  try {
    const first = await stage(true);
    assert.ok(first);
    await assert.rejects(first(context.prisma), error => error === transport);
    assert.equal((await waiting[0] as { code: string }).code, denied.code);
    assert.deepEqual(await receipt(), exhausted);
    failSend = false;
    const second = await stage(true);
    assert.ok(second);
    await second(context.prisma);
    assert.equal(await waiting[1], interrupted);
  } finally {
    await Promise.all(waiting);
  }
  assert.equal(sends, 2);
  assert.equal(effects, 1);
  const current = await receipt();
  assert.equal(current.id, original.id);
  assert.equal(current.status, "pending");
  assert.equal(current.attemptCount, 4);
  assert.equal(current.lastError, "handler_failed");
  console.log("PASS", delivery.name, "exhaustion held against the original sender and a fast worker waited for a committed retry");
}
