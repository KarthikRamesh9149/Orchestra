/** Private evidence checks for the manual Mac sleep and wake exercise.
 * No power controls. Importing this file starts no process. */
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { cp, lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { closeTiming, verifyProfile } from './measure-lifecycle.mjs';

export const appName = 'Orchestra Desktop Internal';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

export function parseWakeArgs(argv, repo) {
  const [first, second, packageRoot, proofSha256, executableSha256] = argv;
  assert.equal(argv.length, 5);
  assert.deepEqual([first, second].sort(), ['--manual','--person-ready']);
  const id = dirname(packageRoot).split('/').at(-1);
  assert(uuid.test(id) && packageRoot === resolve(repo, '.desktop/packages', id, appName + '-darwin-arm64'));
  for (const pin of [proofSha256, executableSha256]) assert(/^[a-f0-9]{64}$/.test(pin));
  return {packageRoot, proofSha256, executableSha256};
}

export function smokePath(stdout) {
  const lines = stdout.split(/\r?\n/).filter(line => line.startsWith('Evidence '));
  assert.equal(lines.length, 1);
  const match = /^Evidence (\/private\/tmp\/orchestra-step4-acceptance-[A-Za-z0-9]{6})\/result\.json$/.exec(lines[0]);
  assert(match);
  return match[1];
}

async function absent(path) {
  try { await lstat(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

async function directory(path, privateMode = false) {
  const stat = await lstat(path);
  assert(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & (privateMode ? 0o077 : 0o022)));
  assert.equal(await realpath(path), path);
  return stat;
}

// Reject special files, indirect paths, hard links and content changes during reads.
export async function readRegular(path, maxBytes, hashOnly = false) {
  const stat = await lstat(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && stat.size <= maxBytes);
  assert.equal(await realpath(path), path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const same = current => {
    for (const field of ['dev', 'ino', 'size', 'ctimeMs', 'mode', 'nlink']) assert.equal(current[field], stat[field]);
  };
  try {
    same(await file.stat());
    let result;
    if (hashOnly) {
      const hash = createHash('sha256');
      for await (const bytes of file.createReadStream({autoClose:false})) hash.update(bytes);
      result = hash.digest('hex');
    } else {
      result = await file.readFile();
      assert.equal(result.length, stat.size);
    }
    same(await file.stat());
    same(await lstat(path));
    return result;
  } finally { await file.close(); }
}

export const fileHash = path => readRegular(path, Number.MAX_SAFE_INTEGER, true);

export async function packageIdentity({packageRoot, proofSha256, executableSha256}) {
  await directory(dirname(packageRoot));
  await directory(packageRoot);
  const receipt = await readRegular(join(dirname(packageRoot), 'runtime-dependency-proof.json'), 32 * 1024 ** 2);
  assert.equal(digest(receipt), proofSha256);
  const proof = JSON.parse(receipt);
  assert(proof.formatVersion === 1 && proof.packaged?.files > 0);
  assert.deepEqual(proof.reference, proof.packaged);
  assert.deepEqual(proof.prepared, proof.packaged);
  assert.deepEqual(proof.staged, proof.packaged);
  const contents = join(packageRoot, appName + '.app/Contents');
  const paths = {
    executable:'MacOS/' + appName, resources:'_CodeSignature/CodeResources', archive:'Resources/app.asar',
    manifest:'Resources/runtime/native-manifest.json', host:'Resources/runtime/backend/dist/src/desktop/native-host.js',
    renderer:'Resources/runtime/ui/index.html'
  };
  const hashes = Object.fromEntries(await Promise.all(Object.entries(paths)
    .map(async ([key, path]) => [key, await fileHash(join(contents, path))])));
  assert.equal(hashes.executable, executableSha256);
  assert.equal(hashes.manifest, proof.artifacts.nativeManifestSha256);
  return {packageRoot, proofSha256, ...hashes};
}

export async function stopped(profile, afterResume = false) {
  const root = join(profile, 'local-runtime');
  for (const path of [profile, root, join(root, 'postgres')]) await directory(path, true);
  for (const name of ['SingletonLock','SingletonSocket','SingletonCookie','local-runtime/postgres/postmaster.pid',
    'local-runtime/provider-change.enc']) assert(await absent(join(profile, name)));
  const settings = join(root, 'provider-settings.enc');
  if (!await absent(settings)) {
    const details = await lstat(settings);
    assert(afterResume === true && details.isFile() && details.uid === process.getuid()
      && details.nlink === 1 && details.size > 0 && !(details.mode & 0o077));
  }
  assert(!(await readdir(root)).some(name => name.startsWith('.provider-') || name.startsWith('.vault-')));
  const shared = join(profile, 'shared-connections');
  if (!await absent(shared)) {
    await directory(shared, true);
    assert.deepEqual(await readdir(shared), []);
  }
  const vault = await lstat(join(root, 'credentials.enc'));
  assert(vault.isFile() && vault.uid === process.getuid() && vault.nlink === 1 &&
    vault.size > 0 && vault.size <= 16_384 && !(vault.mode & 0o077));
  assert.equal((await readRegular(join(root, 'postgres/.orchestra-owned'), 64)).toString(), 'orchestra-native-v1\n');
}

async function inventory(profile) {
  const hash = createHash('sha256');
  async function visit(rel) {
    const path = join(profile, rel);
    const info = await lstat(path);
    if (info.isDirectory()) {
      assert.equal(await realpath(path), path);
      assert.equal(info.uid, process.getuid());
      hash.update(JSON.stringify([rel, info.mode, 'directory']));
      for (const name of (await readdir(path)).sort()) await visit(join(rel, name));
    } else {
      hash.update(JSON.stringify([rel, info.mode, info.size, await fileHash(path)]));
    }
  }
  await visit('');
  return hash.digest('hex');
}

export async function sourceProof({profile, packageRoot, smokeStartedMs}) {
  await stopped(profile);
  const result = await lstat(join(profile, 'result.json'));
  assert(result.isFile() && result.uid === process.getuid() && result.nlink === 1 && result.size <= 16_384);
  assert(Number.isSafeInteger(smokeStartedMs) && result.birthtimeMs >= smokeStartedMs &&
    result.mtimeMs >= smokeStartedMs && result.mtimeMs <= Date.now() + 1 && !(result.mode & 0o077));
  assert((await lstat(profile)).birthtimeMs >= smokeStartedMs);
  const receipt = await verifyProfile({profile, packageRoot});
  const sha256 = await inventory(profile);
  await stopped(profile);
  return {receipt, sha256};
}

export async function isolatedCopy(options, root) {
  await directory(root, true);
  const profile = join(root, 'profile');
  assert(await absent(profile));
  const source = await sourceProof(options);
  await cp(options.profile, profile, {recursive:true, errorOnExist:true, force:false,
    verbatimSymlinks:true, mode:constants.COPYFILE_FICLONE});
  await stopped(profile);
  assert.equal(await inventory(profile), source.sha256);
  assert.deepEqual(await sourceProof(options), source);
  // CDP must use a file created by this launch. A stopped smoke may retain
  // the previous debugging endpoint. Remove it from the verified copy only.
  const stale = join(profile, 'DevToolsActivePort');
  if (!await absent(stale)) await unlink(stale);
  assert(await absent(stale));
  return {profile, source, readySha256:await inventory(profile)};
}

export async function verifyReady({profile, readySha256}) {
  await stopped(profile);
  assert(await absent(join(profile, 'DevToolsActivePort')));
  assert.equal(await inventory(profile), readySha256);
  await stopped(profile);
}

export function ensureChild(child, executable, profile) {
  assert(Number.isSafeInteger(child.pid) && child.pid > 1 && child.spawnfile === executable);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.deepEqual(child.spawnargs.filter(arg => arg.startsWith('--user-data-dir')),
    ['--user-data-dir=' + profile]);
}

export function parseEndpoint(text) {
  const match = /^([1-9]\d{3,4})\r?\n(\/devtools\/browser\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\r?\n?$/.exec(text);
  assert(match && Number(match[1]) >= 1024 && Number(match[1]) <= 65535);
  return {port:Number(match[1]), url:'ws://127.0.0.1:' + match[1] + match[2]};
}

export async function ownedEndpoint({child, executable, profile}, listener) {
  ensureChild(child, executable, profile);
  const path = join(profile, 'DevToolsActivePort');
  const stat = await lstat(path);
  const endpoint = parseEndpoint((await readRegular(path, 256)).toString());
  const lines = (await listener(child.pid, endpoint.port)).trim().split(/\r?\n/);
  // Some lsof builds identify the descriptor before the selected name.
  if (lines.length === 3 && /^f\d+$/.test(lines[1])) lines.splice(1,1);
  assert.deepEqual(lines, ['p' + child.pid, 'n127.0.0.1:' + endpoint.port]);
  ensureChild(child, executable, profile);
  return {...endpoint, inode:stat.ino, created:stat.birthtimeMs};
}

export function sleepInterval(events, requestedAt, now) {
  assert(Number.isSafeInteger(requestedAt) && Number.isSafeInteger(now) && now >= requestedAt);
  assert.equal(events.length, 2);
  const [suspend, resume] = events;
  assert(suspend.event === 'suspend' && resume.event === 'resume');
  assert(Number.isSafeInteger(suspend.at) && Number.isSafeInteger(resume.at));
  assert(suspend.at >= requestedAt && resume.at <= Math.min(now, requestedAt + 300_000));
  const duration = resume.at - suspend.at;
  assert(duration >= 10_000);
  return duration;
}

// Only allowlisted numeric close markers enter the evidence. Retain a bad
// result even if another message subsequently claims success.
export function observeExit(app) {
  const observed = {};
  const consume = line => {
    const value = closeTiming(line);
    if (value && (!observed.host || observed.host.outcome === 'exited')) observed.host = value;
  };
  app.on('console', event => consume(event.text()));
  const child = app.process();
  let pending = '';
  child.stderr?.on('data', chunk => {
    const lines = (pending + chunk.toString('utf8')).split(/\r?\n/);
    pending = lines.pop().slice(-4096);
    for (const line of lines) consume(line);
  });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    consume(pending);
    observed.process = {code, signal};
    resolve();
  }));
  return {closed, observed};
}

export function confirmExit(observed) {
  assert.deepEqual(observed.process, {code:0, signal:null});
  assert.equal(observed.host?.outcome, 'exited');
  assert(Number.isSafeInteger(observed.host.stages?.postgres));
}
