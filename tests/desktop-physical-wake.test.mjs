import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  appName, confirmExit, ensureChild, isolatedCopy, observeExit, ownedEndpoint, packageIdentity,
  parseEndpoint, parseWakeArgs, sleepInterval, smokePath, sourceProof, stopped, verifyReady
} from '../scripts/desktop/physical-wake-evidence.mjs';
import { emptySettings, reconnect, wakePassed } from '../scripts/desktop/qualify-physical-wake.mjs';

const offlineTest = {skip:process.platform === 'win32'};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const unique = 'd1fece27-8521-4071-95bc-0a058d03d785';
const filename = appName + '-darwin-arm64';
const debugFile = '42767\n/devtools/browser/' + unique;
const write = async (file, data) => {
  await mkdir(dirname(file), {recursive:true, mode:0o700});
  await writeFile(file, data, {mode:0o600});
};
async function temp(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-wake-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  return root;
}

test('manual attendance, pinned package and fresh smoke output are mandatory', () => {
  const path = '/fixture/.desktop/packages/' + unique + '/' + filename;
  const argv = ['--manual','--person-ready',path,sha('proof'),sha('executable')];
  assert.deepEqual(parseWakeArgs(argv, '/fixture'), {packageRoot:path, proofSha256:sha('proof'), executableSha256:sha('executable')});
  assert.deepEqual(parseWakeArgs([argv[1],argv[0],...argv.slice(2)],'/fixture'), parseWakeArgs(argv,'/fixture'));
  for (const bad of [[], argv.slice(1), argv.slice(0,-1), [...argv,'--manual'],
    ['--manual','--manual',...argv.slice(2)], [...argv.slice(0,3),'A'.repeat(64),argv[4]], [...argv.slice(0,4),'bad'],
    ...[path + '/..','../' + path,path.replace(unique, 'latest'),path.replace('fixture','other'),
      path.replace(filename,'other'), path.replace('.desktop', 'before/../.desktop')].map(p => [...argv.slice(0,2),p,...argv.slice(3)])]) {
    assert.throws(() => parseWakeArgs(bad, '/fixture'));
  }
  const profile = '/private/tmp/orchestra-step4-acceptance-aBc123';
  const line = 'Evidence ' + profile + '/result.json';
  assert.equal(smokePath('PASS\n' + line + '\n'), profile);
  for (const bad of ['',line+'\n'+line,line+'/../result.json',line.replace('aBc123','fake/.'),line.replace('aBc123','longsuffix')])
    assert.throws(() => smokePath(bad));
});

