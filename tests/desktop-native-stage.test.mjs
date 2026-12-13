import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {createNativeInventory, macNativeCodePaths, verifyNativeBundle} from '../apps/desktop/src/integrity.ts';
import {requiredPostgresDistributionFiles} from '../scripts/desktop/native-distribution.mjs';
import {assertNativeBuildPins, assertNativePackagePins, nativeBuildRecipe, nativeSources, nativeVersions, nodeArchiveSha256} from '../scripts/desktop/native-pins.mjs';
import {inventoryNativeInstall, copyNativeInstall, verifyNativeBuild} from '../scripts/desktop/native-stage.mjs';
import {relocateNativeInstall} from '../scripts/desktop/native-relocation.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const root = resolve(import.meta.dirname, '..');
const testInstall = (name, fn) => test(name, {skip: process.platform === 'win32'}, async t => {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'native stage '));
  t.after(() => rm(base, {recursive: true, force: true}));
  const native = join(base, 'install'), pg = join(native, 'pgsql'), runtime = join(base, 'copy');
  const receipt = join(native, 'build-provenance.json');
  await mkdir(runtime);
  const code = macNativeCodePaths.filter(path => path.startsWith('native/pgsql/')).map(path => path.slice('native/pgsql/'.length));
  for (const path of new Set([...code, ...requiredPostgresDistributionFiles, 'include/header.h'])) {
    const file = join(pg, path);
    await mkdir(dirname(file), {recursive: true});
    await writeFile(file, 'synthetic ' + path, {mode: path.startsWith('bin/') ? 0o755 : 0o644});
  }
  await writeFile(join(pg, 'share/postgres.bki'), '# PostgreSQL 17\n');
  await writeFile(join(pg, 'share/extension/vector.control'), "default_version = '" + nativeVersions.pgvector + "'\n");
  for (const name of ['libecpg.6', 'libecpg_compat.3', 'libpgtypes.3', 'libpq.5']) {
    await symlink(name + '.dylib', join(pg, 'lib', name.split('.')[0] + '.dylib'));
  }
  await link(join(pg, 'share/timezone/Etc/UTC'), join(pg, 'share/timezone/UTC'));
  const inventory = await inventoryNativeInstall(pg);
  const {postgres, pgvector, openssl} = nativeVersions;
  const provenance = {platform: 'darwin-arm64', sources: nativeSources, postgres, pgvector, openssl,
    inputPolicy: 'fresh-extraction-no-built-cache', stage: 'native-install-before-relocation', recipe: nativeBuildRecipe(), inventory};
  await writeFile(receipt, JSON.stringify(provenance) + '\n');
  await fn({base, native, pg, runtime, receipt, provenance});
});

