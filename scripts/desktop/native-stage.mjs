import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {cp, lstat, mkdir, open, readdir, readlink, realpath} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {inspectPostgresTree} from '../../apps/desktop/src/integrity.ts';
import {assertNativePostgresDistribution} from './native-distribution.mjs';
import {assertNativeBuildPins} from './native-pins.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => new Error('Unsafe or changed native build input. Rebuild with build-native-mac.mjs.');

async function confinedDirectory(path) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== resolve(path)) throw invalid();
}

async function readRegular(path, limit, hardLinks = false) {
  const before = await lstat(path, {bigint: true});
  if (!before.isFile() || before.size > limit || (!hardLinks && before.nlink !== 1n) ||
      await realpath(path) !== path) throw invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = stat => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.ctimeNs === before.ctimeNs && stat.nlink === before.nlink;
    if (!same(await handle.stat({bigint: true}))) throw invalid();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    if (!same(await handle.stat({bigint: true})) || !same(await lstat(path, {bigint: true}))) throw invalid();
    return {bytes, stat: before};
  } finally { await handle.close(); }
}

// The bundled verifier owns the executable layout, path and literal alias rules.
// The install additionally contains hard-linked time zones which fs.cp expands
// into independent regular files. Bind their names and bytes, not inode numbers.
export async function inventoryNativeInstall(pg) {
  await confinedDirectory(pg);
  await inspectPostgresTree(pg);
  await assertNativePostgresDistribution(pg);
  const entries = [], hardLinks = new Map();
  async function visit(directory, prefix) {
    await confinedDirectory(directory);
    const names = (await readdir(directory)).sort();
    if (!names.length) throw invalid();
    for (const name of names) {
      const file = join(directory, name), path = prefix + name;
      const type = await lstat(file);
      if (type.isDirectory()) {
        await visit(file, path + '/');
      } else if (type.isSymbolicLink()) {
        entries.push({path, target: await readlink(file)});
      } else {
        const {bytes, stat} = await readRegular(file, 256 * 1024 * 1024, path.startsWith('share/timezone/'));
        if (stat.nlink > 1n) {
          const id = stat.dev + ':' + stat.ino;
          hardLinks.set(id, (hardLinks.get(id) ?? Number(stat.nlink)) - 1);
        }
        entries.push({path, mode: Number(stat.mode & 0o7777n), sha256: sha256(bytes)});
      }
    }
  }
  await visit(pg, '');
  if ([...hardLinks.values()].some(remaining => remaining !== 0)) throw invalid();
  return entries;
}

async function verifyInstall(pg, inventory) {
  if (!isDeepStrictEqual(await inventoryNativeInstall(pg), inventory)) {
    throw new Error('Native install differs from the pre-relocation build inventory. Rebuild with build-native-mac.mjs.');
  }
}

export async function verifyNativeBuild(native) {
  await confinedDirectory(native);
  if (!isDeepStrictEqual((await readdir(native)).sort(), ['build-provenance.json', 'pgsql'])) throw invalid();
  const {bytes} = await readRegular(join(native, 'build-provenance.json'), 4 * 1024 * 1024);
  const provenance = JSON.parse(bytes);
  assertNativeBuildPins(provenance);
  await verifyInstall(join(native, 'pgsql'), provenance.inventory);
  return {buildProvenanceSha256: sha256(bytes), inventory: provenance.inventory};
}

// The caller owns a fresh private runtime directory. Validate both sides of the
// copy before any relocation tool can see a file, including on a second prepare.
export async function copyNativeInstall(native, runtime) {
  const {buildProvenanceSha256, inventory} = await verifyNativeBuild(native);
  await confinedDirectory(runtime);
  await mkdir(join(runtime, 'native'));
  const pg = join(runtime, 'native/pgsql');
  await cp(join(native, 'pgsql'), pg, {recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true});
  await verifyInstall(pg, inventory);
  return {pg, buildProvenanceSha256};
}
