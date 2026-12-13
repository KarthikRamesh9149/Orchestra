import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import {
  continuousClients, continuousLimits, parseOptions, runContinuousReaders, summarizeContinuous,
  summarizeLane, warmVerdict, workload, workloadName
} from '../scripts/desktop/mission-load-model.mjs';

const flag = '--continuous-upload';
const args = ['--documents', '1000', '--samples', '20'];
const options = parseOptions([...args, flag]);

test('continuous reads are a separate bounded protocol, never a change to the two fixed-count modes', () => {
  assert.equal(workloadName(parseOptions(args)), 'offline-shared-operations-v1');
  assert.equal(workloadName(parseOptions([...args, '--sustained-upload'])), 'offline-shared-sustained-v2');
  assert.equal(workloadName(options), 'offline-shared-continuous-v1');
  assert.deepEqual(options, { ...parseOptions(args), continuousUpload: true });
  assert.equal(parseOptions(['--documents', '10000', '--samples', '20', flag]).continuousUpload, true);
  assert.equal(continuousClients.length, 4);
  assert.equal(new Set(continuousClients).size, 4);
  assert.ok(Object.isFrozen(continuousClients));
  for (const invalid of [[], ['--documents', '1000'], ['--documents', '256', '--samples', '20'],
    ['--documents', '100000', '--samples', '20', '--allow-100k'], [...args, '--sustained-upload'],
    [...args, flag], [...args, '--max-reads', '300'], [...args, '--max-runtime-ms', '1800001']])
    assert.throws(() => parseOptions([...invalid, flag]));
});

test('four readers start before work and independently refill until the drain completes', async () => {
  const work = Promise.withResolvers();
  const pending = new Map();
  const run = runContinuousReaders(() => {
    assert.deepEqual([...pending.keys()], [0, 1, 2, 3]);
    return work.promise;
  }, (actor, prompt, wave) => {
    assert.equal(pending.has(actor), false);
    const next = Promise.withResolvers();
    pending.set(actor, () => {
      pending.delete(actor);
      next.resolve({ sample: { status: 200, actor, prompt, wave } });
    });
    return next.promise;
  }, () => 0);
  // One reader makes progress while three slow requests remain in flight.
  for (let i = 0; i < 6; i++) {
    pending.get(2)();
    await Promise.resolve();
    assert.equal(pending.size, 4);
  }
  work.resolve('drained');
  await Promise.resolve();
  for (const finish of [...pending.values()]) finish();
  const { result, samples, stoppedBy } = await run;
  assert.equal(result, 'drained');
  assert.equal(stoppedBy, null);
  assert.equal(pending.size, 0);
  assert.equal(samples.length, 10);
  assert.deepEqual(samples.slice(0, 4).map(row => row.sample.actor), [0, 1, 2, 3]);
  const prompts = workload('shared', 20).slice(0, 4).map(wave => wave.find(entry => entry.actor === 2).prompt);
  assert.deepEqual(samples.filter(row => row.sample.actor === 2).map(row => row.sample.prompt),
    [...prompts, ...prompts.slice(0, 3)]);
});

test('request and duration budgets stop new reads without cancelling work or changing clients', async () => {
  assert.deepEqual(continuousLimits, { maxReadsPerClient: 50, maxReaderMs: 120_000 });
  const read = async actor => ({ sample: { status: 200, actor } });
  const bounded = await runContinuousReaders(() => setImmediate('drained'), read, () => 0);
  assert.equal(bounded.stoppedBy, 'request_budget');
  assert.equal(bounded.result, 'drained');
  assert.equal(bounded.samples.length, 200);
  for (let actor = 0; actor < 4; actor++)
    assert.equal(bounded.samples.filter(row => row.sample.actor === actor).length, 50);
  let now = 0;
  const timed = await runContinuousReaders(() => {
    now = 120_000;
    return setImmediate('drained');
  }, read, () => now);
  assert.equal(timed.stoppedBy, 'duration_budget');
  assert.equal(timed.result, 'drained');
  assert.equal(timed.samples.length, 4);
});

test('failed requests stay visible and thrown errors wait for outstanding work', async () => {
  for (const [status, reason] of [[429, 'rate_limit'], [503, 'request_failed']]) {
    const failed = await runContinuousReaders(() => setImmediate('drained'),
      async actor => ({ sample: { status: actor === 0 ? status : 200 } }));
    assert.equal(failed.stoppedBy, reason);
    assert.equal(failed.samples.length, 4);
    assert.equal(failed.samples[0].sample.status, status);
  }
  let settled = 0;
  await assert.rejects(runContinuousReaders(async () => { throw new Error('upload'); }, async () => {
    await setImmediate();
    settled++;
    return { sample: { status: 200 } };
  }), /upload/);
  assert.equal(settled, 4);
});

