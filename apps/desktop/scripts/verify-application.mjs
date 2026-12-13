import {execFile} from 'node:child_process';
import {lstat, mkdtemp, readFile, readdir, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import * as asar from '@electron/asar';
import {defaultSanitizePackageJson} from '@electron/packager';
import {NOTICE_MANIFEST, NOTICE_TEXT, sha256} from '../../../scripts/desktop/build-notices.mjs';
import {buildDesktop} from './build.mjs';

// Electron Packager supplies paths relative to the desktop directory with a
// leading slash. The icon is installed separately by the Mac packager.
export const ignoreDesktopInput = /^\/(?!$|package\.json$|dist(?:\/|$))/;
const shellFiles = ['main.cjs', 'preload.cjs', 'shared-preload.cjs', NOTICE_MANIFEST, NOTICE_TEXT];

async function checkPath(path, directory = false) {
  const stat = await lstat(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || await realpath(path) !== resolve(path))
    throw new Error('Expected an unlinked application input at ' + path);
}

async function inventory(dir, prefix = '', files = new Map()) {
  await checkPath(dir, true);
  const entries = await readdir(dir, {withFileTypes:true});
  if (!entries.length) throw new Error('Empty application directory at ' + dir);
  for (const entry of entries) {
    const path = join(dir, entry.name), name = prefix + entry.name;
    if (entry.isDirectory()) await inventory(path, name + '/', files);
    else {
      await checkPath(path);
      files.set(name, sha256(await readFile(path)));
    }
  }
  return files;
}

function compare(label, expected, actual) {
  for (const name of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(name) !== actual.get(name))
      throw new Error('Packaged ' + label + ' differs from candidate at ' + name);
  }
  const manifest = [...actual.keys()].sort().map(name => [name, actual.get(name)]);
  return {files:actual.size, sha256:sha256(JSON.stringify(manifest))};
}

async function readShell(archive, expected) {
  await checkPath(archive);
  // A packager process may already have inspected the archive before sealing.
  asar.uncache(archive);
  const files = new Map();
  for (const item of asar.listPackage(archive)) {
    const name = item.replaceAll('\\','/').replace(/^\//,'');
    if (name !== 'dist' && !expected.has(name)) throw new Error('Unexpected desktop archive entry ' + name);
    const stat = asar.statFile(archive, name, false);
    if (stat.link != null || stat.unpacked || Boolean(stat.files) !== (name === 'dist') || files.has(name))
      throw new Error('Invalid desktop archive entry ' + name);
    if (!stat.files) files.set(name, sha256(asar.extractFile(archive, name)));
  }
  return files;
}

// Never trust the package's own list of outputs. Even a stale bundle with
// perfectly consistent notices has to match a separate build of this source.
export async function compareApplicationFiles(root, resources, fresh) {
  const shell = await inventory(join(fresh, 'desktop'), 'dist/');
  if (shell.size !== shellFiles.length || shellFiles.some(name => !shell.has('dist/' + name)))
    throw new Error('Unexpected fresh desktop output inventory');
  const metadata = join(root, 'apps/desktop/package.json');
  await checkPath(metadata);
  // The locked packager strips development fields and serializes with two
  // spaces and a trailing newline. appVersion is the source version.
  const runtimeMetadata = defaultSanitizePackageJson(JSON.parse(await readFile(metadata, 'utf8')));
  if (runtimeMetadata.main !== 'dist/main.cjs') throw new Error('Unexpected desktop entry point');
  shell.set('package.json', sha256(JSON.stringify(runtimeMetadata, null, 2) + '\n'));
  const desktop = compare('desktop', shell, await readShell(join(resources, 'app.asar'), shell));

  const ui = await inventory(join(fresh, 'ui'));
  if (['index.html', NOTICE_MANIFEST, NOTICE_TEXT].some(name => !ui.has(name)))
    throw new Error('Incomplete fresh renderer output');
  const renderer = compare('renderer', ui, await inventory(join(resources, 'runtime/ui')));

  const schema = join(root, 'prisma/schema.prisma');
  await checkPath(schema);
  const inputs = await inventory(join(root, 'prisma/migrations'), 'migrations/');
  const migrations = [...inputs.keys()].filter(name => name !== 'migrations/migration_lock.toml');
  if (!migrations.length || migrations.some(name => !/^migrations\/[^/]+\/migration\.sql$/.test(name)))
    throw new Error('Unexpected source migration inventory');
  inputs.set('schema.prisma', sha256(await readFile(schema)));
  const prisma = compare('Prisma', inputs, await inventory(join(resources, 'runtime/backend/prisma')));
  return {desktop, renderer, prisma};
}

export async function verifyPackagedApplication(root, resources) {
  const fresh = await mkdtemp(join(await realpath(tmpdir()), 'orchestra-application-'));
  try {
    await buildDesktop(join(root, 'apps/desktop'), join(fresh, 'desktop'));
    const web = join(root, 'apps/beta-web');
    // The renderer's tsc project has noEmit. Use the same installed Vite CLI,
    // config, plugins and working directory as the production build.
    await promisify(execFile)(process.execPath, [
      join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', join(fresh, 'ui')
    ], {cwd:web, timeout:240000, maxBuffer:4*1024*1024});
    return await compareApplicationFiles(root, resources, fresh);
  } finally {
    await rm(fresh, {recursive:true, force:true});
  }
}
