import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { macNativeCodePaths } from '../apps/desktop/src/integrity.js';

export const vectorPath = 'native/pgsql/lib/vector.dylib';
export const pqLink = 'native/pgsql/lib/libpq.dylib';
export const nativeLinks = [
  { path: 'native/pgsql/lib/libecpg.dylib', target: 'libecpg.6.dylib' },
  { path: 'native/pgsql/lib/libecpg_compat.dylib', target: 'libecpg_compat.3.dylib' },
  { path: 'native/pgsql/lib/libpgtypes.dylib', target: 'libpgtypes.3.dylib' },
  { path: pqLink, target: 'libpq.5.dylib' },
];

export async function nativeFixture(root: string, vector = Buffer.from('synthetic vector')) {
  const files = [];
  for (const path of [...macNativeCodePaths, 'native/node/LICENSE', 'native/pgsql/share/postgres.bki']) {
    const bytes = path === vectorPath ? vector : Buffer.from('synthetic ' + path);
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), bytes, { mode: path.includes('/bin/') ? 0o755 : 0o644 });
    files.push({ path, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  for (const { path, target } of nativeLinks) await symlink(target, join(root, path));
  return { platform: 'darwin-arm64', files };
}
