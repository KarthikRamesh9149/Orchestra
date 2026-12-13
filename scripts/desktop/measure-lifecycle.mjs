/** Run only against the exact package and populated synthetic profile from
 * ui-smoke.mjs. Each invocation records a separate close policy. */
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { cpus, freemem, loadavg, release, totalmem } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { summarize } from './benchmark-scale-native.mjs';
import { within } from './acceptance-process.mjs';

const round = n => Math.round(n * 10) / 10;
const closePrefix = '[orchestra-host-close] ';
const mainFields = ['mainReadyMs','rendererLoadedMs','nativeBundleVerifiedMs','hostSpawnedMs','runtimeReadyMs'];
const nativeFields = ['databaseReadyMs','migrationsReadyMs','grantsReadyMs','engineModulesLoadedMs','engineReadyMs'];
const startupFields = [...mainFields, ...nativeFields];
const timestamp = n => Number.isSafeInteger(n) && n >= 0;
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');

export function closeTiming(line) {
  const index = line.indexOf(closePrefix);
  if (index < 0 || line.length > 4096) return;
  let value;
  try { value = JSON.parse(line.slice(index + closePrefix.length)); } catch { return; }
  if (!['exited','failed','deadline'].includes(value?.outcome) || !timestamp(value.elapsedMs)) return;
  const stages = {};
  for (const key of ['mcp','engine','postgres']) {
    if (timestamp(value.stages?.[key])) stages[key] = value.stages[key];
  }
  return { outcome: value.outcome, elapsedMs: value.elapsedMs, stages };
}

export function parseLifecycleArgs(argv) {
  const [packageRoot, profile, count = '20', settle = '0'] = argv;
  assert(argv.length >= 2 && argv.length <= 4 && isAbsolute(packageRoot));
  assert(/^\/private\/tmp\/orchestra-step4-acceptance-[A-Za-z0-9]+$/.test(profile));
  assert(/^(?:[1-9]|1\d|20)$/.test(count));
  assert(['0','2000'].includes(settle));
  return { packageRoot: resolve(packageRoot), profile, count: Number(count), settleMs: Number(settle) };
}

