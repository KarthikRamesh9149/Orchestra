import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {buildDesktop} from '../apps/desktop/scripts/build.mjs';
import {compareApplicationFiles, ignoreDesktopInput, verifyPackagedApplication} from '../apps/desktop/scripts/verify-application.mjs';
import {NOTICE_MANIFEST, NOTICE_TEXT, sha256} from '../scripts/desktop/build-notices.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const asar = await import(pathToFileURL(require.resolve('@electron/asar')).href);
const entrypoints = ['main.cjs','preload.cjs','shared-preload.cjs'];
const migration = 'migrations/0001_init/migration.sql';

async function put(path, bytes) {
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path, bytes);
}

async function emit(dir, files, stale) {
  const outputs = [];
  for (const path of files) {
    const content = (path === stale ? 'old' : 'current') + ' ' + path;
    await put(join(dir, path), content);
    outputs.push({path, sha256:sha256(content), bytes:Buffer.byteLength(content)});
  }
  // A stale release accompanied by its matching notice manifest is still stale.
  await put(join(dir, NOTICE_MANIFEST), JSON.stringify({formatVersion:1, outputs}));
  await put(join(dir, NOTICE_TEXT), 'Notices');
}

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-application-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const fresh = join(root, 'fresh'), shell = join(root, 'shell'), resources = join(root, 'Resources');
  const archive = join(resources, 'app.asar'), ui = join(resources, 'runtime/ui');
  const prisma = join(resources, 'runtime/backend/prisma');
  const metadata = {name:'fixture', version:'1.2.3', main:'dist/main.cjs', type:'module'};
  await put(join(root, 'apps/desktop/package.json'), JSON.stringify({...metadata,
    private:true, scripts:{build:'build'}, devDependencies:{esbuild:'fixture'}}));
  await put(join(shell, 'package.json'), JSON.stringify(metadata, null, 2) + '\n');
  await emit(join(fresh, 'desktop'), entrypoints);
  await cp(join(fresh, 'desktop'), join(shell, 'dist'), {recursive:true});
  await emit(join(fresh, 'ui'), ['index.html', 'assets/index.js', 'assets/styles.css']);
  await cp(join(fresh, 'ui'), ui, {recursive:true});
  await put(join(root, 'prisma/schema.prisma'), 'schema');
  await put(join(root, 'prisma', migration), 'SELECT 1;');
  await cp(join(root, 'prisma'), prisma, {recursive:true});
  const repack = async (options = {}) => {
    await rm(archive, {force:true});
    await asar.createPackageWithOptions(shell, archive, options);
  };
  await repack();
  return {root, fresh, shell, resources, ui, prisma, repack, verify:() => compareApplicationFiles(root, resources, fresh)};
}

test('sealed application checks all shell, renderer and migration outputs against independent inputs', async t => {
  const {verify} = await fixture(t);
  const result = await verify();
  assert.deepEqual(Object.values(result).map(part => part.files), [6, 5, 2]);
  for (const part of Object.values(result)) assert.match(part.sha256, /^[0-9a-f]{64}$/);
});

test('stale shell and either preload fail even with a matching old notice manifest', async t => {
  const {verify, shell, repack} = await fixture(t);
  for (const name of entrypoints) {
    await emit(join(shell, 'dist'), entrypoints, name);
    await repack();
    await assert.rejects(verify(), /Packaged desktop/);
  }
});

test('real esbuild and Vite rebuilds catch source-only changes without overwriting the staged inputs', async t => {
  const {root, shell, resources, ui, repack} = await fixture(t);
  const desktop = join(root, 'apps/desktop'), web = join(root, 'apps/beta-web');
  for (const name of ['main', 'preload', 'shared-preload'])
    await put(join(desktop, 'src', name + '.ts'), 'console.log(' + JSON.stringify(name) + ');');
  await buildDesktop(desktop, join(shell, 'dist'));
  await repack();

  // Only the CLI file is linked. Bundler scratch directories stay private to
  // the tiny temporary web project. No Electron binary or database is needed.
  const cli = join(web, 'node_modules/vite/bin/vite.js');
  await mkdir(dirname(cli), {recursive:true});
  await symlink(fileURLToPath(new URL('../apps/beta-web/node_modules/vite/bin/vite.js', import.meta.url)), cli);
  await put(join(web, 'index.html'), '<script type="module" src="/src.js"></script>');
  await put(join(web, 'src.js'), 'console.log("current");');
  const notices = new URL('../scripts/desktop/build-notices.mjs', import.meta.url).href;
  await put(join(web, 'vite.config.mjs'),
    'import {createViteNoticePlugin} from ' + JSON.stringify(notices) + ';\n' +
    'export default {plugins:[createViteNoticePlugin({root:' + JSON.stringify(root) + '})]};\n');
  await promisify(execFile)(process.execPath, [cli, 'build'], {cwd:web});
  await rm(ui, {recursive:true});
  await cp(join(web, 'dist'), ui, {recursive:true});
  const check = () => verifyPackagedApplication(root, resources);
  assert.equal((await check()).desktop.files, 6);
  const next = join(desktop, 'src/shared-preload.ts');
  await put(next, 'console.log("changed");');
  await assert.rejects(check(), /Packaged desktop/);
  await put(next, 'console.log("shared-preload");');
  await put(join(web, 'src.js'), 'console.log("changed");');
  await assert.rejects(check(), /Packaged renderer/);
  assert.deepEqual(await readFile(join(ui, NOTICE_MANIFEST)), await readFile(join(web, 'dist', NOTICE_MANIFEST)));
});

