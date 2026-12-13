import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod, cp, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {normalizeRuntimeLinks} from '../apps/desktop/scripts/runtime-links.mjs';
import {normalizeFontAttribution} from '../scripts/desktop/font-attribution.mjs';
import {stageRuntimeDependencies} from '../scripts/desktop/runtime-dependencies.mjs';
import {createRuntimeDependencyCheck} from '../scripts/desktop/verify-runtime-dependencies.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const spec = 'docs/desktop/third-party/pdf-standard-fonts-transform.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const copy = {recursive:true, verbatimSymlinks:true};
const prefix = 'backend/node_modules/';
const engine = prefix + '@prisma/engines/schema-engine-darwin-arm64';
const metric = prefix + '@pdf-lib/standard-fonts/lib/Courier.compressed.json';
const alias = prefix + '@prisma/client/.prisma';
const migration = 'prisma/migrations/0001_init/migration.sql';

async function put(path, content) {
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path, content);
}

// Small lockfile with the actual pinned PDF and font transform inputs and
// synthetic Prisma executables. No npm installation, database or network.
async function fixture(t) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-proof-test-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const root = join(temp, 'clean'), prepared = join(temp, 'prepared');
  const sourceModules = join(root, 'node_modules'), stagedModules = join(prepared, prefix);
  const manifest = {name:'test', version:'1.0.0', dependencies:{'@prisma/client':'6.6.0', 'pdf-lib':'1.17.1'},
    devDependencies:{prisma:'6.6.0'}};
  const lock = {lockfileVersion:3, packages:{'':manifest}};
  const original = JSON.parse(await readFile(join(repo, 'package-lock.json')));
  for (const name of ['pdf-lib','@pdf-lib/standard-fonts','@pdf-lib/upng','pako','pdf-lib/node_modules/tslib']) {
    const key = 'node_modules/' + name;
    lock.packages[key] = original.packages[key];
    if (name !== 'pdf-lib') await cp(join(repo, key), join(root, key), copy);
    else {
      for (const part of ['package.json','dist','cjs/index.js','es/index.js'])
        await cp(join(repo,key,part), join(root,key,part), copy);
    }
  }
  await cp(join(repo, spec), join(root, spec));
  for (const [name, files] of [
    ['@prisma/client', ['default.js', 'runtime/library.js']],
    ['prisma', ['build/index.js']],
    ['@prisma/engines', ['schema-engine-darwin-arm64', 'libquery_engine-darwin-arm64.dylib.node']],
    ['.prisma/client', ['default.js', 'index.js', 'index.d.ts', 'libquery_engine-darwin-arm64.dylib.node']]
  ]) {
    const metadata = {version:'6.6.0', ...(name === 'prisma' ? {dependencies:{'@prisma/engines':'6.6.0'}} : {})};
    if (name !== '.prisma/client') lock.packages['node_modules/' + name] = metadata;
    await put(join(sourceModules,name,'package.json'), JSON.stringify({name,...metadata}));
    for (const file of files) await put(join(sourceModules,name,file), 'fixture ' + name + '/' + file);
  }
  await chmod(join(sourceModules, '@prisma/engines/schema-engine-darwin-arm64'), 0o755);
  await symlink('../../.prisma', join(sourceModules, '@prisma/client/.prisma'));
  await mkdir(join(sourceModules, '.bin'));
  await symlink('../prisma/build/index.js', join(sourceModules, '.bin/prisma'));
  await put(join(sourceModules, '.prisma/client/schema.prisma'), 'fixture schema');
  await put(join(root,'prisma/schema.prisma'), 'fixture schema');
  await put(join(root,migration), 'SELECT 1;');
  await put(join(root,'package.json'), JSON.stringify(manifest));
  await put(join(root,'package-lock.json'), JSON.stringify(lock));

  const graph = await stageRuntimeDependencies({sourceRoot:root, destination:stagedModules});
  const font = await normalizeFontAttribution({sourceModules, stagedModules, specificationPath:join(root,spec)});
  await put(join(prepared,'runtime-dependencies.json'), JSON.stringify(graph, null, 2) + '\n');
  await put(join(prepared,'font-attribution-transform.json'), JSON.stringify(font, null, 2) + '\n');
  await put(join(prepared,'backend/package.json'), JSON.stringify({private:true, type:'module'}));
  await cp(join(root,'prisma'), join(prepared,'backend/prisma'), copy);
  await normalizeRuntimeLinks(prepared);
  return {root, prepared, temp};
}

