import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {electronPackageOptions, electronPin, inspectPackagedElectron, meetsEmbeddedNodeBaseline} from '../scripts/desktop/electron-security.mjs';
import {nativeVersions} from '../scripts/desktop/native-pins.mjs';

const target = {platform: 'darwin', arch: 'arm64', electronVersion: electronPin.version};
const load = async path => JSON.parse(await readFile(new URL('../apps/desktop/' + path, import.meta.url), 'utf8'));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'orchestra-electron-input-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

test('Electron download pin matches the reviewed target, npm lock and published package checksums', async () => {
  const manifest = await load('package.json'), lock = await load('package-lock.json');
  const checksums = await load('node_modules/electron/checksums.json');
  assert.equal(manifest.devDependencies.electron, electronPin.version);
  assert.equal(lock.packages['node_modules/electron'].version, electronPin.version);
  const name = 'electron-v' + electronPin.version + '-darwin-arm64.zip';
  const options = electronPackageOptions(target);
  assert.deepEqual(options.download, {checksums: {[name]: checksums[name]}});
  assert.match(checksums[name], /^[a-f0-9]{64}$/);
  for (const change of [{platform: 'linux'}, {arch: 'x64'}, {electronVersion: '44.12.3'}]) {
    assert.throws(() => electronPackageOptions({...target, ...change}), /Unreviewed Electron/);
  }
});

test('extraction refuses stale versions, altered framework bytes and linked inputs before packaging', async t => {
  const buildPath = await fixture(t);
  const [verify] = electronPackageOptions(target).afterExtract;
  const framework = join(buildPath, 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework');
  await mkdir(dirname(framework), {recursive: true});
  await writeFile(join(buildPath, 'version'), '0.0.0');
  await assert.rejects(verify({...target, buildPath}), /Unexpected Electron version/);
  await writeFile(join(buildPath, 'version'), electronPin.version);
  await writeFile(framework, 'unreviewed bytes');
  await assert.rejects(verify({...target, buildPath}), /framework digest/);
  await rm(framework);
  await symlink(join(buildPath, 'version'), framework);
  await assert.rejects(verify({...target, buildPath}), /confined regular file/);
});

test('the separate standalone Node version cannot clear the embedded Node release check', () => {
  assert.equal(meetsEmbeddedNodeBaseline(nativeVersions.node), true);
  assert.equal(meetsEmbeddedNodeBaseline(electronPin.embeddedNode), false);
  for (const version of ['24.24.0', '24.24.1', '24.25.0']) assert.equal(meetsEmbeddedNodeBaseline(version), true);
  for (const version of ['24.23.99', '24.24.0-rc.1', '24.25.0-rc.1', '25.0.0', '24', '', undefined]) {
    assert.equal(meetsEmbeddedNodeBaseline(version), false);
  }
});

test('package inspection rejects substituted version evidence and ambiguous application roots', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'stale'), electronPin.version);
  await symlink(join(root, 'stale'), join(root, 'version'));
  await assert.rejects(inspectPackagedElectron(root), /confined regular file/);
  await rm(join(root, 'version'));
  await writeFile(join(root, 'version'), '44.11.5');
  await assert.rejects(inspectPackagedElectron(root), /Unexpected Electron version/);
  await writeFile(join(root, 'version'), electronPin.version);
  await mkdir(join(root, 'A.app'));
  await mkdir(join(root, 'B.app'));
  await assert.rejects(inspectPackagedElectron(root), /Expected one packaged Mac application/);
});