async function absent(path) {
  try { await lstat(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

async function privateDirectory(path) {
  const stat = await lstat(path);
  assert(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  assert.equal(await realpath(path), path);
}

// Both pre-shutdown smoke scripts and the current writer use these exact
// ordered records. A count and one restart label do not establish coverage.
const smokeChecks = [
  'local onboarding and workspace creation',
  'authorized PDF upload',
  'document viewer extracted content',
  'native saved original matches uploaded bytes',
  'honest evidence-only answer with document source',
  'chat and unsent draft survive feature navigation',
  'major local routes load without access rejection',
  'workspace document chat and draft survive application restart',
  'workspace rename survives reload',
  'subscription record survives reload (no purchase)',
  'multiple independent chat sessions',
  'chat deletion confirmed after reload'
];

export async function verifyProfile({ packageRoot, profile, legacySmokeSha256 }) {
  await privateDirectory(profile);
  const root = join(profile, 'local-runtime');
  await privateDirectory(root);
  const file = join(profile, 'result.json');
  assert((await lstat(file)).isFile());
  const bytes = await readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const prior = JSON.parse(bytes.toString('utf8'));
  assert.equal(prior.packageRoot, packageRoot);
  assert.equal(prior.profile, profile);
  assert.deepEqual(prior.passed, smokeChecks);
  assert(!Object.hasOwn(prior, 'failure') && !Object.hasOwn(prior, 'shutdownFailure'));
  assert.deepEqual(prior.errors, []);
  assert.deepEqual(prior.httpFailures, []);
  const historical = legacySmokeSha256 !== undefined;
  if (historical) {
    // Manual upgrade only. Require an independently retained digest and the
    // exact prior writer format. That writer saved its result BEFORE closing.
    assert.equal(legacySmokeSha256, digest, 'Historical smoke digest mismatch');
    const legacy = {profile, packageRoot, passed:smokeChecks, errors:[], httpFailures:[]};
    assert(bytes.equals(Buffer.from(JSON.stringify(legacy, null, 2))), 'Unexpected historical smoke receipt');
  } else {
    assert.equal(prior.shutdown, 'graceful', 'Smoke shutdown was not confirmed');
  }
  assert(await absent(join(profile, 'SingletonLock')));
  for (const name of ['provider-settings.enc', 'provider-change.enc']) assert(await absent(join(root, name)));
  await privateDirectory(join(root, 'postgres'));
  assert.equal(await readFile(join(root, 'postgres/.orchestra-owned'), 'utf8'), 'orchestra-native-v1\n');
  assert(await absent(join(root, 'postgres/postmaster.pid')));
  return {sha256:digest, shutdown:historical ? 'unrecorded' : 'graceful', historical};
}

async function run(options) {
  assert.equal(process.platform, 'darwin');
  const smokeReceipt = await verifyProfile(options);
  const { _electron } = await import('../../apps/beta-web/node_modules/playwright/index.mjs');
  const { packageRoot, profile, count, settleMs } = options;
  const contents = join(packageRoot, 'Orchestra Desktop Internal.app/Contents');
  const executablePath = join(contents, 'MacOS/Orchestra Desktop Internal');
  const resources = join(contents, 'Resources');
  const identity = async () => ({
    executable: await sha256(executablePath),
    app: await sha256(join(resources, 'app.asar')),
    manifest: await sha256(join(resources, 'runtime/native-manifest.json')),
    host: await sha256(join(resources, 'runtime/backend/dist/src/desktop/native-host.js')),
    ui: await sha256(join(resources, 'runtime/ui/index.html')),
    harness: await sha256(fileURLToPath(import.meta.url))
  });
  const directory = await mkdtemp('/private/tmp/orchestra-lifecycle-');
  const output = join(directory, 'report.json');
  const samples = [];
  const report = {
    startedAt: new Date().toISOString(), count, settleMs, samples, passed: false, smokeReceipt,
    identity: await identity(),
    machine: { cpu: cpus()[0]?.model, cores: cpus().length, bytes: totalmem(), os: release() },
    criterion: 'New packaged process to visible Memory view selector and Socrates button on the populated offline smoke profile. Automated hidden window. CPU load sampled before launch. Caches untouched.',
    mainFields, nativeFields,
    clocks: 'Main process markers use process uptime. Native markers start at initialization. Host close stages start at the shutdown message. Outer durations include automation. Do not sum markers.',
    startupTargetMs: 2000
  };
  const checkpoint = async () => {
    await writeFile(output + '.tmp', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    await rename(output + '.tmp', output);
  };
  await checkpoint();
  console.log('Lifecycle evidence', output);
  for (let n = 1; n <= count; n++) {
    const sample = { n, pageErrors: 0, failedResponses: 0, load1m: round(loadavg()[0]), freeBytes: freemem() };
    samples.push(sample);
    let app;
    let stage = 'profile';
    try {
      assert.deepEqual(await verifyProfile(options), smokeReceipt);
      await checkpoint();
      stage = 'launch';
      const start = performance.now();
      app = await _electron.launch({
        executablePath, args: ['--user-data-dir=' + profile, '--disable-renderer-backgrounding'],
        env: { PATH: '', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || '/private/tmp' }, timeout: 45000
      });
      const capture = line => { const timing = closeTiming(line); if (timing) sample.hostClose = timing; };
      app.on('console', event => capture(event.text()));
      let pending = '';
      app.process().stderr?.on('data', chunk => {
        const lines = (pending + chunk.toString('utf8')).split(/\r?\n/);
        pending = lines.pop().slice(-4096);
        for (const line of lines) capture(line);
      });
      stage = 'window';
      const page = await app.firstWindow({ timeout: 30000 });
      await within(() => app.evaluate(({ app }) => app.hide()), 30_000, 'Hide window');
      sample.windowMs = round(performance.now() - start);
      page.on('pageerror', () => sample.pageErrors++);
      page.on('response', response => {
        if (response.url().startsWith('orchestra://app/v1/') && response.status() >= 400) sample.failedResponses++;
      });
      stage = 'controls';
      await page.waitForURL('**/memory', { timeout: 30000 });
      await page.getByRole('group', { name: 'Memory view' }).waitFor({ timeout: 30000 });
      await page.getByRole('button', { name: 'Socrates', exact: true }).waitFor({ timeout: 30000 });
      sample.usableMs = round(performance.now() - start);
      stage = 'ready';
      const timing = await within(() => page.evaluate(async fields => {
        const status = await window.orchestra.status();
        if (status.state !== 'ready') throw Error('Runtime unavailable');
        return Object.fromEntries(fields.map(key => [key, status.startup?.[key]]));
      }, startupFields), 30_000, 'Read startup status');
      assert(startupFields.every(key => timestamp(timing[key])));
      sample.startup = timing;
      if (settleMs) await wait(settleMs);
    } catch { sample.failure = stage; }
    finally {
      if (app) {
        const start = performance.now();
        // Do not add a pre-close write to the measured settle interval or
        // race the final checkpoint with another writer. Never force an exit.
        try {
          await within(() => app.close(), 45_000, 'Lifecycle shutdown');
          sample.closeMs = round(performance.now() - start);
          assert.deepEqual(await verifyProfile(options), smokeReceipt);
          sample.pidCleared = true;
        } catch (error) {
          if (error?.message === 'Lifecycle shutdown timed out') sample.closeStalled = true;
          sample.shutdownFailure = sample.closeStalled ? 'deadline' : 'shutdown-or-profile';
          sample.failure ??= 'shutdown-or-profile';
        }
      }
      if (!sample.failure && (sample.pageErrors || sample.failedResponses)) sample.failure = 'renderer';
      if (!sample.failure && (sample.hostClose?.outcome !== 'exited' || !sample.pidCleared || sample.closeStalled)) sample.failure = 'shutdown';
      await checkpoint();
      console.log(JSON.stringify(sample));
    }
    if (sample.failure) break;
  }
  report.completedAt = new Date().toISOString();
  report.usable = summarize(samples.map(s => s.usableMs).filter(Number.isFinite));
  report.stages = Object.fromEntries(startupFields.map(key =>
    [key, summarize(samples.map(sample => sample.startup?.[key]).filter(Number.isFinite))]));
  report.close = summarize(samples.map(s => s.closeMs).filter(Number.isFinite));
  report.within2000ms = report.usable.p95Ms !== null && report.usable.p95Ms <= report.startupTargetMs;
  report.sameBuild = JSON.stringify(report.identity) === JSON.stringify(await identity());
  report.passed = report.sameBuild && report.within2000ms && samples.length === count && samples.every(s => !s.failure);
  await checkpoint();
  console.log(JSON.stringify({ output, passed: report.passed, usable: report.usable, close: report.close }));
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--help') console.log('node scripts/desktop/measure-lifecycle.mjs PACKAGE_ROOT SYNTHETIC_UI_SMOKE_PROFILE [1..20] [0|2000]');
  else try { await run(parseLifecycleArgs(process.argv.slice(2))); }
  catch { console.error('Lifecycle preflight or evidence collection failed. Raw details withheld.'); process.exitCode = 1; }
}