test('build evidence binds a separate post-transform stage to all three copies before promotion', async t => {
  const {root, prepared, temp} = await fixture(t);
  const staged = join(temp,'staging-copy'), packaged = join(temp,'final-copy');
  await cp(prepared, staged, copy);
  await cp(staged, packaged, copy);
  const check = await createRuntimeDependencyCheck(root);
  const pin = {prepared:check.verify(prepared), staged:check.verify(staged), packaged:check.verify(packaged),
    artifacts:{nativeManifestSha256:'1'.repeat(64), buildProvenanceSha256:'2'.repeat(64),
      backendSha256:'3'.repeat(64), desktopSha256:'4'.repeat(64), rendererSha256:'5'.repeat(64), prismaSha256:'6'.repeat(64)}};
  assert.deepEqual(pin.prepared, pin.staged);
  assert.deepEqual(pin.prepared, pin.packaged);
  assert.equal(pin.packaged.links, 2);
  await assert.rejects(check.record(temp, {...pin, packaged:undefined}), /Incomplete/);
  await assert.rejects(check.record(temp, {...pin, artifacts:{...pin.artifacts, backendSha256:'missing'}}), /Incomplete/);
  const report = await check.record(temp, pin);
  const bytes = await readFile(join(temp,'runtime-dependency-proof.json'));
  assert.equal(report.proofSha256, sha(bytes));
  const proof = JSON.parse(bytes);
  assert.deepEqual(proof.artifacts, pin.artifacts);
  assert.equal(sha(JSON.stringify(proof.entries)), pin.staged.sha256);
  assert.equal(proof.inputs.lockSha256, sha(await readFile(join(root, 'package-lock.json'))));
  assert.equal(proof.inputs.packageJsonSha256, sha(await readFile(join(root, 'package.json'))));
  assert.equal(proof.inputs.fontSpecificationSha256, sha(await readFile(join(root,spec))));
  assert.equal(bytes.includes(Buffer.from(temp)), false);
  const items = new Map(proof.entries.map(entry => [entry.path, entry]));
  assert.equal(items.get(alias).target, '../../.prisma');
  assert.equal(items.get(engine).mode, 0o755);
  assert.equal(items.get(metric).sha256, sha(await readFile(join(prepared,metric))));
  assert.notEqual(items.get(metric).sha256, sha(await readFile(join(root,metric.slice('backend/'.length)))));
  assert(items.has(prefix + '.prisma/client/index.js'));
  assert(!items.has(prefix + 'pdf-lib/dist/pdf-lib.js'));
  assert(items.has(prefix + 'pdf-lib/node_modules/tslib/package.json'));
  await assert.rejects(check.record(temp, pin), {code:'EEXIST'});
  await writeFile(join(root,'package-lock.json'), '{}');
  await assert.rejects(check.record(temp, pin), /input changed/);
});

test('unchanged package metadata cannot bless stale code, an altered engine or other inventory drift', async t => {
  const {root, prepared, temp} = await fixture(t);
  const check = await createRuntimeDependencyCheck(root);
  const packaged = join(temp,'bundle');
  await cp(prepared, packaged, copy);
  const verify = () => check.verify(packaged);
  const initial = verify();
  for (const path of [prefix + 'pako/index.js', prefix + '.prisma/client/index.js', engine,
    prefix + '.prisma/client/libquery_engine-darwin-arm64.dylib.node', 'backend/package.json', 'backend/' + migration,
    'backend/prisma/schema.prisma', metric, 'runtime-dependencies.json', 'font-attribution-transform.json']) {
    const file = join(packaged, path), original = await readFile(file);
    await writeFile(file, Buffer.alloc(original.length, 0x78));
    assert.throws(verify, /inventory differs/, path);
    await writeFile(file, original);
  }
  await chmod(join(packaged,engine), 0o644);
  assert.throws(verify, /inventory differs/);
  await chmod(join(packaged,engine), 0o755);
  for (const name of [prefix + 'extra', 'backend/extra', 'node_modules']) {
    await mkdir(join(packaged, name));
    assert.throws(verify, /inventory differs|Unexpected runtime entry/);
    await rm(join(packaged, name), {recursive:true});
  }
  const js = join(packaged, prefix, 'pako/index.js');
  await rm(js);
  assert.throws(verify, /inventory differs/);
  await link(join(prepared, prefix, 'pako/index.js'), js);
  assert.throws(verify, /private regular/);
  await rm(js);
  await cp(join(prepared, prefix, 'pako/index.js'), js);
  assert.deepEqual(verify(), initial);
  // Even matching copies and self-reported graph metadata cannot establish
  // that either copy came from the independently restaged dependencies.
  for (const runtime of [prepared, packaged]) {
    await writeFile(join(runtime, prefix, 'pako/index.js'), 'same stale source');
    assert.throws(() => check.verify(runtime), /inventory differs/);
  }
});

test('verbatim comparison rejects rewritten, redirected, absolute, dangling and escaping links before normalization', async t => {
  const {prepared, temp, root} = await fixture(t);
  const check = await createRuntimeDependencyCheck(root);
  const verify = () => check.verify(prepared);
  const pin = verify();
  const path = join(prepared, alias);
  for (const target of ['../../pako', '../.././.prisma', join(prepared,prefix,'.prisma'),
    '../../absent', '../../../../backend/package.json', join(root, 'node_modules/.prisma')]) {
    await rm(path);
    await symlink(target,path);
    assert.throws(verify, /inventory differs|dependency link|ENOENT/, target);
  }
  await normalizeRuntimeLinks(prepared);
  assert.deepEqual(verify(), pin);
  const redirect = join(temp, 'alias');
  await symlink(prepared, redirect);
  assert.throws(() => check.verify(redirect), /Linked or invalid/);
  const folder = join(prepared, prefix, 'pako');
  await rm(folder, {recursive:true});
  await symlink(join(root,'node_modules/pako'), folder);
  assert.throws(verify, /dependency link/);
});

test('the package verifies both unnormalized inputs and the signed copy, then retains evidence before updating the pointer', async () => {
  const source = await readFile(join(repo,'apps/desktop/scripts/package.mjs'), 'utf8');
  let cursor = -1;
  for (const step of ['await createRuntimeDependencyCheck(root)', 'dependencies.verify(runtime)',
    'await normalizeRuntimeLinks(runtime)', 'await packager(', 'await cp(runtime,destination,',
    'dependencies.verify(destination)', 'await normalizeRuntimeLinks(destination)',
    'await sealDevelopmentResources(', 'await verifyPackagedApplication(root,',
    'dependencies.verify(packagedRuntime)', 'await dependencies.record(', '.desktop/latest-package.txt']) {
    const offset = source.indexOf(step, cursor + 1);
    assert(offset > cursor, 'Expected packaging step ' + step);
    cursor = offset;
  }
});
