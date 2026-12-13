import test from 'node:test';
import assert from 'node:assert/strict';
import { distribution, parseOptions, summarizeLane, workload } from '../scripts/desktop/mission-load-model.mjs';
import { summarizeRepeats } from '../scripts/desktop/mission-load-repeats.mjs';

const head = 'a'.repeat(40);
const digest = 'b'.repeat(64);
function trial(iteration) {
  const options = parseOptions(['--documents', '10000', '--samples', '20']);
  const lanes = options.lanes.map(phase => {
    const width = phase === 'serial' ? 1 : 4;
    const samples = workload(phase, 20).flat().map(({ actor, prompt }, i) => ({
      actor, scenario: String(prompt), wave: Math.floor(i / width), passed: true, status: 200,
      failures: [], forbiddenContent: false, startedMs: Math.floor(i / width) * 100,
      endedMs: Math.floor(i / width) * 100 + 90, retrievalMs: i < 12 ? 60 + iteration : 88, totalMs: 90
    }));
    const ingestion = phase === 'ingestion' ? { startedMs: 0, endedMs: 300, bytes: 4000, chunks: 5 } : null;
    const checkNames = ['foreignProjectDenied', 'loginRequired', 'localAuthorityRequired', 'removedUserDenied',
      'peerSessionDenied', 'allAnswersValid', 'noRestrictedContent', 'noExternalCalls', 'noFailedJobs',
      'activeDocuments', 'allCurrentIndexed', 'measuredOverlap'];
    return { phase, width, samples, ingestion, ...summarizeLane(samples, ingestion), passed: true,
      checks: Object.fromEntries(checkNames.map(k => [k, true])), failedJobs: 0, externalRequests: 0, providerRequests: 0,
      pendingJobs: ingestion ? 3 : 0, coldRows: samples.slice(0, width), controls: samples.slice(0, ingestion ? 9 : 8) };
  });
  return { version: 1, startedAt: new Date(1000 * iteration).toISOString(), options,
    identity: { head, modifiedWorktreeInputs: false, sourceAndHarnessSha256: digest, nativeManifestSha256: digest },
    seed: { controlSetSha256: digest, documents: 10000, sparse: { indexed: options.chunks } },
    postgres: { version: '17.12', migrations: 93 }, hardware: { arch: 'arm64', logicalCpus: 10 },
    safeCleanup: true, correctness: true, sourceStable: true, smokeOnly: false, successfulRun: false,
    workload: 'offline-shared-operations-v1', missionRetrievalP95Ms: 250, lanes };
}
const fixtures = () => [1, 2, 3].map(trial);

test('diagnoses all three trials without turning incomplete single uploads into passes', () => {
  const trials = fixtures();
  const output = summarizeRepeats(trials, head, 10000);
  assert.equal(output.pooled.shared.attempts, 60);
  assert.equal(output.pooled.duringUpload.attempts, 36);
  assert.equal(output.pooled.duringUpload.retrieval.p95Ms, 63);
  assert.ok(output.runs.every(run => !run.singleUploadGatePassed && run.overlap.retrieval.p95Ms === null));
  assert.deepEqual(output.runs.map(run => run.pendingAtStop), [3, 3, 3]);
});

test('overlap uses each original time window and p95 stays unavailable below 20 overlaps', () => {
  const trials = fixtures();
  for (const [i, report] of trials.entries()) {
    const lane = report.lanes[2];
    lane.ingestion = { ...lane.ingestion, startedMs: i * 100, endedMs: (i + 1) * 100 };
    Object.assign(lane, summarizeLane(lane.samples, lane.ingestion));
  }
  const pooled = summarizeRepeats(trials, head, 10000).pooled.duringUpload;
  assert.equal(pooled.attempts, 12);
  assert.equal(pooled.retrieval.p95Ms, null);
});

test('rejects mixed, incomplete, duplicated and internally inconsistent trials', () => {
  assert.throws(() => summarizeRepeats(fixtures().slice(0, 2), head, 10000));
  for (const change of [
    r => { r.identity.head = 'c'.repeat(40); }, r => { r.seed.controlSetSha256 = 'c'.repeat(64); },
    r => { r.identity.modifiedWorktreeInputs = true; }, r => { r.identity.nativeManifestSha256 = 'd'.repeat(64); },
    r => { r.startedAt = trial(1).startedAt; }, r => { r.safeCleanup = false; }, r => { r.sourceStable = false; },
    r => { r.workload = 'offline-shared-sustained-v2'; }, r => { r.lanes[2].duringIngestion = distribution(r.lanes[2].samples); },
    r => { r.lanes[0].samples.pop(); }, r => { r.lanes[1].samples[12].retrievalMs = null; },
    r => { r.lanes[2].samples[16].failures.push('missing'); }, r => { r.lanes[0].checks.peerSessionDenied = false; },
    r => { r.lanes[1].controls[1].passed = false; }, r => { r.successfulRun = true; }
  ]) {
    const trials = fixtures();
    change(trials[1]);
    assert.throws(() => summarizeRepeats(trials, head, 10000));
  }
});
