// Interactive acceptance for the exact internal Mac package. Only the
// person attending the Mac can initiate sleep. No synthetic power events.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { within } from './acceptance-process.mjs';
import {
  appName, confirmExit, ensureChild, fileHash, isolatedCopy, observeExit, ownedEndpoint,
  packageIdentity, parseWakeArgs, sleepInterval, smokePath, sourceProof, stopped, verifyReady
} from './physical-wake-evidence.mjs';

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, '../..');
const smoke = join(import.meta.dirname, 'ui-smoke.mjs');
const draft = 'Synthetic physical wake draft';
const offline = () => ({PATH:'', HOME:process.env.HOME, TMPDIR:process.env.TMPDIR || '/private/tmp'});
const composer = page => page.getByPlaceholder('Ask Socrates anything about your project…');
const sha256 = text => createHash('sha256').update(text).digest('hex');

async function verifyPackage(options) {
  const identity = await packageIdentity(options);
  const bundle = join(options.packageRoot, appName + '.app');
  await exec('/usr/bin/codesign', ['--verify','--deep','--strict',bundle], {timeout:120_000});
  return identity;
}

async function listener(pid, port) {
  return (await exec('/usr/sbin/lsof', ['-nP','-a','-p',String(pid),'-iTCP:' + port,
    '-sTCP:LISTEN','-Fpn'], {timeout:10_000})).stdout;
}

// Return only a boolean. No local user, project, connector or secret data
// belongs in this report. Wake can write an empty protected settings file.
export async function emptySettings() {
  const bridge = window.orchestra;
  const [status, boot, shared, sync, ai, github, drive, slack] = await Promise.all([
    bridge.status(), bridge.bootstrap(), bridge.shared.list(), bridge.sync.inspect(),
    bridge.ai.inspect(), bridge.github.inspect(), bridge.drive.inspect(), bridge.slack.inspect()
  ]);
  return status.state === 'ready' && [boot,shared,sync,ai,github,drive,slack].every(value => value.ok === true)
    && boot.data.mode === 'desktop-local' && boot.data.aiConfigured === false
    && boot.data.workspaces.length === 1 && boot.data.workspaces[0].current === true
    && boot.data.workspaces[0].name === 'Renamed Mac Workspace'
    && shared.data.length === 0 && sync.data.running === false && sync.data.targets.length === 0
    && ai.data.configured === false && github.data.configured === false && github.data.authorizing === false
    && drive.data.connected === false && drive.data.clientConfigured === false
    && drive.data.selectedFileCount === 0 && slack.data.connected === false;
}

function observePage(page, proof) {
  page.setDefaultTimeout(30_000);
  page.on('pageerror', () => proof.pageErrors++);
  page.on('crash', () => proof.crashes++);
  page.on('response', response => {
    if (response.url().startsWith('orchestra://app/v1/') && response.status() >= 400) proof.httpFailures++;
  });
}

async function memory(page) {
  await page.waitForURL('orchestra://app/memory', {timeout:180_000});
  const list = page.getByRole('group', {name:'Memory view'}).getByRole('button', {name:'Source list', exact:true});
  await list.click();
  const actions = page.getByRole('button', {name:'Open actions for Desktop-Pilot-Requirements', exact:true});
  await actions.waitFor();
  const id = await actions.getAttribute('data-document-trigger');
  assert(/^[a-f0-9-]{36}$/i.test(id));
  return id;
}

async function transcript(page, documentId) {
  await page.getByText('Evidence-only fallback', {exact:true}).first().waitFor();
  await page.getByText(/21 October 2026/).first().waitFor();
  const link = page.locator('a[href^="/memory/docs/"][href*="/view"]').first();
  await link.waitFor();
  const target = await link.getAttribute('href');
  assert.equal(target?.split('?')[0], '/memory/docs/' + documentId + '/view');
  return sha256(target);
}

async function armAndWait(app, root, proof, persist) {
  const log = join(root, 'power-events.jsonl');
  await writeFile(log, '', {flag:'wx', mode:0o600});
  await within(() => app.evaluate(({powerMonitor}, path) => {
    const fs = process.getBuiltinModule('fs');
    for (const event of ['suspend','resume']) powerMonitor.on(event, () =>
      fs.appendFileSync(path, JSON.stringify({event, at:Date.now()}) + '\n'));
  }, log), 10_000, 'Power observer');
  proof.requestedAt = Date.now();
  await persist();
  console.log('Ready for manual sleep. Close the lid for about 20 seconds, then open it and unlock the Mac.');
  do {
    const events = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (events.some(event => event.event === 'resume')) {
      proof.sleepIntervalMs = sleepInterval(events, proof.requestedAt, Date.now());
      proof.events = events.map(({event, at}) => ({event, at}));
      return;
    }
    await wait(500);
  } while (Date.now() < proof.requestedAt + 300_000);
  throw new Error('No real suspend and resume within five minutes');
}

