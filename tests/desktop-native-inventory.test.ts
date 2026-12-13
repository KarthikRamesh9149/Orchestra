import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeRuntimeLinks } from '../apps/desktop/scripts/runtime-links.mjs';
import { createNativeInventory, inspectPostgresTree, verifyNativeBundle } from '../apps/desktop/src/integrity.js';
import { nativeFixture, nativeLinks, pqLink } from './desktop-native-fixture.js';

const data = 'native/pgsql/share/postgres.bki';
const library = 'native/pgsql/lib/libpqwalreceiver.dylib';
const manifestPath = 'native-manifest.json';
const mac = process.platform === 'darwin' && process.arch === 'arm64';
let root: string;
let fixture: Awaited<ReturnType<typeof nativeFixture>>;
function path(relative: string) { return join(root, relative); }
function save(extra: object = {}) {
  return writeFile(path(manifestPath), JSON.stringify({ ...fixture, inventoryVersion: 2, links: nativeLinks, ...extra }));
}

describe.skipIf(process.platform === 'win32')('pinned Mac native tree', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orchestra-native-tree-'));
    fixture = await nativeFixture(root);
    await save();
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('records all regular files and literal linker targets and accepts the source layout', async () => {
    const inventory = await createNativeInventory(root);
    expect(inventory.inventoryVersion).toBe(2);
    expect(inventory.links).toEqual(nativeLinks);
    expect(inventory.files).toEqual([...fixture.files].sort((a, b) => a.path < b.path ? -1 : 1));
    expect(inventory.files).toHaveLength(98);
    expect(await inspectPostgresTree(path('native/pgsql'))).toHaveLength(95);
    await save(inventory);
    await normalizeRuntimeLinks(root);
    for (const link of nativeLinks) expect(await readlink(path(link.path))).toBe(link.target);
    if (mac) await expect(verifyNativeBundle(root)).resolves.toBeUndefined();
    else await expect(verifyNativeBundle(root)).rejects.toThrow('Wrong native runtime target');
  });

  it.each(['vector.dylib', 'libecpg.dylib', '../lib/libpq.5.dylib', './libpq.5.dylib', 'absolute', 'missing'])(
    'refuses a changed or missing linker alias (%s) even in a legacy manifest', async target => {
      await unlink(path(pqLink));
      if (target !== 'missing') await symlink(target === 'absolute' ? path('native/pgsql/lib/libpq.5.dylib') : target, path(pqLink));
      await expect(inspectPostgresTree(path('native/pgsql'))).rejects.toThrow('aliases');
      await expect(createNativeInventory(root)).rejects.toThrow('aliases');
      if (!mac) return;
      await expect(verifyNativeBundle(root)).rejects.toThrow('aliases');
      await writeFile(path(manifestPath), JSON.stringify(fixture));
      await expect(verifyNativeBundle(root)).rejects.toThrow('aliases');
    });

  it('rejects extra symlinks and regular files in place of library aliases', async () => {
    const extra = path('native/pgsql/lib/extra.dylib');
    await symlink('libpq.5.dylib', extra);
    await expect(createNativeInventory(root)).rejects.toThrow('aliases');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('aliases');
    await unlink(extra);
    await unlink(path(pqLink));
    await writeFile(path(pqLink), 'copied library');
    await expect(createNativeInventory(root)).rejects.toThrow('Unexpected native file');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('Unexpected native file');
  });

  it('rejects an omitted library even when removed from the manifest and disk together', async () => {
    await unlink(path(library));
    await save({ files: fixture.files.filter(entry => entry.path !== library) });
    await expect(inspectPostgresTree(path('native/pgsql'))).rejects.toThrow('Missing native executable or library');
    await expect(createNativeInventory(root)).rejects.toThrow('Missing native executable or library');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('Missing native executable or library');
  });

  it('rejects an extra library even when a new manifest also includes it', async () => {
    const injected = 'native/pgsql/lib/extra.dylib';
    const original = fixture.files.find(item => item.path === library)!;
    await writeFile(path(injected), 'synthetic ' + library);
    await save({ files: [...fixture.files, { path: injected, sha256: original.sha256 }] });
    await expect(inspectPostgresTree(path('native/pgsql'))).rejects.toThrow('Unexpected native executable or library');
    await expect(createNativeInventory(root)).rejects.toThrow('Unexpected native executable or library');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('Unexpected native executable or library');
  });

  it('rejects symlinked directory roots and hard-linked relocation inputs', async () => {
    await link(path(library), path('sibling-copy'));
    await expect(inspectPostgresTree(path('native/pgsql'))).rejects.toThrow('relocation input');
    await expect(createNativeInventory(root)).rejects.toThrow('Invalid native file');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native file');
    await unlink(path('sibling-copy'));
    await rename(path('native'), path('real-native'));
    await symlink('real-native', path('native'));
    await expect(createNativeInventory(root)).rejects.toThrow('Invalid native directory');
    if (mac) await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native directory');
  });

  describe.skipIf(!mac)('live Mac verification', () => {
    it('rejects unlisted regular files, empty directories, and missing data', async () => {
      await writeFile(path('native/extra.txt'), 'extra');
      await expect(verifyNativeBundle(root)).rejects.toThrow('Unexpected native file');
      await unlink(path('native/extra.txt'));
      await mkdir(path('native/empty'));
      await expect(verifyNativeBundle(root)).rejects.toThrow('empty native directory');
      await rm(path('native/empty'), { recursive: true });
      await unlink(path(data));
      await expect(verifyNativeBundle(root)).rejects.toThrow(/empty native directory|Missing native inventory/);
    });

    it('refuses missing, duplicate or changed manifest link records and unknown versions', async () => {
      for (const change of [
        { inventoryVersion: 1 }, { inventoryVersion: undefined }, { links: undefined },
        { links: nativeLinks.slice(1) }, { links: [...nativeLinks, nativeLinks[0]] },
        { links: nativeLinks.map(item => item.path === pqLink ? { ...item, target: 'vector.dylib' } : item) },
      ]) {
        await save(change);
        await expect(verifyNativeBundle(root)).rejects.toThrow();
      }
    });

    it('rejects executable data and a non-executable Node binary', async () => {
      await chmod(path(data), 0o755);
      await expect(verifyNativeBundle(root)).rejects.toThrow('permissions');
      await chmod(path(data), 0o644);
      await chmod(path('native/node/bin/node'), 0o644);
      await expect(verifyNativeBundle(root)).rejects.toThrow('permissions');
    });

    it('rejects linked manifests and named pipes without blocking a reader', async () => {
      await rename(path(manifestPath), path('other-manifest'));
      await symlink('other-manifest', path(manifestPath));
      await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native file');
      await unlink(path(manifestPath));
      await link(path('other-manifest'), path(manifestPath));
      await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native file');
      await unlink(path(manifestPath));
      execFileSync('/usr/bin/mkfifo', [path(manifestPath)]);
      await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native file');
      await unlink(path(manifestPath));
      await rename(path('other-manifest'), path(manifestPath));
      await unlink(path(data));
      execFileSync('/usr/bin/mkfifo', [path(data)]);
      await expect(verifyNativeBundle(root)).rejects.toThrow('Invalid native file type');
    });
  });
});