const windows = [0, 5000, 10000].map(startedMs => ({
  startedMs, acceptedMs: startedMs + 20, endedMs: startedMs + 5000
}));
const publication = { drain: { startedMs: 15000, endedMs: 20000 }, verifiedPeerMs: 20500 };
const rows = Array.from({ length: 80 }, (_, i) => {
  const startedMs = Math.floor(i / 4) * 1000;
  return { startedMs, endedMs: startedMs + 300, actor: i % 4, passed: true, retrievalMs: 100, totalMs: 300 };
});
function evaluate(records, stoppedBy = null) {
  const summary = summarizeLane(records, { windows });
  const continuous = summarizeContinuous(records, windows, publication, stoppedBy);
  const verdict = warmVerdict([{ phase: 'ingestion', ...summary, continuous }], options);
  return { ...summary, continuous, ...verdict };
}

test('each upload and drain has its own four-reader gate and peer observation', () => {
  const report = evaluate(rows);
  assert.equal(report.allMeasuredWarmP95Within250ms, true);
  assert.equal(report.continuous.complete, true);
  assert.deepEqual(report.continuous.byUpload.map(item => item.acceptedToVerifiedPeerMs), [20480, 15480, 10480]);
  for (const item of [...report.continuous.byUpload, report.continuous.duringPublication]) {
    assert.deepEqual(item.attemptsByReader, [5, 5, 5, 5]);
    assert.equal(item.retrieval.p95Ms, 100);
    assert.equal(item.total.p95Ms, 300);
  }
  const failedPeer = summarizeContinuous(rows, windows, { ...publication, verifiedPeerMs: null }, null);
  assert.ok(failedPeer.byUpload.every(item => item.acceptedToVerifiedPeerMs === null));
});

test('a boundary-spanning request counts in each intersected window and once in the aggregate', () => {
  const records = [[0, 5000], [4999, 5001], [5000, 10000], [14999, 15001], [20000, 21000]]
    .map(([startedMs, endedMs]) => ({ ...rows[0], startedMs, endedMs }));
  const report = evaluate(records);
  assert.equal(report.duringIngestion.attempts, 4);
  assert.deepEqual(report.continuous.byUpload.map(item => item.attempts), [2, 2, 1]);
  assert.equal(report.continuous.duringPublication.attempts, 1);
});

test('pooled p95 never rescues a short window, missing reader, bad timing or truncated run', () => {
  for (const index of [0, 20, 40, 60]) {
    const report = evaluate(rows.filter((_, i) => i !== index));
    const period = [...report.continuous.byUpload, report.continuous.duringPublication][index / 20];
    assert.equal(period.attempts, 19);
    assert.equal(period.retrieval.p95Ms, null);
    assert.equal(period.total.p95Ms, null);
    assert.equal(period.complete, false);
    assert.equal(report.duringIngestion.retrievalP95Within250ms, true);
    assert.equal(report.completeWarmP95, false);
    assert.equal(report.allMeasuredWarmP95Within250ms, null);
  }
  for (const report of [evaluate(rows, 'request_budget'), evaluate(rows, 'duration_budget'),
    evaluate(rows.map(item => ({ ...item, actor: item.actor % 3 }))),
    evaluate([{ ...rows[0], retrievalMs: null }, ...rows.slice(1)]),
    evaluate([{ ...rows[0], passed: false }, ...rows.slice(1)])]) {
    assert.equal(report.continuous.complete, false);
    assert.equal(report.allMeasuredWarmP95Within250ms, null);
  }
  const original = [{ phase: 'ingestion', ...summarizeLane(rows, { windows }) }];
  assert.equal(warmVerdict(original, options).completeWarmP95, false);
  assert.equal(warmVerdict(original, parseOptions(args)).allMeasuredWarmP95Within250ms, true);
});

test('a slow window fails even if overall p95 passes, and stays visible alongside an incomplete one', () => {
  const slow = rows.map((row, i) => i < 2 ? { ...row, retrievalMs: 251 } : row);
  const report = evaluate(slow);
  assert.equal(report.warm.retrievalP95Within250ms, true);
  assert.equal(report.duringIngestion.retrievalP95Within250ms, true);
  assert.equal(report.continuous.byUpload[0].retrievalP95Within250ms, false);
  assert.equal(report.completeWarmP95, true);
  assert.equal(report.allMeasuredWarmP95Within250ms, false);
  const incomplete = evaluate(slow.slice(0, -1));
  assert.equal(incomplete.allMeasuredWarmP95Within250ms, null);
  assert.equal(incomplete.measuredWarmTargetMiss, true);
});
