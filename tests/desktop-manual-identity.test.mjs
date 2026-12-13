import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, link, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import test from 'node:test';
import {
  bundlePath, executablePath, inspectManualBuild, manualBuildChecks, proofPath, verifyRunningBuild
} from '../scripts/desktop/manual-upgrade-identity.mjs';
import {manualUpgradePassed, parseManualUpgradeArgs} from '../scripts/desktop/qualify-manual-upgrade.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const folder = 'Orchestra Desktop Internal-darwin-arm64';
const id = 'd1fece27-8521-4071-95bc-0a058d03d785';
const version = '0.0.5';
const offline = {skip:process.platform === 'win32'};
const fakeSeal = async () => true;
const write = async (path, bytes) => {
  await mkdir(dirname(path), {recursive:true, mode:0o700});
  await writeFile(path, bytes, {mode:0o600});
};

// Expected bytes are supplied by the synthetic fixture, never read back from
// a bundle to choose a passing pin. Neither codesign nor Electron runs.
async function build(root, name) {
  const contents = join(bundlePath(root),'Contents');
  const executable = name + ' signed executable';
  const seal = name + ' sealed resources';
  const buildProvenanceSha256 = hash('shared native recipe');
  const manifest = JSON.stringify({platform:'darwin-arm64', buildProvenanceSha256});
  const summary = {files:1, sha256:hash(name+' inventory')};
  const proof = {formatVersion:1, artifacts:{buildProvenanceSha256, nativeManifestSha256:hash(manifest)},
    reference:summary, packaged:summary, staged:summary, prepared:summary};
  const files = {
    [executablePath(root)]:executable,
    [join(contents, '_CodeSignature/CodeResources')]:seal,
    [join(contents, 'Resources/app.asar')]:name+' archive',
    [join(contents, 'Resources/runtime/native-manifest.json')]:manifest,
    [join(contents, 'Resources/runtime/backend/dist/src/desktop/native-host.js')]:name+' host',
    [join(contents, 'Resources/runtime/ui/index.html')]:name+' renderer',
    [proofPath(root)]:JSON.stringify(proof)
  };
  await Promise.all(Object.entries(files).map(([file, bytes]) => write(file, bytes)));
  const pins = {executableSha256:hash(executable), sealSha256:hash(seal), proofSha256:hash(JSON.stringify(proof)), buildProvenanceSha256};
  return {root, contents, files, pins, proof};
}

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-manual-identity-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const oldPackage = join(root,'prior',folder), newPackage = join(root,'candidate',folder);
  const installed = join(root,'installed');
  const [prior, candidate, copy] = await Promise.all([
    build(oldPackage,'prior'), build(newPackage,'candidate'), build(installed,'candidate')
  ]);
  const proof = {root, oldPackage, newPackage, oldVersion:version, newVersion:version,
    pins:{prior:prior.pins, candidate:candidate.pins}, builds:{}, launchChecks:[], shutdownChecks:[],
    copyChecks:[], finalIdentities:{}, failures:[]};
  return {prior, candidate, copy, proof};
}

test('same-version packages require two independent sets of build pins and an exact candidate path', () => {
  const prior = '/fixture/'+folder, candidate = resolve(import.meta.dirname,'../.desktop/packages',id,folder);
  const args = [prior, candidate, '/private/tmp/orchestra-step4-acceptance-abc123', version, version];
  const flags = ['prior','candidate'].flatMap(role => ['executable','seal','proof','provenance'].map(field =>
    '--'+role+'-'+field+'-sha256='+hash(field==='provenance' ? field : role+field)));
  const parsed = parseManualUpgradeArgs([...args,...flags.toReversed()]);
  assert.equal(parsed.oldVersion, parsed.newVersion);
  assert.equal(parsed.pins.prior.executableSha256, hash('priorexecutable'));
  assert.equal(parsed.pins.candidate.proofSha256, hash('candidateproof'));
  assert.equal(parsed.pins.prior.buildProvenanceSha256, parsed.pins.candidate.buildProvenanceSha256);
  for (const malformed of [[], flags.slice(1), [...flags,flags[0]], [...flags,'--unknown'],
    flags.with(1,flags[1].toUpperCase()), flags.with(0,flags[0]+'0'), flags.with(3,flags[3].slice(0,-1)),
    flags.with(0,flags[4].replace('candidate','prior')), flags.with(1,flags[5].replace('candidate','prior'))]) {
    assert.throws(() => parseManualUpgradeArgs([...args,...malformed]));
  }
  for (const paths of [[candidate,candidate], [prior.slice(1),candidate], ['/tmp/..'+prior,candidate],
    [prior,candidate.replace(id,'latest')], [prior,candidate.replace(id,'x/../'+id)],
    [prior,candidate+'/..'], [prior,'/other/.desktop/packages/'+id+'/'+folder]]) {
    assert.throws(() => parseManualUpgradeArgs([...paths,...args.slice(2),...flags]));
  }
});

