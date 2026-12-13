// The packager writes the dependency proof beside the package directory.
// Only independently retained build evidence supplies the expected hashes.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat, realpath} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {isDeepStrictEqual, promisify} from 'node:util';
import {appName, ensureChild, packageIdentity, readRegular} from './physical-wake-evidence.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pinNames = {executable:'executableSha256', seal:'sealSha256', proof:'proofSha256', provenance:'buildProvenanceSha256'};
const validPins = pins => ['prior','candidate'].every(role =>
  Object.values(pinNames).every(key => validHash(pins?.[role]?.[key]))) &&
  pins.prior.executableSha256 !== pins.candidate.executableSha256 &&
  pins.prior.sealSha256 !== pins.candidate.sealSha256;

export function manualPins(args) {
  const pins = {prior:{}, candidate:{}};
  for (const arg of args) {
    const match = /^--(prior|candidate)-(executable|seal|proof|provenance)-sha256=([a-f0-9]{64})$/.exec(arg);
    assert(match, 'Expected a named, lowercase SHA-256 build pin');
    const [,role,field,value] = match;
    const key = pinNames[field];
    assert(!Object.hasOwn(pins[role], key), 'Duplicate build pin');
    pins[role][key] = value;
  }
  assert(validPins(pins), 'Supply all four independent build pins for each of two distinct sealed builds');
  return pins;
}

export function validatePackagePaths(prior, candidate) {
  const name = appName + '-darwin-arm64';
  const id = basename(dirname(candidate));
  assert(prior === resolve(prior) && basename(prior) === name && prior !== candidate,
    'Expected a distinct absolute prior package path');
  assert(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) &&
    candidate === resolve(import.meta.dirname, '../../.desktop/packages', id, name),
    'Expected an exact build directory in this checkout');
}

export const proofPath = root => join(dirname(root), 'runtime-dependency-proof.json');
export const bundlePath = root => join(root, appName + '.app');
export const executablePath = root => join(bundlePath(root), 'Contents/MacOS', appName);

async function verifySeal(bundle) {
  await promisify(execFile)('/usr/bin/codesign', ['--verify','--deep','--strict',bundle], {timeout:120_000});
  return true;
}

// The reinstall moves the same bundle away and back. Directory timestamps
// can change, but the path must still name the same directory and files.
async function pathIdentity(root) {
  const bundle = bundlePath(root);
  const resources = join(bundle, 'Contents/Resources');
  const paths = [root, bundle, executablePath(root), join(bundle, 'Contents/_CodeSignature/CodeResources'), proofPath(root),
    join(resources, 'app.asar'), join(resources, 'runtime/native-manifest.json'),
    join(resources, 'runtime/backend/dist/src/desktop/native-host.js'), join(resources, 'runtime/ui/index.html')];
  const entries = await Promise.all(paths.map(async (path, index) => {
    const [stat, canonical] = await Promise.all([lstat(path, {bigint:true}), realpath(path)]);
    assert(canonical === path && (index < 2 ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n),
      'Indirect or invalid package path');
    return [stat.dev, stat.ino, stat.mode, stat.isFile() ? stat.ctimeNs : ''].map(String);
  }));
  return digest(JSON.stringify(entries));
}

async function pinnedJson(path, maxBytes, expected) {
  const bytes = await readRegular(path, maxBytes);
  assert(digest(bytes) === expected, 'Build evidence changed during verification');
  return JSON.parse(bytes.toString('utf8'));
}

// packageIdentity authenticates the sidecar, its four matching inventories,
// the main executable and the packaged native manifest. Check the native
// build pin on both sides of that link, including for an installed copy.
export async function inspectManualBuild(packageRoot, pins, checkSeal = verifySeal) {
  assert(Object.values(pinNames).every(key => validHash(pins?.[key])), 'Missing build pin');
  const pathSha256 = await pathIdentity(packageRoot);
  const {packageRoot:root, ...files} = await packageIdentity({packageRoot,
    executableSha256:pins.executableSha256, proofSha256:pins.proofSha256});
  assert(files.resources === pins.sealSha256, 'Unexpected resource seal');
  const [proof, manifest] = await Promise.all([
    pinnedJson(proofPath(root), 32 * 1024 ** 2, pins.proofSha256),
    pinnedJson(join(bundlePath(root), 'Contents/Resources/runtime/native-manifest.json'), 4 * 1024 ** 2, files.manifest)
  ]);
  assert(manifest.platform === 'darwin-arm64' && manifest.buildProvenanceSha256 === pins.buildProvenanceSha256 &&
    proof.artifacts.buildProvenanceSha256 === pins.buildProvenanceSha256, 'Native build provenance mismatch');
  assert(await checkSeal(bundlePath(root)) === true, 'Resource seal verification failed');
  assert(await pathIdentity(root) === pathSha256, 'Package path changed during seal verification');
  return {packageRoot:root, pathSha256, sealVerified:true, files:{...files, buildProvenanceSha256:pins.buildProvenanceSha256}};
}