async function targetId(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const {targetInfo} = await session.send('Target.getTargetInfo');
    assert.equal(targetInfo.type, 'page');
    assert(targetInfo.targetId);
    return targetInfo.targetId;
  } finally { await session.detach(); }
}

// A previously attached transport may be unavailable after wake. Reconnect
// only to the owned child's unchanged, full WebSocket endpoint. Check the
// original browser target before interacting with the renderer or closing it.
export async function reconnect(owner, original, chromium, lookup = listener) {
  const endpoint = await ownedEndpoint(owner, lookup);
  assert.deepEqual(endpoint, original.endpoint);
  const browser = await chromium.connectOverCDP(endpoint.url, {timeout:15_000, noDefaults:true});
  try {
    assert.deepEqual(await ownedEndpoint(owner, lookup), endpoint);
    const pages = browser.contexts().flatMap(context => context.pages());
    assert.equal(pages.length, 1);
    const [page] = pages;
    assert.equal(page.url(), original.chat);
    assert.equal(await within(() => targetId(page), 10_000, 'Verify the original chat target'), original.target);
    ensureChild(owner.child, owner.executable, owner.profile);
    return {browser, page};
  } catch (error) {
    // With connectOverCDP, close releases only this extra client connection.
    await within(() => browser.close(), 5000, 'Detach rejected target');
    throw error;
  }
}

async function gracefulExit(app, owner, exit, attached) {
  ensureChild(owner.child, owner.executable, owner.profile);
  // Prefer the native app quit path. If the original transport was lost,
  // the already verified surviving window can request the same normal quit.
  try {
    await within(() => app.evaluate(({app}) => { setTimeout(() => app.quit(), 100); }), 5000, 'Quit request');
  } catch {
    if (attached && owner.child.exitCode === null && owner.child.signalCode === null) {
      await within(() => attached.page.evaluate(() => { setTimeout(() => window.close(), 100); }), 5000, 'Window close');
    }
  }
  await within(() => exit.closed, 45_000, 'Child close');
  confirmExit(exit.observed);
  await stopped(owner.profile, true);
}