test('the reviewed recipe covers the build, wrapper, preparation and all their local module inputs', async () => {
  const inputs = new Set(['scripts/desktop/build-native-mac.mjs', 'scripts/desktop/pg-config-alias.mjs', 'scripts/desktop/prepare-native.mjs']);
  const wanted = [];
  for (const path of inputs) {
    const file = join(root, path), bytes = await readFile(file);
    wanted.push({path, sha256: sha(bytes)});
    for (const [, specifier] of bytes.toString().matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g)) {
      inputs.add(relative(root, resolve(dirname(file), specifier)));
    }
  }
  const order = (a, b) => a.path < b.path ? -1 : 1;
  assert.deepEqual(nativeBuildRecipe().sort(order), wanted.sort(order));
  const builder = await readFile(join(root, 'scripts/desktop/build-native-mac.mjs'), 'utf8');
  assert.match(builder, /nativeBuildRecipe\(\)[\s\S]*createNativeBuildWorkspace\([\s\S]*inventoryNativeInstall\([\s\S]*writeFile\([\s\S]*verifyNativeBuild\(output\)[\s\S]*publishNativeBuild\(/);
  assert.doesNotMatch(builder, /buildDirectory:/);
});

testInstall('receipts reject a wrong stage and missing, extra, repeated, redirected or stale recipe inputs', async ({provenance, native, runtime, receipt}) => {
  const {recipe} = provenance;
  for (const change of [
    {stage: undefined}, {stage: 'native-after-relocation'}, {inputPolicy: 'cached'}, {inventory: []}, {inventory: undefined},
    {recipe: undefined}, {recipe: recipe.slice(1)}, {recipe: [...recipe, recipe[0]]}, {recipe: [recipe[1], ...recipe.slice(1)]},
    {recipe: [{...recipe[0], path: '../not-an-input'}, ...recipe.slice(1)]},
    ...recipe.map((_, i) => ({recipe: recipe.map((pin, j) => i === j ? {...pin, sha256: 'f'.repeat(64)} : pin)})),
  ]) assert.throws(() => assertNativeBuildPins({...provenance, ...change}), /provenance/);
  await writeFile(receipt, JSON.stringify({...provenance, recipe: []}));
  await assert.rejects(copyNativeInstall(native, runtime), /provenance/);
  assert.deepEqual(await readdir(runtime), []);
});

testInstall('changed, added, removed, aliased and permission-changed stage files fail before copying', async ({native, pg, runtime, receipt, provenance}) => {
  const header = join(pg, 'include/header.h'), original = await readFile(header);
  const reject = async () => {
    await assert.rejects(copyNativeInstall(native, runtime));
    assert.deepEqual(await readdir(runtime), []);
  };
  await writeFile(header, Buffer.alloc(original.length, 0x61));
  await reject();
  await unlink(header);
  await reject();
  await writeFile(header, original, {mode: 0o644});
  const originalMode = provenance.inventory.find(item => item.path === 'include/header.h').mode;
  await chmod(header, originalMode ^ 0o040);
  await reject();
  await chmod(header, originalMode);
  await writeFile(join(pg, 'include/new.h'), 'extra');
  await reject();
  await unlink(join(pg, 'include/new.h'));
  const alias = join(pg, 'lib/libpq.dylib');
  await unlink(alias);
  await symlink('./libpq.5.dylib', alias);
  await reject();
  await unlink(alias);
  await symlink('libpq.5.dylib', alias);
  await verifyNativeBuild(native);
  await writeFile(receipt, JSON.stringify({...provenance, inventory: provenance.inventory.slice(1)}));
  await reject();
  await writeFile(receipt, JSON.stringify(provenance));
  await writeFile(join(pg, 'bin/postgres'), 'changed executable');
  await reject();
});

testInstall('linked receipts, linked roots, foreign hard links and unrecorded stage children are refused', async ({native, base, pg, receipt}) => {
  const alias = join(base, 'alias'), alternate = join(base, 'copy.json');
  await symlink(native, alias);
  await assert.rejects(verifyNativeBuild(alias), /Unsafe/);
  await rename(receipt, alternate);
  await symlink(alternate, receipt);
  await assert.rejects(verifyNativeBuild(native), /Unsafe/);
  await unlink(receipt);
  await link(alternate, receipt);
  await assert.rejects(verifyNativeBuild(native), /Unsafe/);
  await unlink(alternate);
  await mkdir(join(native, 'node-stage'));
  await assert.rejects(verifyNativeBuild(native), /Unsafe/);
  await rm(join(native, 'node-stage'), {recursive: true});
  await verifyNativeBuild(native);
  await link(join(pg, 'share/timezone/Etc/UTC'), join(base, 'outside'));
  await assert.rejects(verifyNativeBuild(native), /Unsafe/);
});

// Synthetic load commands cover an executable, a true shared library and a
// PostgreSQL bundle with a .dylib suffix. No native tools or binaries are run.
function simulatedTools(copy, source, ignoreChanges = false) {
  const commands = new Map();
  const execute = (tool, args) => {
    const file = args.at(-1);
    assert(file.startsWith(copy + '/'), 'Only the private copy may be relocated');
    const library = file.endsWith('/libpq.5.dylib');
    if (!commands.has(file)) commands.set(file, [
      ...(library ? [join(source, 'lib/libpq.5.dylib')] : []),
      library ? '/temporary alias/openssl/lib/libssl.3.dylib' : join(source, 'lib/libpq.5.dylib'),
      '/usr/lib/libSystem.B.dylib',
    ]);
    const names = commands.get(file);
    if (tool === '/usr/bin/otool') {
      if (args[0] === '-D') return file + ':\n' + (library ? names[0] + '\n' : '');
      assert.equal(args[0], '-L');
      return file + ':\n' + names.map(name => '\t' + name + ' (compatibility version 1.0.0, current version 1.0.0)\n').join('');
    }
    if (tool === '/usr/bin/install_name_tool') {
      if (ignoreChanges) return;
      if (args[0] === '-id') {
        assert.equal(basename(file), 'libpq.5.dylib');
        names[0] = args[1];
      } else {
        assert.equal(args[0], '-change');
        assert(names.includes(args[1]));
        names[names.indexOf(args[1])] = args[2];
      }
      return;
    }
    assert.equal(tool, '/usr/bin/codesign');
    appendFileSync(file, ' synthetic seal');
  };
  return {commands, execute};
}

testInstall('repeat preparation relocates only private copies and binds the exact original receipt bytes', async ({native, pg, base, runtime, receipt, provenance}) => {
  const before = await readFile(receipt);
  const staged = await copyNativeInstall(native, runtime);
  assert.equal(staged.pg, join(runtime, 'native/pgsql'));
  assert.equal(staged.buildProvenanceSha256, sha(before));
  assert.deepEqual(await inventoryNativeInstall(staged.pg), provenance.inventory);
  const {commands, execute} = simulatedTools(staged.pg, pg);
  await relocateNativeInstall(staged.pg, execute);
  assert.equal(commands.get(join(staged.pg, 'bin/postgres'))[0], '@loader_path/../lib/libpq.5.dylib');
  assert.equal(commands.get(join(staged.pg, 'lib/vector.dylib'))[0], '@loader_path/libpq.5.dylib');
  assert.deepEqual(commands.get(join(staged.pg, 'lib/libpq.5.dylib')), [
    '@loader_path/libpq.5.dylib', '@loader_path/libssl.3.dylib', '/usr/lib/libSystem.B.dylib',
  ]);
  assert.notDeepEqual(await readFile(join(staged.pg, 'bin/postgres')), await readFile(join(pg, 'bin/postgres')));
  assert.deepEqual(await readFile(receipt), before);
  assert.deepEqual((await verifyNativeBuild(native)).inventory, provenance.inventory);
  const another = await mkdtemp(join(base, 'another-'));
  assert.equal((await copyNativeInstall(native, another)).buildProvenanceSha256, sha(before));
  await mkdir(join(runtime, 'native/node/bin'), {recursive: true});
  await writeFile(join(runtime, 'native/node/bin/node'), 'synthetic executable', {mode: 0o755});
  const manifest = {platform: 'darwin-arm64', ...nativeVersions, nodeArchiveSha256, buildProvenanceSha256: sha(before),
    ...await createNativeInventory(runtime)};
  assert.doesNotThrow(() => assertNativePackagePins(manifest, sha(before)));
  assert(!JSON.stringify(manifest).includes(base));
  await writeFile(join(runtime, 'native-manifest.json'), JSON.stringify(manifest));
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    await verifyNativeBundle(runtime);
    await writeFile(join(staged.pg, 'bin/postgres'), 'altered after relocation');
    await assert.rejects(verifyNativeBundle(runtime), /integrity mismatch/);
  } else {
    await assert.rejects(verifyNativeBundle(runtime), /Wrong native runtime target/);
  }
  for (const change of [{buildProvenanceSha256: undefined}, {buildProvenanceSha256: 'bad'}, {nodeArchiveSha256: 'f'.repeat(64)}]) {
    assert.throws(() => assertNativePackagePins({...manifest, ...change}), /runtime does not match/);
  }
  await writeFile(receipt, JSON.stringify(provenance, null, 2));
  const reserialized = await verifyNativeBuild(native);
  assert.throws(() => assertNativePackagePins(manifest, reserialized.buildProvenanceSha256), /runtime does not match/);
});

testInstall('failed inspection or a remaining absolute build-host dependency blocks relocation', async ({native, pg, runtime}) => {
  const staged = await copyNativeInstall(native, runtime);
  await assert.rejects(relocateNativeInstall(staged.pg, () => { throw new Error('inspection failed'); }), /inspection failed/);
  const {execute} = simulatedTools(staged.pg, pg, true);
  await assert.rejects(relocateNativeInstall(staged.pg, execute), /Unresolved native library/);
  await verifyNativeBuild(native);
});