export function verifyRunningBuild(child, observed, executable, profile, version) {
  ensureChild(child, executable, profile);
  assert(isDeepStrictEqual(observed, {pid:child.pid, executable, profile, version}), 'Unexpected running application');
  return observed;
}

const fingerprint = identity => digest(JSON.stringify(identity));
const targets = ['prior','candidate','installed'];
function roots(proof) {
  return {prior:proof.oldPackage, candidate:proof.newPackage, installed:join(proof.root, 'installed')};
}

export function manualBuildChecks(proof, checkSeal = verifySeal) {
  const paths = roots(proof);
  async function check(target) {
    try {
      const pins = target === 'prior' ? proof.pins.prior : proof.pins.candidate;
      const actual = await inspectManualBuild(paths[target], pins, checkSeal);
      if (target === 'installed') assert(isDeepStrictEqual(actual.files, proof.builds.candidate.files),
        'Installed files differ from the verified candidate');
      proof.builds[target] ??= actual;
      assert(isDeepStrictEqual(actual, proof.builds[target]), 'Build identity changed during the rehearsal');
      return fingerprint(actual);
    } catch (error) {
      proof.failedIdentity ??= {stage:proof.stage, target};
      throw error;
    }
  }
  async function copy(operation) {
    const record = {stage:proof.stage};
    proof.copyChecks.push(record);
    record.before = await check('candidate');
    try { await operation(); }
    finally { record.after = await check('candidate'); }
  }
  return {check, copy};
}

// Opening the upgrade and making the synthetic write share one process.
// Bind the observation to both the launch stage and its matching stop.
const manualStages = [
  ['prior package','prior'], ['interrupted install','prior'], ['upgrade','installed','synthetic write'],
  ['reopen after write','installed'], ['rollback','prior'], ['retry after rollback','installed'], ['reinstall','installed']
];

export function manualIdentityPassed(proof) {
  if (proof.failedIdentity || !validPins(proof.pins) || typeof proof.root !== 'string' ||
      typeof proof.oldPackage !== 'string' || typeof proof.newPackage !== 'string' || proof.oldPackage === proof.newPackage ||
      ![proof.oldVersion, proof.newVersion].every(value => /^0\.0\.\d+$/.test(value)) ||
      proof.launchChecks?.length !== manualStages.length || proof.shutdownChecks?.length !== manualStages.length ||
      proof.copyChecks?.length !== 2) return false;
  const paths = roots(proof);
  for (const target of targets) {
    const build = proof.builds?.[target], pins = target === 'prior' ? proof.pins.prior : proof.pins.candidate;
    const files = build?.files;
    if (!build || build.packageRoot !== paths[target] || !validHash(build.pathSha256) || build.sealVerified !== true ||
        files?.executable !== pins.executableSha256 || files.resources !== pins.sealSha256 ||
        files.proofSha256 !== pins.proofSha256 || files.buildProvenanceSha256 !== pins.buildProvenanceSha256 ||
        ![files.manifest, files.host, files.renderer, files.archive].every(validHash) ||
        proof.finalIdentities?.[target] !== fingerprint(build)) return false;
  }
  const {candidate, installed} = proof.builds;
  if (!isDeepStrictEqual(candidate.files, installed.files) || candidate.pathSha256 === installed.pathSha256) return false;
  const matches = (record, stage, target) => record?.stage === stage &&
    record.before === fingerprint(proof.builds[target]) && record.after === record.before;
  if (!['interrupted install','upgrade'].every((stage,i) => matches(proof.copyChecks[i],stage,'candidate'))) return false;
  return manualStages.every(([stage,target,stop = stage], i) => {
    const launch = proof.launchChecks[i], running = launch?.running, shutdown = proof.shutdownChecks[i];
    return matches(launch, stage, target) && launch.target === target && shutdown?.stage === stop &&
      shutdown.status === 'graceful' && Number.isSafeInteger(running?.pid) && running.pid > 1 &&
      running.executable === executablePath(paths[target]) && running.profile === join(proof.root,'profile') &&
      running.version === (target === 'prior' ? proof.oldVersion : proof.newVersion);
  });
}
