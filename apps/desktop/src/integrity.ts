import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';

const maximumFiles = 10_000;
const maximumSize = 256 * 1024 * 1024;
const bufferSize = 512 * 1024;
const concurrency = 8;
const nativePath = /^native\/[A-Za-z0-9_./+-]+$/;
const manifestSchema = z.object({
  platform: z.enum(['darwin-arm64', 'win32-x64']),
  inventoryVersion: z.literal(2).optional(),
  links: z.array(z.object({ path: z.string(), target: z.string() }).strict()).max(32).optional(),
  files: z.array(z.object({
    path: z.string().max(1024).regex(nativePath),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(5).max(maximumFiles),
});
type Manifest = z.infer<typeof manifestSchema>;
type NativeEntry = Manifest['files'][number];

// The pinned Mac recipe installs this exact bin/lib tree. A missing library or
// an unexpected loadable object must also fail during preparation, before a new
// manifest could bless the modified layout. Review changes alongside the pins.
export const macNativeCodePaths = Object.freeze([
  'native/node/bin/node',
  ...`clusterdb createdb createuser dropdb dropuser ecpg initdb pg_amcheck pg_archivecleanup
    pg_basebackup pg_checksums pg_combinebackup pg_config pg_controldata pg_createsubscriber
    pg_ctl pg_dump pg_dumpall pg_isready pg_receivewal pg_recvlogical pg_resetwal pg_restore
    pg_rewind pg_test_fsync pg_test_timing pg_upgrade pg_verifybackup pg_waldump pg_walsummary
    pgbench postgres psql reindexdb vacuumdb`.split(/\s+/).map(name => 'native/pgsql/bin/' + name),
  ...`cyrillic_and_mic dict_snowball euc2004_sjis2004 euc_cn_and_mic euc_jp_and_sjis
    euc_kr_and_mic euc_tw_and_big5 latin2_and_win1250 latin_and_mic libcrypto.3 libecpg.6
    libecpg_compat.3 libpgtypes.3 libpq.5 libpqwalreceiver libssl.3 pg_trgm pgcrypto pgoutput
    plpgsql utf8_and_big5 utf8_and_cyrillic utf8_and_euc2004 utf8_and_euc_cn utf8_and_euc_jp
    utf8_and_euc_kr utf8_and_euc_tw utf8_and_gb18030 utf8_and_gbk utf8_and_iso8859
    utf8_and_iso8859_1 utf8_and_johab utf8_and_sjis utf8_and_sjis2004 utf8_and_uhc
    utf8_and_win vector`.split(/\s+/).map(name => 'native/pgsql/lib/' + name + '.dylib'),
  ...`libecpg.a libecpg_compat.a libpgcommon.a libpgcommon_shlib.a libpgfeutils.a
    libpgport.a libpgport_shlib.a libpgtypes.a libpq.a pgxs/config/install-sh pgxs/config/missing
    pgxs/src/Makefile.global pgxs/src/Makefile.port pgxs/src/Makefile.shlib pgxs/src/makefiles/pgxs.mk
    pgxs/src/nls-global.mk pgxs/src/test/isolation/isolationtester pgxs/src/test/isolation/pg_isolation_regress
    pgxs/src/test/regress/pg_regress pkgconfig/libecpg.pc pkgconfig/libecpg_compat.pc
    pkgconfig/libpgtypes.pc pkgconfig/libpq.pc`.split(/\s+/).map(name => 'native/pgsql/lib/' + name),
]);
const macCode = new Set(macNativeCodePaths);
const macLinks = new Map([
  ['native/pgsql/lib/libecpg.dylib', 'libecpg.6.dylib'],
  ['native/pgsql/lib/libecpg_compat.dylib', 'libecpg_compat.3.dylib'],
  ['native/pgsql/lib/libpgtypes.dylib', 'libpgtypes.3.dylib'],
  ['native/pgsql/lib/libpq.dylib', 'libpq.5.dylib'],
]);

function checkPath(path: string) {
  const parts = path.split('/');
  if (!nativePath.test(path) || path.length > 1024 || parts.length > 32 ||
      parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid native inventory path');
}

function checkMacLayout(files: Set<string>, postgresOnly: boolean) {
  for (const path of macCode) {
    if (postgresOnly && !path.startsWith('native/pgsql/')) continue;
    if (!files.has(path)) throw new Error('Missing native executable or library: ' + path);
  }
  for (const path of files) {
    if (!macCode.has(path) && (/^native\/(?:node\/bin|pgsql\/(?:bin|lib))\//.test(path) ||
        /\.(?:dylib|so|node|bundle|a)$/i.test(path))) throw new Error('Unexpected native executable or library: ' + path);
  }
}

function expectedLinks(manifest: Manifest) {
  const approved = manifest.platform === 'darwin-arm64' ? macLinks : new Map<string, string>();
  // The old internal manifest omitted links. The identical, mandatory policy
  // applies to those packages. Never infer allowed links from the live tree.
  if (!manifest.inventoryVersion && !manifest.links) return approved;
  const links = new Map(manifest.links?.map(item => [item.path, item.target]));
  if (!manifest.inventoryVersion || !manifest.links || links.size !== manifest.links.length ||
      links.size !== approved.size || [...approved].some(([path, target]) => links.get(path) !== target)) {
    throw new Error('Invalid native inventory of library aliases');
  }
  return approved;
}

async function scanTree(base: string, prefix: 'native' | 'native/pgsql', approved: Map<string, string>, expected?: Set<string>) {
  const files = new Set<string>();
  const links = new Map<string, string>();
  let directories = 0;
  async function visit(directory: string, relative: string) {
    if (++directories > maximumFiles || !(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new Error('Invalid native directory');
    }
    const entries = await readdir(directory, { withFileTypes: true });
    if (!entries.length) throw new Error('Unexpected empty native directory: ' + relative);
    for (const entry of entries) {
      const path = relative + '/' + entry.name;
      checkPath(path);
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute, path);
      } else if (entry.isSymbolicLink()) {
        const target = approved.get(path);
        // Match the literal sibling name, even when an absolute link or a
        // link chain would currently resolve to the very same regular file.
        if (!target || await readlink(absolute) !== target || await realpath(absolute) !== resolve(directory, target)) {
          throw new Error('Unsafe native library aliases: ' + path);
        }
        links.set(path, target);
      } else if (entry.isFile()) {
        if (files.size >= maximumFiles || approved.has(path) || (expected && !expected.has(path))) {
          throw new Error('Unexpected native file: ' + path);
        }
        files.add(path);
      } else {
        throw new Error('Invalid native file type: ' + path);
      }
    }
  }
  await visit(base, prefix);
  if (links.size !== approved.size) throw new Error('Missing native library aliases');
  if (expected && files.size !== expected.size) throw new Error('Missing native inventory file');
  return files;
}

// Check both the path and the opened descriptor. Never read devices, FIFOs,
// hard links or symbolic links, including in place of the manifest itself.
async function openRegular(file: string, limit: number) {
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('Invalid native file');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || stat.nlink !== 1) {
      throw new Error('Native file changed while opening');
    }
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readManifest(root: string) {
  const { handle, stat } = await openRegular(resolve(root, 'native-manifest.json'), 4 * 1024 * 1024);
  try {
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Native manifest truncated');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error('Native manifest changed while reading');
    return manifestSchema.parse(JSON.parse(bytes.toString('utf8')));
  } finally { await handle.close(); }
}

async function digestFile(root: string, entry: NativeEntry, block: Buffer) {
  const path = resolve(root, entry.path);
  const file = await realpath(path);
  if (!file.startsWith(resolve(root, 'native') + sep) || file !== path) throw new Error('Native path escapes bundle or aliases a file');
  const { handle, stat } = await openRegular(file, maximumSize);
  try {
    if (process.platform === 'darwin' && ((stat.mode & 0o6000) ||
        (macCode.has(entry.path) ? !stat.size : (stat.mode & 0o111)) ||
        (entry.path.includes('/bin/') && !(stat.mode & 0o100)))) {
      throw new Error('Invalid native executable permissions: ' + entry.path);
    }
    // One bounded block per reader, including for the standalone Node binary.
    // Hashing the full executable in one update can block Electron for 100 ms.
    const hash = createHash('sha256');
    let position = 0;
    while (position < stat.size) {
      const length = Math.min(block.length, stat.size - position);
      const { bytesRead } = await handle.read(block, 0, length, position);
      if (!bytesRead) throw new Error('Native file truncated');
      hash.update(block.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1) {
      throw new Error('Native runtime integrity mismatch');
    }
    return hash.digest('hex');
  } finally { await handle.close(); }
}

async function hashFiles(root: string, files: NativeEntry[], creating: boolean) {
  let index = 0;
  let failed = false;
  async function verifyBatch() {
    const block = Buffer.allocUnsafe(bufferSize);
    while (!failed && index < files.length) {
      const entry = files[index++]!;
      try {
        const digest = await digestFile(root, entry, block);
        if (creating) entry.sha256 = digest;
        else if (entry.sha256 !== digest) throw new Error('Native runtime integrity mismatch');
      } catch (error) { failed = true; throw error; }
    }
  }
  // Wait for all open handles to close before propagating the first failure.
  const readers = Array.from({ length: Math.min(concurrency, files.length) }, verifyBatch);
  const results = await Promise.allSettled(readers);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Reject an altered build tree before invoking relocation tools on its files.
export async function inspectPostgresTree(directory: string) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid PostgreSQL build directory');
  const base = await realpath(directory);
  const files = await scanTree(base, 'native/pgsql', macLinks);
  checkMacLayout(files, true);
  const inputs = [];
  for (const path of files) {
    if (!macCode.has(path)) continue;
    const file = resolve(base, path.slice('native/pgsql/'.length));
    // The source distribution shares some time zone data via hard links.
    // Relocation must only modify files private to this install.
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maximumSize) throw new Error('Invalid PostgreSQL relocation input');
    inputs.push(file);
  }
  return inputs;
}

export async function createNativeInventory(root: string) {
  const canonicalRoot = await realpath(root);
  const paths = await scanTree(resolve(canonicalRoot, 'native'), 'native', macLinks);
  checkMacLayout(paths, false);
  const files = [...paths].sort().map(path => ({ path, sha256: '' }));
  await hashFiles(canonicalRoot, files, true);
  return { inventoryVersion: 2 as const, files, links: [...macLinks].map(([path, target]) => ({ path, target })) };
}

// The bundled verifier compares a complete snapshot against the shipped manifest.
// Replacing both the application and manifest is outside this trust boundary.
// Authenticate the entire package separately through signing and distribution checks.
export async function verifyNativeBundle(root: string) {
  const canonicalRoot = await realpath(root);
  const manifest = await readManifest(canonicalRoot);
  if (manifest.platform !== `${process.platform}-${process.arch}`) throw new Error('Wrong native runtime target');
  const seen = new Set<string>();
  for (const entry of manifest.files) {
    checkPath(entry.path);
    if (seen.has(entry.path)) throw new Error('Invalid native inventory');
    seen.add(entry.path);
  }
  if (manifest.platform === 'darwin-arm64') checkMacLayout(seen, false);
  else for (const path of ['native/pgsql/bin/postgres.exe', 'native/pgsql/bin/initdb.exe', 'native/pgsql/bin/psql.exe', 'native/node/node.exe']) {
    if (!seen.has(path)) throw new Error('Missing native executable');
  }
  const links = expectedLinks(manifest);
  const base = resolve(canonicalRoot, 'native');
  await scanTree(base, 'native', links, seen);
  await hashFiles(canonicalRoot, manifest.files, false);
  // Recheck membership and aliases after the parallel readers have finished.
  await scanTree(base, 'native', links, seen);
}
