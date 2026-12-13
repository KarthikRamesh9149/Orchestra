import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeTiming, parseLifecycleArgs, verifyProfile } from '../scripts/desktop/measure-lifecycle.mjs';

test('package measurement separates close policies and forbids arbitrary or excessive runs', () => {
  const args = ['/private/tmp/test-package', '/private/tmp/orchestra-step4-acceptance-test'];
  assert.equal(parseLifecycleArgs(args).count, 20);
  assert.equal(parseLifecycleArgs([...args, '20', '2000']).settleMs, 2000);
  for (const invalid of [[args[0], '/Users/example'], [...args, '0'], [...args, '21'], [...args, '2', '1234']]) {
    assert.throws(() => parseLifecycleArgs(invalid));
  }
});

test('only allowlisted durations from the shutdown marker enter evidence', () => {
  const timing = { outcome: 'exited', elapsedMs: 204, stages: { mcp: 0, engine: 106, postgres: 202 } };
  const text = value => '[orchestra-host-close] ' + JSON.stringify(value);
  assert.deepEqual(closeTiming(text({ ...timing, token: 'omit', stages: { ...timing.stages, private: 'omit' } })), timing);
  assert.equal(closeTiming('random process output'), undefined);
  assert.equal(closeTiming(text({ ...timing, elapsedMs: -1 })), undefined);
  assert.equal(closeTiming(text({ ...timing, outcome: 'sensitive output' })), undefined);
});

test('only a matching offline smoke profile with private ownership and a stopped database qualifies', { skip: process.platform === 'win32' }, async () => {
  const profile = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-step4-acceptance-'));
  const root = join(profile, 'local-runtime');
  const packageRoot = '/private/tmp/synthetic-test';
  const options = { profile, packageRoot };
  try {
    await mkdir(join(root, 'postgres'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'postgres/.orchestra-owned'), 'orchestra-native-v1\n');
    // Parse literal check names from the smoke source. Never execute the app.
    const source = await readFile(new URL('../scripts/desktop/ui-smoke.mjs', import.meta.url), 'utf8');
    const passed = [...source.matchAll(/record\('([^']+)'\)/g)].map(match => match[1]);
    assert.equal(passed.length, 12);
    const historical = { profile, packageRoot, passed, errors: [], httpFailures: [] };
    const current = { ...historical, shutdown: 'graceful' };
    const receipt = async value => {
      const bytes = JSON.stringify(value, null, 2);
      await writeFile(join(profile, 'result.json'), bytes);
      return createHash('sha256').update(bytes).digest('hex');
    };
    await receipt(current);
    await verifyProfile(options);
    for (const patch of [
      {shutdown:'pending'}, {shutdown:'failed'}, {shutdown:'cleanup after failure'}, {shutdown:null},
      {shutdownFailure:'failure'}, {shutdownFailure:''}, {failure:''}, {errors:['error']}, {httpFailures:[{}]},
      {passed:[...passed].reverse()}, {passed:passed.map((step,i)=>i===0?passed[1]:step)}
    ]) {
      const digest = await receipt({...current,...patch});
      await assert.rejects(verifyProfile(options));
      await assert.rejects(verifyProfile({...options, legacySmokeSha256:digest}));
    }
    const trusted = await receipt(historical);
    await assert.rejects(verifyProfile(options));
    await assert.rejects(verifyProfile({...options, legacySmokeSha256:'0'.repeat(64)}));
    const old = await verifyProfile({...options, legacySmokeSha256:trusted});
    assert.deepEqual(old, {sha256:trusted,shutdown:'unrecorded',historical:true});
    for (const patch of [{shutdownFailure:null}, {failure:null}, {unknown:true}, {passed:passed.slice(1)}]) {
      const digest = await receipt({...historical,...patch});
      await assert.rejects(verifyProfile({...options, legacySmokeSha256:digest}));
    }
    const digest = await receipt(current);
    assert.deepEqual(await verifyProfile(options), {sha256:digest,shutdown:'graceful',historical:false});
    await assert.rejects(verifyProfile({...options, legacySmokeSha256:digest}));
    await assert.rejects(verifyProfile({ profile, packageRoot: packageRoot + '-different' }));
    await writeFile(join(profile, 'SingletonLock'), 'synthetic');
    await assert.rejects(verifyProfile(options));
    await unlink(join(profile, 'SingletonLock'));
    for (const name of ['provider-settings.enc', 'provider-change.enc', 'postgres/postmaster.pid']) {
      await writeFile(join(root, name), 'synthetic');
      await assert.rejects(verifyProfile(options));
      await unlink(join(root, name));
    }
    await chmod(root, 0o755);
    await assert.rejects(verifyProfile(options));
  } finally { await rm(profile, { recursive: true, force: true }); }
});