test('changed entrypoint, unpacked code, missing or extra ASAR files are rejected', async t => {
  const {verify, shell, repack} = await fixture(t);
  await repack({unpack:'**/preload.cjs'});
  await assert.rejects(verify(), /Invalid desktop archive entry/);
  await put(join(shell, 'dist/obsolete.cjs'), 'obsolete');
  await repack();
  await assert.rejects(verify(), /Unexpected desktop archive entry/);
  await rm(join(shell, 'dist/obsolete.cjs'));
  await rm(join(shell, 'dist/shared-preload.cjs'));
  await repack();
  await assert.rejects(verify(), /Packaged desktop/);
  await put(join(shell, 'dist/shared-preload.cjs'), 'current shared-preload.cjs');
  const metadata = await readFile(join(shell, 'package.json'), 'utf8');
  await put(join(shell, 'package.json'), metadata.replace('main.cjs', 'shared-preload.cjs'));
  await repack();
  await assert.rejects(verify(), /Packaged desktop.*package.json/);
});

test('renderer closed inventory rejects stale pairs, extras, missing files and links', async t => {
  const {verify, ui, fresh} = await fixture(t);
  await emit(ui, ['index.html', 'assets/index.js', 'assets/styles.css'], 'assets/index.js');
  await assert.rejects(verify(), /Packaged renderer/);
  await cp(join(fresh, 'ui'), ui, {recursive:true});
  await put(join(ui, 'stray.txt'), 'obsolete');
  await assert.rejects(verify(), /Packaged renderer.*stray/);
  await rm(join(ui, 'stray.txt'));
  await rm(join(ui, 'assets/styles.css'));
  await assert.rejects(verify(), /Packaged renderer.*styles/);
  await symlink(join(fresh, 'ui/assets/styles.css'), join(ui, 'assets/styles.css'));
  await assert.rejects(verify(), /unlinked/);
});

test('schema, migration bytes, empty directories and redirected Prisma roots fail closed', async t => {
  const {verify, root, prisma} = await fixture(t);
  await put(join(prisma, migration), 'SELECT 2;');
  await assert.rejects(verify(), /Packaged Prisma.*migration.sql/);
  await put(join(prisma, migration), 'SELECT 1;');
  await put(join(prisma, 'schema.prisma'), 'changed');
  await assert.rejects(verify(), /Packaged Prisma.*schema.prisma/);
  await put(join(prisma, 'schema.prisma'), 'schema');
  await mkdir(join(prisma, 'migrations/0002_orphan'));
  await assert.rejects(verify(), /Empty application directory/);
  await rm(prisma, {recursive:true});
  await symlink(join(root, 'prisma'), prisma);
  await assert.rejects(verify(), /unlinked/);
});

test('only desktop payload inputs enter the archive and final comparison precedes pointer promotion', async () => {
  for (const path of ['/', '/package.json', '/dist', '/dist/preload.cjs'])
    assert.equal(ignoreDesktopInput.test(path), false, path);
  for (const path of ['/src/main.ts', '/.env', '/node_modules', '/scripts', '/dist-old', '/package.json.bak'])
    assert.equal(ignoreDesktopInput.test(path), true, path);
  const source = await readFile(new URL('../apps/desktop/scripts/package.mjs', import.meta.url), 'utf8');
  const check = source.indexOf('await verifyPackagedApplication(root,');
  assert.ok(check > source.indexOf('await sealDevelopmentResources(') && check < source.indexOf('.desktop/latest-package.txt'));
  assert.match(source, /ignore:\[ignoreDesktopInput\]/);
});
