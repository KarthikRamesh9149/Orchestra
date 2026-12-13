import { randomBytes } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginProvision, clusterIdentity, finishProvision, provisionJournal, resumeProvision, verifyProvision
} from '../src/desktop/first-provision.js';

const roots: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'orchestra-first-install-'));
  roots.push(path);
  return path;
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('first-install provenance', () => {
  it('accepts a single native system identifier without rounding or guessing', () => {
    const line = 'Database system identifier:           7912345678901234567';
    expect(clusterIdentity('Control version: 1700\n' + line + '\n')).toBe('7912345678901234567');
    for (const invalid of ['', line + '\n' + line, line + 'x', 'Database system identifier: 0']) {
      expect(() => clusterIdentity(invalid)).toThrow();
    }
  });

  it('keeps an exclusive, vault- and cluster-bound proof across promotion, then consumes it', async () => {
    const root = await directory(), staged = join(root, 'postgres.pending'), cluster = join(root, 'postgres');
    const key = randomBytes(32).toString('hex');
    await mkdir(staged, { mode: 0o700 });
    await beginProvision(staged, key, '1123');
    await expect(beginProvision(staged, key, '2123')).rejects.toMatchObject({ code: 'EEXIST' });
    await rename(staged, cluster);
    const proof = join(cluster, provisionJournal);
    const original = await readFile(proof);
    await expect(verifyProvision(cluster, key, '2123')).rejects.toThrow();
    await expect(verifyProvision(cluster, 'different', '1123')).rejects.toThrow();
    expect(await readFile(proof)).toEqual(original);
    await verifyProvision(cluster, key, '1123');
    await finishProvision(cluster);
    await expect(verifyProvision(cluster, key, '1123')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects world-readable, hard-linked and symlinked journals', async () => {
    const root = await directory(), proof = join(root, provisionJournal), copy = join(root, 'copy');
    await beginProvision(root, 'synthetic', '1234');
    await chmod(proof, 0o644);
    await expect(verifyProvision(root, 'synthetic', '1234')).rejects.toThrow();
    await chmod(proof, 0o600);
    await link(proof, copy);
    await expect(verifyProvision(root, 'synthetic', '1234')).rejects.toThrow();
    await unlink(proof);
    await symlink(copy, proof);
    await expect(verifyProvision(root, 'synthetic', '1234')).rejects.toThrow();
  });
});

describe('recovery of an authenticated unenrolled cluster', () => {
  it.each([
    ['blank', '', true], ['ledger', '[]', true], ['populated', '', false],
    ['ledger', '[{"applied":false}]', false], ['ledger', 'null', false]
  ] as const)('allows only pristine states, %s %s', async (state, ledger, fresh) => {
    const sql = vi.fn(async (_statement: string): Promise<string> => ledger).mockResolvedValueOnce('present').mockResolvedValueOnce(state);
    expect(await resumeProvision(sql)).toBe(fresh);
    expect(sql.mock.calls.every(([query]) => query.trim().startsWith('SELECT'))).toBe(true);
  });

  it('never converts unexpected state or a read failure into creation authority', async () => {
    for (const response of ['used', '', 'unexpected']) {
      const sql = vi.fn(async () => response);
      await expect(resumeProvision(sql)).rejects.toThrow();
      expect(sql).toHaveBeenCalledOnce();
    }
    const unavailable = vi.fn(async () => { throw new Error('unavailable'); });
    await expect(resumeProvision(unavailable)).rejects.toThrow('unavailable');
    expect(unavailable).toHaveBeenCalledOnce();
  });
});