test('pins, proof, manifest, and strict seal verification must agree before accepting a build', offline, async t => {
  const {prior,candidate} = await fixture(t);
  const {root,pins,proof} = candidate;
  const calls = [];
  const check = async bundle => { calls.push(bundle); return true; };
  const observed = await inspectManualBuild(root,pins,check);
  assert.equal(observed.files.resources, pins.sealSha256);
  assert.equal(observed.files.buildProvenanceSha256, pins.buildProvenanceSha256);
  await assert.rejects(inspectManualBuild(root,prior.pins,check));
  for (const key of Object.keys(pins)) {
    await assert.rejects(inspectManualBuild(root,{...pins,[key]:hash('wrong')},check));
    await assert.rejects(inspectManualBuild(root,{...pins,[key]:undefined},check));
  }
  assert.deepEqual(calls,[bundlePath(root)]);
  await assert.rejects(inspectManualBuild(root,pins,async () => false));
  await assert.rejects(inspectManualBuild(root,pins,async () => { throw Error('synthetic seal failure'); }));
  for (const bad of [
    {...proof, prepared:{files:2}},
    {...proof, artifacts:{...proof.artifacts, buildProvenanceSha256:hash('other')}},
    {...proof, artifacts:{...proof.artifacts, nativeManifestSha256:hash('other')}}
  ]) {
    await write(proofPath(root),JSON.stringify(bad));
    await assert.rejects(inspectManualBuild(root,{...pins,proofSha256:hash(JSON.stringify(bad))},check));
  }
  const mismatched = JSON.stringify({platform:'darwin-arm64',buildProvenanceSha256:hash('different')});
  const badProof = JSON.stringify({...proof,artifacts:{...proof.artifacts,nativeManifestSha256:hash(mismatched)}});
  await write(join(candidate.contents,'Resources/runtime/native-manifest.json'),mismatched);
  await write(proofPath(root),badProof);
  await assert.rejects(inspectManualBuild(root,{...pins,proofSha256:hash(badProof)},check), /provenance/);
  assert.equal(calls.length,1);
});

test('originals and installed copy reject changed bytes, links and path substitution', offline, async t => {
  const {proof,prior,candidate,copy} = await fixture(t);
  const {check} = manualBuildChecks(proof,fakeSeal);
  await check('candidate');
  const archive = join(copy.contents,'Resources/app.asar');
  await write(archive,'other same-version app');
  await assert.rejects(check('installed'),/Installed files/);
  await write(archive,copy.files[archive]);
  await check('installed');
  const moved = join(proof.root,'removed-app');
  await rename(bundlePath(copy.root),moved);
  await rename(moved,bundlePath(copy.root));
  await check('installed');
  await rename(bundlePath(copy.root),moved);
  await symlink(bundlePath(candidate.root),bundlePath(copy.root));
  await assert.rejects(check('installed'));
  await unlink(bundlePath(copy.root));
  await cp(moved,bundlePath(copy.root),{recursive:true});
  await assert.rejects(check('installed'),/identity changed/);
  const file = executablePath(prior.root);
  await link(file,join(proof.root,'alias'));
  await assert.rejects(check('prior'));
  await write(proofPath(candidate.root),'stale receipt');
  await assert.rejects(check('candidate'));
});

test('a path replaced during seal verification or a candidate changed during copying cannot pass', offline, async t => {
  const {proof,prior,candidate} = await fixture(t);
  await assert.rejects(inspectManualBuild(prior.root,prior.pins,async () => {
    const file = executablePath(prior.root);
    await rename(file,file+'.saved');
    await write(file,prior.files[file]);
    return true;
  }),/path changed/);
  const {copy} = manualBuildChecks(proof,fakeSeal);
  proof.stage = 'interrupted install';
  await assert.rejects(copy(async () => write(executablePath(candidate.root),'other executable')));
  assert(proof.copyChecks[0].before);
  assert.equal(proof.copyChecks[0].after,undefined);
  assert.deepEqual(proof.failedIdentity,{stage:'interrupted install',target:'candidate'});
});