async function run(options) {
  assert(process.platform === 'darwin' && process.arch === 'arm64');
  const root = await mkdtemp('/private/tmp/orchestra-step7-physical-wake-');
  const output = join(root, 'report.json');
  const proof = {root, passed:false, startedAt:new Date().toISOString(), pageErrors:0, httpFailures:0, crashes:0,
    stage:'package', failures:[]};
  async function persist() {
    await writeFile(output + '.tmp', JSON.stringify(proof, null, 2) + '\n', {mode:0o600, flag:'wx'});
    await rename(output + '.tmp', output);
  }
  await persist();
  console.log('Wake evidence', output);
  let app, owner, exit, attached, sourceOptions, source;
  try {
    proof.identity = await verifyPackage(options);
    proof.harness = Object.fromEntries(await Promise.all([
      'qualify-physical-wake.mjs','physical-wake-evidence.mjs','measure-lifecycle.mjs','acceptance-process.mjs','ui-smoke.mjs'
    ].map(async name => [name, await fileHash(join(import.meta.dirname, name))])));
    proof.stage = 'fresh smoke';
    await persist();
    const smokeStartedMs = Date.now();
    const {stdout} = await exec(process.execPath, [smoke, options.packageRoot], {env:offline(), cwd:repo});
    const profile = smokePath(stdout);
    sourceOptions = {profile, packageRoot:options.packageRoot, smokeStartedMs};
    proof.stage = 'copy and preflight';
    proof.smokeProfile = profile;
    await persist();
    const fixture = await isolatedCopy(sourceOptions, root);
    proof.source = source = fixture.source;
    proof.profile = fixture.profile;
    assert.deepEqual(await verifyPackage(options), proof.identity);
    const {_electron, chromium} = await import('../../apps/beta-web/node_modules/playwright/index.mjs');
    const executable = join(options.packageRoot, appName + '.app/Contents/MacOS', appName);
    proof.stage = 'launch';
    await persist();
    await verifyReady(fixture);
    proof.readySha256 = fixture.readySha256;
    app = await _electron.launch({executablePath:executable, args:['--user-data-dir=' + fixture.profile,
      '--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
      env:offline(), timeout:60_000});
    owner = {child:app.process(), profile:fixture.profile, executable};
    exit = observeExit(app);
    proof.exit = exit.observed;
    ensureChild(owner.child, executable, fixture.profile);
    proof.stage = 'initial window';
    const page = await app.firstWindow({timeout:60_000});
    observePage(page, proof);
    const documentId = await memory(page);
    assert(await page.evaluate(emptySettings));
    proof.beforeOffline = true;
    await page.goto('orchestra://app/chat');
    await page.getByRole('link', {name:'When is the desktop pilot launch date?', exact:true}).click();
    proof.citationSha256 = await transcript(page, documentId);
    const chat = page.url();
    assert(/^orchestra:\/\/app\/chat\/[a-f0-9-]{36}$/i.test(chat));
    await composer(page).fill(draft);
    const target = await within(() => targetId(page), 10_000, 'Read the chat target');
    assert.equal(await within(() => app.evaluate(({app, BrowserWindow}, input) => {
      const windows = BrowserWindow.getAllWindows();
      return process.pid === input.pid && process.execPath === input.executable
        && app.getPath('userData') === input.profile && windows.length === 1
        && windows[0].webContents.getOrCreateDevToolsTargetId() === input.target;
    }, {pid:owner.child.pid, executable, profile:fixture.profile, target}), 10_000, 'Verify the owned app'), true);
    const endpoint = await ownedEndpoint(owner, listener);
    proof.pid = owner.child.pid;
    proof.stage = 'manual sleep';
    await armAndWait(app, root, proof, persist);
    proof.stage = 'owned reconnect';
    await persist();
    attached = await reconnect(owner, {endpoint, target, chat}, chromium);
    const current = attached.page;
    observePage(current, proof);
    proof.sameTarget = true;
    proof.stage = 'post-wake navigation';
    assert.equal(await composer(current).inputValue(), draft);
    assert(await current.evaluate(emptySettings));
    assert.equal(await transcript(current, documentId), proof.citationSha256);
    await current.getByRole('button', {name:'Project Memory', exact:true}).click();
    assert.equal(await memory(current), documentId);
    await current.goto(chat);
    assert.equal(await transcript(current, documentId), proof.citationSha256);
    await current.reload();
    assert.equal(await transcript(current, documentId), proof.citationSha256);
    assert.equal(await composer(current).inputValue(), draft);
    assert(await current.evaluate(emptySettings));
    proof.afterOffline = true;
    proof.journey = true;
  } catch { proof.failures.push(proof.stage); }
  finally {
    proof.stage = 'shutdown';
    await persist().catch(() => proof.failures.push('checkpoint'));
    if (app) {
      try {
        await gracefulExit(app, owner, exit, attached);
        proof.shutdown = 'graceful';
      } catch {
        proof.failures.push('shutdown');
        console.error('Could not confirm clean shutdown. If the owned test window remains open, quit it normally.');
      }
    }
    if (attached) {
      try { await within(() => attached.browser.close(), 5000, 'Detach'); }
      catch { proof.failures.push('detach'); }
    }
    if (proof.events) {
      try {
        const log = await readFile(join(root, 'power-events.jsonl'), 'utf8');
        assert.deepEqual(log.split('\n').filter(Boolean).map(line => JSON.parse(line)), proof.events);
        proof.singleCycle = true;
      } catch { proof.failures.push('power events changed'); }
    }
    if (source) {
      try {
        assert.deepEqual(await sourceProof(sourceOptions), source);
        proof.sourceUnchanged = true;
      } catch { proof.failures.push('smoke changed'); }
    }
    if (proof.identity) {
      try {
        assert.deepEqual(await verifyPackage(options), proof.identity);
        proof.samePackage = true;
      } catch { proof.failures.push('package changed'); }
    }
    proof.stage = 'finished';
    proof.completedAt = new Date().toISOString();
    proof.passed = wakePassed(proof);
    await persist();
    if (!proof.passed) process.exitCode = 1;
    console.log(JSON.stringify({output, passed:proof.passed, failures:proof.failures}));
  }
}

export function wakePassed(proof) {
  try {
    confirmExit(proof.exit);
    const fields = [proof.identity.executable, proof.identity.proofSha256, proof.source.sha256,
      proof.source.receipt.sha256, proof.readySha256, proof.citationSha256];
    return fields.every(value => /^[a-f0-9]{64}$/.test(value)) &&
      proof.source.receipt.shutdown === 'graceful' && proof.source.receipt.historical === false &&
      proof.singleCycle === true && proof.stage === 'finished' && proof.failures.length === 0 && proof.pageErrors === 0
      && proof.httpFailures === 0 && proof.crashes === 0 && proof.shutdown === 'graceful'
      && proof.sourceUnchanged === true && proof.samePackage === true && proof.sameTarget === true
      && proof.beforeOffline === true && proof.afterOffline === true && proof.journey === true
      && sleepInterval(proof.events, proof.requestedAt, Date.now()) === proof.sleepIntervalMs;
  } catch { return false; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log('node scripts/desktop/qualify-physical-wake.mjs --manual --person-ready PACKAGE_ROOT PROOF_SHA256 EXECUTABLE_SHA256');
  } else {
    try { await run(parseWakeArgs(process.argv.slice(2), repo)); }
    catch { console.error('Physical wake preflight or evidence collection failed. See --help.'); process.exitCode = 1; }
  }
}
