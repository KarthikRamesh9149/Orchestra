// Supplementary analysis only. Three declared replications of the original
// single-upload workload. A complete pool cannot qualify an incomplete trial.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { distribution, parseOptions, summarizeLane, targetMs, workload } from './mission-load-model.mjs';

const checks = ['foreignProjectDenied', 'loginRequired', 'localAuthorityRequired', 'removedUserDenied',
  'peerSessionDenied', 'allAnswersValid', 'noRestrictedContent', 'noExternalCalls', 'noFailedJobs',
  'activeDocuments', 'allCurrentIndexed', 'measuredOverlap'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function summarizeRepeats(trials, head, documents) {
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.ok([1000, 10000].includes(documents));
  assert.equal(trials.length, 3);
  const options = parseOptions(['--documents', String(documents), '--samples', '20']);
  const [first] = trials;
  const observed = { serial: [], shared: [], duringUpload: [] };
  const runs = [];
  let previous = -Infinity;
  for (const report of trials) {
    const started = Date.parse(report.startedAt);
    assert.ok(Number.isFinite(started) && started > previous, 'trials must be distinct and in time order');
    previous = started;
    assert.equal(report.version, 1);
    assert.equal(report.workload, 'offline-shared-operations-v1');
    assert.equal(report.missionRetrievalP95Ms, targetMs);
    assert.deepEqual(report.options, options);
    assert.equal(report.identity.head, head);
    assert.equal(report.identity.modifiedWorktreeInputs, false);
    assert.match(report.identity.sourceAndHarnessSha256, /^[a-f0-9]{64}$/);
    assert.match(report.identity.nativeManifestSha256, /^[a-f0-9]{64}$/);
    assert.match(report.seed.controlSetSha256, /^[a-f0-9]{64}$/);
    assert.equal(report.seed.controlSetSha256, first.seed.controlSetSha256);
    assert.equal(report.seed.documents, documents);
    assert.equal(report.seed.sparse.indexed, options.chunks);
    for (const key of ['identity', 'hardware', 'postgres']) {
      assert.ok(report[key]);
      assert.deepEqual(report[key], first[key]);
    }
    assert.ok(!report.failure && !report.smokeOnly && report.sourceStable === true &&
      report.safeCleanup === true && report.correctness === true);
    assert.deepEqual(report.lanes.map(l => l.phase), options.lanes);
    for (const lane of report.lanes) {
      assert.ok(checks.every(key => lane.checks[key] === true) && lane.passed === true);
      assert.equal(lane.width, lane.phase === 'serial' ? 1 : 4);
      assert.equal(lane.samples.length, 20);
      assert.equal(lane.controls.length, lane.phase === 'ingestion' ? 9 : 8);
      assert.equal(lane.coldRows.length, lane.width);
      assert.ok([...lane.controls, ...lane.coldRows].every(row => row.passed === true &&
        row.forbiddenContent === false && !row.failures.length));
      assert.equal(lane.externalRequests, 0);
      assert.equal(lane.providerRequests, 0);
      assert.equal(lane.failedJobs, 0);
      const expected = workload(lane.phase, 20).flat();
      for (const [i, row] of lane.samples.entries()) {
        assert.ok(row.passed === true && row.status === 200 && row.forbiddenContent === false && !row.failures.length);
        assert.equal(row.wave, Math.floor(i / lane.width));
        assert.equal(row.actor, expected[i].actor);
        assert.equal(row.scenario, first.lanes[0].samples[i].scenario);
        assert.ok([row.startedMs, row.endedMs, row.retrievalMs, row.totalMs].every(t => Number.isFinite(t) && t >= 0));
        assert.ok(row.endedMs > row.startedMs);
      }
      assert.deepEqual(lane.warm, distribution(lane.samples));
      if (lane.phase !== 'ingestion') {
        assert.equal(lane.ingestion, null);
        observed[lane.phase].push(...lane.samples);
        continue;
      }
      const w = lane.ingestion;
      assert.ok(!w.windows && Number.isFinite(w.startedMs) && Number.isFinite(w.endedMs) && w.endedMs > w.startedMs);
      assert.equal(w.bytes, first.lanes[2].ingestion.bytes);
      assert.equal(w.chunks, first.lanes[2].ingestion.chunks);
      assert.ok(w.bytes > 0 && w.chunks > 0);
      const sample = summarizeLane(lane.samples, w).duringIngestion;
      assert.deepEqual(lane.duringIngestion, sample);
      assert.ok(sample.attempts > 0);
      observed.duringUpload.push(...lane.samples.filter(row => row.startedMs < w.endedMs && row.endedMs > w.startedMs));
    }
    const [one, four, upload] = report.lanes;
    const required = [one.warm, four.warm, upload.warm, upload.duringIngestion];
    assert.equal(report.successfulRun, required.every(d => d.retrievalP95Within250ms === true));
    runs.push({ startedAt: report.startedAt, singleUploadGatePassed: report.successfulRun,
      oneReader: one.warm.retrieval.p95Ms, fourReaders: four.warm.retrieval.p95Ms,
      overlap: upload.duringIngestion, pendingAtStop: upload.pendingJobs });
  }
  return { scope: 'Descriptive only. Repeated prompts and concurrent waves share a process. No independent-trial confidence claim.',
    head, documents, identity: first.identity, runs,
    pooled: Object.fromEntries(Object.entries(observed).map(([name, rows]) => [name, distribution(rows)])) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3, 'Pass a qualification directory containing the three predeclared trials per scale.');
  const dir = resolve(process.argv[2]);
  const files = {};
  const load = file => {
    const bytes = readFileSync(resolve(dir, file));
    files[file] = sha256(bytes);
    return bytes.toString('utf8');
  };
  const head = load('source').split('\n')[0];
  const plan = load('load-plan.md');
  assert.ok(plan.trim());
  const results = [1000, 10000].map(documents => summarizeRepeats(['', 'second-', 'third-'].map(prefix =>
    JSON.parse(load(prefix + 'load' + documents + '.json'))), head, documents));
  console.log(JSON.stringify({ files, results }, null, 2));
}