test('qualification imports launch nothing and contain no power command or latest-package fallback', async () => {
  const source = await readFile(new URL('../scripts/desktop/qualify-physical-wake.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /pmset|sleepnow|latest-package|orchestra-step4-acceptance-[a-zA-Z0-9]+|powerMonitor\.emit/);
});

test('strict package identity authenticates its receipt, native manifest and the executable set', offlineTest, async t => {
  const root = await temp(t);
  const packageRoot = join(root, filename);
  const contents = join(packageRoot, appName + '.app/Contents');
  const paths = ['MacOS/' + appName, '_CodeSignature/CodeResources','Resources/app.asar',
    'Resources/runtime/native-manifest.json','Resources/runtime/backend/dist/src/desktop/native-host.js',
    'Resources/runtime/ui/index.html'];
  for (const path of paths) await write(join(contents, path), path);
  const section = {files:3};
  const proof = {formatVersion:1, artifacts:{nativeManifestSha256:sha(paths[3])},
    reference:section, packaged:section, staged:section, prepared:section};
  const receipt = join(root, 'runtime-dependency-proof.json');
  await write(receipt, JSON.stringify(proof));
  const options = {packageRoot, proofSha256:sha(JSON.stringify(proof)), executableSha256:sha(paths[0])};
  const original = await packageIdentity(options);
  await assert.rejects(packageIdentity({...options, proofSha256:sha('other')}));
  for (const path of paths) {
    await write(join(contents, path), 'other');
    if (path === paths[0] || path === paths[3]) await assert.rejects(packageIdentity(options));
    else assert.notDeepEqual(await packageIdentity(options), original);
    await write(join(contents, path), path);
  }
  const altered = JSON.stringify({...proof, staged:{files:2}});
  await write(receipt, altered);
  await assert.rejects(packageIdentity({...options, proofSha256:sha(altered)}));
  await write(receipt, JSON.stringify(proof));
  await unlink(join(contents, paths[1]));
  await symlink(join(contents, paths[0]), join(contents, paths[1]));
  await assert.rejects(packageIdentity(options));
});

async function fixture(t) {
  const root = await temp(t);
  const smokeStartedMs = Date.now() - 1000;
  const profile = await mkdtemp(join(root, 'orchestra-step4-acceptance-'));
  const runtime = join(profile, 'local-runtime');
  await write(join(runtime, 'postgres/.orchestra-owned'), 'orchestra-native-v1\n');
  await write(join(runtime, 'credentials.enc'), 'synthetic vault');
  await write(join(runtime, 'postgres/base/empty'), '');
  const packageRoot = join(root, 'synthetic-package');
  const script = await readFile(new URL('../scripts/desktop/ui-smoke.mjs', import.meta.url), 'utf8');
  const passed = [...script.matchAll(/record\('([^']+)'\)/g)].map(match => match[1]);
  assert.equal(passed.length, 12);
  const receipt = {profile, packageRoot, passed, errors:[], httpFailures:[], shutdown:'graceful'};
  await write(join(profile, 'result.json'), JSON.stringify(receipt));
  await write(join(profile, 'DevToolsActivePort'), debugFile);
  return {root, runtime, receipt, options:{profile, packageRoot, smokeStartedMs}};
}

test('private copy preserves all original bytes including stale CDP state, and never reuses the endpoint', offlineTest, async t => {
  const {root, options} = await fixture(t);
  const proof = await sourceProof(options);
  const copy = await isolatedCopy(options, root);
  assert.deepEqual(copy.source, proof);
  assert.notEqual(copy.profile, options.profile);
  assert.equal((await lstat(copy.profile)).mode & 0o077, 0);
  await assert.rejects(lstat(join(copy.profile, 'DevToolsActivePort')), {code:'ENOENT'});
  assert.equal(await readFile(join(options.profile, 'DevToolsActivePort'), 'utf8'), debugFile);
  await assert.rejects(isolatedCopy(options, root));
  await verifyReady(copy);
  await write(join(copy.profile, 'local-runtime/postgres/base/empty'), 'copied changes');
  await assert.rejects(verifyReady(copy));
  assert.deepEqual(await sourceProof(options), proof);
  await write(join(options.profile, 'local-runtime/postgres/base/empty'), 'original changed');
  assert.notDeepEqual(await sourceProof(options), proof);
});

test('stale, historical, active, failed, untrusted, redirected and grant-bearing smoke profiles fail before copying', offlineTest, async t => {
  const {root, options, receipt} = await fixture(t);
  const {profile} = options;
  await assert.rejects(sourceProof({...options, smokeStartedMs:Date.now()+5000}));
  await assert.rejects(sourceProof({...options, packageRoot:'other'}));
  for (const patch of [{shutdown:undefined}, {shutdown:'pending'}, {failed:true, failure:''},
    {errors:['renderer']}, {httpFailures:[{}]}, {passed:receipt.passed.slice(0,-1)}]) {
    const value = JSON.stringify({...receipt, ...patch});
    await write(join(profile, 'result.json'), value);
    await assert.rejects(sourceProof({...options, legacySmokeSha256:sha(value)}));
  }
  await write(join(profile, 'result.json'), JSON.stringify(receipt));
  for (const path of ['SingletonLock','SingletonSocket','SingletonCookie','local-runtime/postgres/postmaster.pid',
    'local-runtime/provider-settings.enc','local-runtime/provider-change.enc','local-runtime/.provider-incomplete',
    'shared-connections/connections.enc','shared-connections/.shared-incomplete']) {
    await write(join(profile, path), 'state');
    await assert.rejects(isolatedCopy(options,root));
    await assert.rejects(lstat(join(root, 'profile')), {code:'ENOENT'});
    await unlink(join(profile, path));
  }
  await chmod(join(profile,'local-runtime'), 0o755);
  await assert.rejects(sourceProof(options));
  await chmod(join(profile,'local-runtime'), 0o700);
  const outside = join(root,'other');
  await write(outside, 'unchanged');
  for (const kind of [symlink,link]) {
    await kind(outside, join(profile, 'unexpected'));
    await assert.rejects(isolatedCopy(options, root));
    await unlink(join(profile, 'unexpected'));
  }
  assert.equal(await readFile(outside, 'utf8'), 'unchanged');
  await sourceProof(options);
});

test('only a post-resume copy permits an empty settings envelope, pending or shared grants always fail', offlineTest, async t => {
  const {options, runtime} = await fixture(t);
  await write(join(runtime, 'provider-settings.enc'), 'synthetic');
  await assert.rejects(stopped(options.profile));
  await stopped(options.profile, true);
  for (const state of ['local-runtime/provider-change.enc','shared-connections/connections.enc']) {
    await write(join(options.profile,state), 'state');
    await assert.rejects(stopped(options.profile, true));
    await unlink(join(options.profile,state));
  }
});

test('empty-settings bridge rejects live providers, selected sync, another workspace or unreadable state', async t => {
  const fixture = {
    status:{state:'ready'}, bootstrap:{mode:'desktop-local',aiConfigured:false,workspaces:[{current:true,name:'Renamed Mac Workspace'}]},
    shared:[],sync:{running:false,targets:[]},ai:{configured:false},github:{configured:false,authorizing:false},
    drive:{connected:false,clientConfigured:false,selectedFileCount:0},slack:{connected:false}
  };
  const original = globalThis.window;
  t.after(() => { if (original === undefined) delete globalThis.window; else globalThis.window = original; });
  const evaluate = async (patch, failed) => {
    const entries = Object.entries({...fixture, ...patch}).map(([name, data]) => {
      const call = async () => name === 'status' ? data : {ok:failed !== name, data};
      return [name, ['status','bootstrap'].includes(name) ? call : {[name === 'shared' ? 'list' : 'inspect']:call}];
    });
    globalThis.window = {orchestra:Object.fromEntries(entries)};
    return emptySettings();
  };
  assert.equal(await evaluate({}), true);
  for (const key of Object.keys(fixture).filter(key => key !== 'status')) assert.equal(await evaluate({}, key), false);
  for (const bad of [{status:{state:'stopping'}},{bootstrap:{...fixture.bootstrap,aiConfigured:true}},
    {bootstrap:{...fixture.bootstrap,workspaces:[]}},{shared:[{}]},{sync:{...fixture.sync,targets:[{}]}},
    {ai:{configured:true}},{github:{...fixture.github,authorizing:true}},{drive:{...fixture.drive,clientConfigured:true}},
    {slack:{connected:true}}]) assert.equal(await evaluate(bad), false);
});

test('one strictly ordered, measured sleep of at least ten seconds must follow arming within five minutes', () => {
  const a = {event:'suspend',at:1000}, b = {event:'resume',at:11000};
  assert.equal(sleepInterval([a,b], 1000, 11000), 10000);
  for (const pair of [[b],[b,a],[a,b,b],[a,a,b],[a,{...b,at:10999}],[{...a,at:999},b],
    [a,{...b,at:301001}], [a,{...b,at:Infinity}], [a,{...b,at:'11000'}]]) {
    assert.throws(() => sleepInterval(pair, 1000, 350000));
  }
  assert.throws(() => sleepInterval([a,b], 1000, 10999));
});

test('only the pinned loopback browser endpoint on the owned live child may reconnect', offlineTest, async t => {
  const {options:{profile}} = await fixture(t);
  const child = {pid:501,spawnfile:'/fixture/app',spawnargs:['--user-data-dir=' + profile],signalCode:null,exitCode:null};
  const owner = {child, executable:child.spawnfile, profile};
  for (const change of [{pid:0}, {spawnfile:'/other'}, {spawnargs:[]}, {spawnargs:[...child.spawnargs,'--user-data-dir=/other']},
    {signalCode:'SIGTERM'}, {exitCode:0}]) assert.throws(() => ensureChild({...child,...change}, owner.executable, profile));
  for (const bad of ['9222','http://example:8080',debugFile + '\nEXTRA',debugFile.replace('42767','65536'),
    debugFile.replace('42767','999'),debugFile.replace('/devtools','//example/devtools')]) assert.throws(() => parseEndpoint(bad));
  const listener = async (pid,port) => 'p' + pid + '\nn127.0.0.1:' + port + '\n';
  const endpoint = await ownedEndpoint(owner, listener);
  assert.deepEqual(await ownedEndpoint(owner, async () => 'p501\nf27\nn127.0.0.1:42767'), endpoint);
  await assert.rejects(ownedEndpoint(owner, async () => {
    child.exitCode = 0;
    return listener(child.pid,endpoint.port);
  }));
  child.exitCode = null;
  for (const bad of ['p502\nn127.0.0.1:42767','p501\nn*:42767','p501\nn127.0.0.1:10000','p501\nn127.0.0.1:42767\np502'])
    await assert.rejects(ownedEndpoint(owner, async () => bad));
  const original = {endpoint, target:'synthetic target', chat:'orchestra://app/chat/abc'};
  let connected = 0, detached = 0, target = original.target;
  const page = {url:() => original.chat,
    context:() => ({newCDPSession:async () => ({send:async () => ({targetInfo:{type:'page',targetId:target}}), detach:async () => {}})})};
  const chromium = {connectOverCDP:async url => {
    assert.equal(url, 'ws://127.0.0.1:42767/devtools/browser/' + unique);
    connected++;
    return {contexts:() => [{pages:() => [page]}], close:async () => { detached++; }};
  }};
  const result = await reconnect(owner,original,chromium,listener);
  assert.equal(result.page, page);
  target = 'foreign';
  await assert.rejects(reconnect(owner,original,chromium,listener));
  assert.equal(detached, 1);
  await write(join(profile,'DevToolsActivePort'),debugFile.replace('42767','44222'));
  await assert.rejects(reconnect(owner,original,chromium,listener));
  assert.equal(connected, 2);
  await unlink(join(profile,'DevToolsActivePort'));
  await symlink(join(profile,'result.json'),join(profile,'DevToolsActivePort'));
  await assert.rejects(ownedEndpoint(owner, listener));
});

test('shutdown requires the native host marker plus a clean process exit, and earlier failures cannot be overwritten', async () => {
  const app = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {stderr:new EventEmitter()});
  app.process = () => child;
  const exit = observeExit(app);
  const host = {outcome:'exited', elapsedMs:90, stages:{engine:10, postgres:88}};
  const marker = '[orchestra-host-close] ' + JSON.stringify({...host, secret:'never report'});
  child.stderr.emit('data', Buffer.from(marker.slice(0,9)));
  child.stderr.emit('data', Buffer.from(marker.slice(9) + '\n'));
  child.emit('close',0,null);
  await exit.closed;
  confirmExit(exit.observed);
  assert.deepEqual(exit.observed.host,host);
  const proof = {stage:'finished',exit:exit.observed,failures:[],pageErrors:0,httpFailures:0,crashes:0,shutdown:'graceful',
    identity:{executable:sha('app'), proofSha256:sha('proof')},singleCycle:true,readySha256:sha('ready'),
    source:{sha256:sha('source'), receipt:{sha256:sha('smoke'),shutdown:'graceful',historical:false}},
    citationSha256:sha('citation'),sourceUnchanged:true,samePackage:true,sameTarget:true,beforeOffline:true,afterOffline:true,journey:true,
    requestedAt:1000,events:[{event:'suspend',at:1000},{event:'resume',at:11000}],sleepIntervalMs:10000};
  assert.equal(wakePassed(proof),true);
  for (const change of [{stage:'armed'},{failures:['timeout']},{pageErrors:1},{crashes:1},{httpFailures:1},{shutdown:'missing'},
    {sourceUnchanged:false},{singleCycle:false},{source:{}},{identity:null},{citationSha256:''},{samePackage:false},{sameTarget:false},{beforeOffline:false},{afterOffline:false},{journey:false},
    {events:[]},{sleepIntervalMs:12345},{exit:{}},{exit:{host,process:{code:0,signal:'SIGTERM'}}},
    {exit:{...exit.observed,host:{outcome:'exited'}}}]) assert.equal(wakePassed({...proof,...change}),false);
  app.emit('console', {text:() => marker.replace('exited','failed')});
  app.emit('console', {text:() => marker});
  assert.equal(wakePassed(proof), false);
});