test('a matching version alone cannot stand in for the launched process, executable and disposable profile', () => {
  const executable='/fixture/installed/app', profile='/fixture/profile';
  const child={pid:501,spawnfile:executable,spawnargs:['--user-data-dir='+profile],exitCode:null,signalCode:null};
  const running={pid:child.pid, executable, profile, version};
  assert.deepEqual(verifyRunningBuild(child,running,executable,profile,version),running);
  for (const change of [{pid:502},{executable:'/other/app'},{profile:'/other/profile'},{version:'0.0.6'}]) {
    assert.throws(() => verifyRunningBuild(child,{...running,...change},executable,profile,version));
  }
  for (const change of [{spawnfile:'/other/app'},{exitCode:0},{signalCode:'SIGTERM'},
    {spawnargs:[...child.spawnargs,'--user-data-dir=/other']}]) {
    assert.throws(() => verifyRunningBuild({...child,...change},running,executable,profile,version));
  }
});

test('only complete before and after evidence for both copies, seven launches and three final checks qualifies', offline, async t => {
  const {proof} = await fixture(t);
  const seals = [];
  const builds = manualBuildChecks(proof,async path => { seals.push(path); return true; });
  await builds.check('prior');
  await builds.check('candidate');
  const stages = ['prior package','interrupted install','upgrade','reopen after write','rollback','retry after rollback','reinstall'];
  for (const [index,stage] of stages.entries()) {
    proof.stage = stage;
    if (index === 1 || index === 2) await builds.copy(async () => {});
    const target = [0,1,4].includes(index) ? 'prior' : 'installed';
    const before = await builds.check(target);
    const running = {pid:100+index, executable:executablePath(proof.builds[target].packageRoot), profile:join(proof.root,'profile'), version};
    proof.launchChecks.push({stage,target,before,running,after:await builds.check(target)});
    proof.shutdownChecks.push({stage:index===2?'synthetic write':stage,status:'graceful'});
  }
  for (const target of ['prior','candidate','installed']) proof.finalIdentities[target] = await builds.check(target);
  assert.equal(seals.length,23);
  Object.assign(proof, {stage:'complete',complete:true,rollbackVerified:true,sampledHistoryVisible:true,
    sampledSessions:1,sessionLimit:30,checks:['upgrade','retry','reinstall'].map(name =>
      ({name,sessions:1,turns:2,withheld:0,sampledHistoryVisible:true}))});
  assert.equal(manualUpgradePassed(JSON.parse(JSON.stringify(proof))),true);
  for (const patch of [{complete:false},{rollbackVerified:false},{sampledHistoryVisible:false},{pending:{}},
    {failedWait:{}},{failedIdentity:{}},{failures:['earlier parity failure']},{launchChecks:proof.launchChecks.slice(1)},
    {shutdownChecks:proof.shutdownChecks.slice(1)}, {copyChecks:[]}, {finalIdentities:{}}, {pins:{}},
    {sampledSessions:31},{sessionLimit:100},{checks:proof.checks.slice(1)}]) {
    assert.equal(manualUpgradePassed({...proof,...patch}),false);
  }
  for (const i of stages.keys()) {
    for (const change of [p=>delete p.launchChecks[i].before, p=>delete p.launchChecks[i].after,
      p=>p.launchChecks[i].running.executable='/other', p=>p.shutdownChecks[i].status='pending']) {
      const altered=structuredClone(proof);
      change(altered);
      assert.equal(manualUpgradePassed(altered),false);
    }
  }
  for (const change of [p=>p.builds.installed.sealVerified=false, p=>p.copyChecks[1].after=hash('changed'),
    p=>p.finalIdentities.prior=hash('changed'), p=>p.pins.candidate.proofSha256=hash('other'),
    p=>p.launchChecks[4].target='installed', p=>p.checks[0].withheld=1, p=>p.checks[1].sampledHistoryVisible=false]) {
    const altered=structuredClone(proof);
    change(altered);
    assert.equal(manualUpgradePassed(altered),false);
  }
});
