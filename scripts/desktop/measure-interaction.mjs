// Packaged interactive latency. Use an independently created smoke profile
// for the ingestion arm, since it adds synthetic reference documents.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { cpus, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { summarize } from './benchmark-scale-native.mjs';
import { parseLifecycleArgs, verifyProfile } from './measure-lifecycle.mjs';

const [packageRoot, profile, arm, ...rest] = process.argv.slice(2);
assert(!rest.length && ['idle', 'ingest'].includes(arm));
const options = parseLifecycleArgs([packageRoot, profile]);
await verifyProfile(options);
const { _electron } = await import('../../apps/beta-web/node_modules/playwright/index.mjs');
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const contents = join(options.packageRoot, 'Orchestra Desktop Internal.app/Contents');
const output = join(await mkdtemp('/private/tmp/orchestra-interaction-'), 'report.json');
const stats = {
  arm, startedAt: new Date().toISOString(), passed: false, pageErrors: 0, httpErrors: 0,
  cpu: cpus()[0].model, ram: totalmem(), loadBefore: loadavg(),
  app: await sha(join(contents, 'Resources/app.asar')),
  manifest: await sha(join(contents, 'Resources/runtime/native-manifest.json')),
  harness: await sha(fileURLToPath(import.meta.url)),
  limits: { navigationMs: 150, inputMs: 50 },
  definition: 'Click to visible destination control. DOM input to next animation frame. Ingest adds a bounded stream of signed local uploads. Upload acceptance does not establish worker completion.',
  routes: [], input: [], uploads: [], shifts: []
};
console.log('Interaction evidence', output);
const start = performance.now();
const app = await _electron.launch({
  executablePath: join(contents, 'MacOS/Orchestra Desktop Internal'),
  args: ['--user-data-dir=' + profile, '--disable-renderer-backgrounding'],
  env: { PATH: '', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || '/private/tmp' }, timeout: 45_000
});
let stop = false, uploads, uploadFailure = false;
try {
  const page = await app.firstWindow({ timeout: 30_000 });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', () => stats.pageErrors++);
  page.on('response', response => { if (response.status() >= 400) stats.httpErrors++; });
  await page.waitForURL('**/memory', { timeout: 30_000 });
  const memory = page.getByRole('group', { name: 'Memory view' });
  const chat = page.getByRole('button', { name: 'Socrates', exact: true });
  const composer = page.getByPlaceholder('Ask Socrates anything about your project…');
  await memory.waitFor();
  await chat.waitFor();
  stats.startupMs = performance.now() - start;
  const project = await page.evaluate(async () => {
    const boot = await window.orchestra.bootstrap();
    if (!boot.ok || boot.data.aiConfigured || boot.data.workspaces.length !== 1) throw Error('Expected one offline fixture');
    return boot.data.workspaces[0].projectId;
  });
  assert(/^[a-f\d-]{36}$/i.test(project));
  await page.evaluate(() => {
    window.__shifts = [];
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.__shifts.push(e.value);
    }).observe({ type: 'layout-shift', buffered: false });
  });
  if (arm === 'ingest') {
    uploads = (async () => {
      for (let n = 0; !stop && n < 40; n++) {
        const before = performance.now() - start;
        const status = await page.evaluate(async ({ project, n }) => {
          const text = Array.from({ length: 100 }, (_, i) =>
            'Manifest ' + n + ' entry ' + i + '. Record delivery weight and check the original receipt before clearing the warehouse.').join('\n\n');
          const res = await fetch('/v1/projects/' + project + '/documents/upload', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'reference', title: 'Warehouse ' + n, visibility: 'internal', pastedText: text })
          });
          if (!res.ok || !(await res.json()).data?.documentVersionId) throw Error('Upload failed');
          return res.status;
        }, { project, n });
        stats.uploads.push({ before, end: performance.now() - start, status });
        await wait(300);
      }
    })().catch(() => { uploadFailure = true; });
  }
  for (let n = 0; n < 30; n++) for (const name of ['Socrates', 'Project Memory']) {
    const t = performance.now();
    await page.getByRole('button', { name, exact: true }).click();
    await (name === 'Socrates' ? composer : memory).waitFor();
    stats.routes.push({ name, before: t - start, ms: performance.now() - t });
  }
  await chat.click();
  const draft = await composer.inputValue();
  stats.typingAt = performance.now() - start;
  try {
    for (let n = 0; n < 30; n++) {
      await composer.evaluate(el => {
        window.__nextInput = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(Error('Animation frame timeout')), 5_000);
          el.addEventListener('input', () => {
            const t = performance.now();
            requestAnimationFrame(() => { clearTimeout(timeout); resolve(performance.now() - t); });
          }, { once: true });
        });
      });
      await composer.fill('Synthetic local timing ' + n);
      stats.input.push(await page.evaluate(() => window.__nextInput));
    }
  } finally { await composer.fill(draft); }
  stats.finishedAt = performance.now() - start;
  stop = true;
  await uploads;
  stats.shifts = await page.evaluate(() => window.__shifts);
  stats.navigation = summarize(stats.routes.map(sample => sample.ms));
  stats.feedback = summarize(stats.input);
  stats.passed = !uploadFailure && (arm === 'idle' || stats.uploads.length >= 2) &&
    !stats.pageErrors && !stats.httpErrors && stats.navigation.p95Ms <= stats.limits.navigationMs &&
    stats.feedback.p95Ms <= stats.limits.inputMs;
  console.log(JSON.stringify({ navigation: stats.navigation, input: stats.feedback, uploads: stats.uploads.length, passed: stats.passed }));
  if (!stats.passed) process.exitCode = 1;
} finally {
  stop = true;
  await uploads;
  await app.close().catch(() => { stats.passed = false; process.exitCode = 1; });
  stats.loadAfter = loadavg();
  stats.uploadFailure = uploadFailure;
  await writeFile(output, JSON.stringify(stats, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}
