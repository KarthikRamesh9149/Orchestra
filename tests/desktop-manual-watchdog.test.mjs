import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import test from 'node:test';
import {
  manualUpgradePassed, manualUpgradeWaits, parseManualUpgradeArgs
} from '../scripts/desktop/qualify-manual-upgrade.mjs';

const pending = () => new Promise(() => {});
function fixture() {
  const proof = {stage:'prior package', failures:[], complete:false, sampledHistoryVisible:null,
    rollbackVerified:false, shutdownChecks:[]};
  const snapshots = [];
  const persist = async () => snapshots.push(structuredClone({...proof, passedAll:manualUpgradePassed(proof)}));
  return {proof, snapshots, persist, waits:manualUpgradeWaits(proof, persist)};
}

test('historical smoke digest is explicit and never displaces the two positional version arguments', () => {
  const dir = 'Orchestra Desktop Internal-darwin-arm64';
  const args = ['/fixture/'+dir,
    resolve(import.meta.dirname,'../.desktop/packages/3b629e81-be15-45b9-8fdf-83a3fefb67a3',dir),
    '/private/tmp/orchestra-step4-acceptance-abcDEF'];
  const flags = ['prior','candidate'].flatMap((role,index) => ['executable','seal','proof','provenance']
    .map((field,i) => '--'+role+'-'+field+'-sha256='+String(index*4+i).repeat(64)));
  const digest = 'a'.repeat(64);
  const legacy = '--legacy-smoke-sha256=' + digest;
  const parsed = parseManualUpgradeArgs([...args,...flags]);
  assert.equal(parsed.legacySmokeSha256, undefined);
  assert.deepEqual(parseManualUpgradeArgs([...args,...flags,legacy]), {
    oldPackage:args[0], newPackage:args[1], source:args[2],
    oldVersion:'0.0.4', newVersion:'0.0.5', pins:parsed.pins, legacySmokeSha256:digest
  });
  const versions = [...args, '0.0.17', '0.0.18', ...flags];
  assert.deepEqual(parseManualUpgradeArgs([...versions, legacy]), {
    ...parseManualUpgradeArgs(versions), legacySmokeSha256:digest
  });
  for (const extra of [[legacy,legacy], [legacy+'0'], ['--legacy-smoke-sha256='], ['--legacy'], [legacy,'0.0.19']]) {
    assert.throws(() => parseManualUpgradeArgs([...versions,...extra]));
  }
});

test('first window and diagnostics checkpoint before waiting and stop at a deadline', async () => {
  const {proof, snapshots, waits} = fixture();
  const app = {firstWindow({timeout}) {
    assert.equal(timeout, 10);
    assert.deepEqual(snapshots.at(-1).pending, {stage:'prior package',operation:'first window',deadlineMs:10});
    assert.equal(snapshots.at(-1).passedAll, false);
    return pending();
  }};
  await assert.rejects(waits.firstWindow(app, 10), /first window timed out/);
  assert.equal(proof.failedWait.operation, 'first window');
  assert.equal(proof.failedWait.reason, 'deadline');
  await assert.rejects(waits.step('history snapshot', pending, 10), /history snapshot timed out/);
  assert.equal(proof.failedWait.operation, 'first window');
  await waits.stop({close:async () => {}}, async () => {});
  assert.equal(snapshots.at(-1).failedWait.operation, 'first window');
  assert.equal(snapshots.at(-1).passedAll, false);
});

test('a stalled first close is durable and cannot pass after a late response', async () => {
  const {proof, snapshots, waits} = fixture();
  let finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  let lockChecks = 0;
  const app = {
    close() {
      const saved = snapshots.at(-1);
      assert.equal(saved.shutdownChecks[0].status, 'pending');
      assert.equal(saved.pending.operation, 'application close');
      assert.equal(saved.complete, false);
      assert.equal(saved.passedAll, false);
      return delayed;
    },
    process() { assert.fail('A deadline must not select or signal a child process'); }
  };
  await assert.rejects(waits.stop(app, async () => lockChecks++, 10), /application close timed out/);
  finish();
  await delayed;
  assert.equal(lockChecks, 0);
  assert.equal(proof.failedWait.reason, 'deadline');
  assert.equal(snapshots.at(-1).shutdownChecks[0].status, 'failed');
  assert.equal(snapshots.at(-1).passedAll, false);
});

test('an earlier parity failure and the first failed diagnostic survive additional cleanup errors', async () => {
  for (const failAt of ['close','locks']) {
    const {proof, snapshots, waits} = fixture();
    proof.sampledHistoryVisible = false;
    proof.failures.push('Sampled transcript display differs after upgrade');
    const fail = async () => { throw new Error('synthetic private detail'); };
    await assert.rejects(waits.step('package version', fail));
    await assert.rejects(waits.stop({close:failAt === 'close' ? fail : async () => {}}, fail));
    const saved = snapshots.at(-1);
    assert.deepEqual(saved.failures, ['Sampled transcript display differs after upgrade']);
    assert.equal(saved.failedWait.operation, 'package version');
    assert.equal(saved.shutdownChecks[0].status, 'failed');
    assert.equal(saved.passedAll, false);
    assert(!JSON.stringify(saved).includes('synthetic private detail'));
  }
});

test('failed evidence writes still attempt close once and fail the gate', async () => {
  const {proof, persist} = fixture();
  let writes = 0, closes = 0;
  const waits = manualUpgradeWaits(proof, async () => {
    if (++writes === 1) throw new Error('write failed');
    await persist();
  });
  await assert.rejects(waits.stop({close:async () => closes++}, async () => {}), /write failed/);
  assert.equal(closes, 1);
  assert.equal(proof.shutdownChecks[0].status, 'failed');
});

test('seven clean stops and rollback cannot qualify an upgrade without build evidence', async () => {
  const {proof, waits} = fixture();
  for (const stage of ['prior package', 'interrupted install', 'synthetic write', 'reopen after write',
    'rollback', 'retry after rollback', 'reinstall']) {
    proof.stage = stage;
    await waits.stop({close:async () => {}}, async () => {});
  }
  Object.assign(proof, {stage:'complete', complete:true, sampledHistoryVisible:true, rollbackVerified:true,
    sampledSessions:1, sessionLimit:30, checks:['upgrade','retry','reinstall'].map(name=>
      ({name,sessions:1,turns:2,withheld:0,sampledHistoryVisible:true}))});
  assert(proof.shutdownChecks.every(item => item.status === 'graceful'));
  assert.equal(manualUpgradePassed(proof), false);
});
