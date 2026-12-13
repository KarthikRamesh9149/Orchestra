import { afterEach, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { documentDownloadFailure, downloadDocument, downloadPreflight } from '../apps/desktop/src/document-download.js';
import { localHttp } from '../apps/desktop/src/local-http.js';
import type { HostClient } from '../apps/desktop/src/host-client.js';

const roots: string[] = [];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const input = () => ({ projectId: randomUUID(), documentId: randomUUID(), versionId: version });
const host = { credentials: () => ({ port: 12345, bearer: 'synthetic', token: 'synthetic' }) } as HostClient;
const version = randomUUID();
const original = 'synthetic source bytes';
const markdown = '# Synthetic pack';
const preflight = () => ({ projectId: randomUUID(), packId: randomUUID(), bodySha256: hash(markdown) });
const file = (bytes = original, id = version, sha = hash(bytes), grant = hash('grant')) => new Response(bytes, {
  headers: { 'content-type': 'application/pdf', 'x-orchestra-document-version': id,
    'x-orchestra-document-sha256': sha, 'x-orchestra-document-grant': grant }
});
function pack(input: ReturnType<typeof preflight>, extra: Record<string, unknown> = {}) {
  return Response.json({ data: { id: input.packId, projectId: input.projectId, bodyMarkdown: markdown,
    status: 'active', requiresRefresh: false, exportBinding: hash('generation'), ...extra } });
}
async function folder() {
  const root = await mkdtemp(join(tmpdir(), 'orchestra-download-test-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it('requires authorized document IDs and rejects renderer-selected paths', async () => {
  const choose = vi.fn();
  await expect(downloadDocument({ ...input(), path: '/tmp/unsafe' }, host, choose)).rejects.toThrow();
  expect(choose).not.toHaveBeenCalled();
});

it('confirms cancellation without saving or pretending success', async () => {
  const fetch = vi.fn(async () => file());
  vi.stubGlobal('fetch', fetch);
  expect(await downloadDocument(input(), host, async () => undefined)).toEqual({ cancelled: true });
  expect(fetch).toHaveBeenCalledOnce();
});

it('writes exact bytes only to the native-selected destination and refuses symlinks', async () => {
  const root = await folder();
  const destination = join(root, 'original.pdf');
  const fetch = vi.fn(async (url: string) => {
    expect(url).toMatch(new RegExp('/file\\?versionId=' + version + '$'));
    return file();
  });
  vi.stubGlobal('fetch', fetch);
  expect(await downloadDocument(input(), host, async () => destination)).toEqual({ cancelled: false, fileName: 'original.pdf' });
  expect(await readFile(destination, 'utf8')).toBe(original);
  expect(fetch).toHaveBeenCalledTimes(3);
  const outside = join(root, 'preserved');
  await writeFile(outside, 'preserve');
  const link = join(root, 'symlink');
  await symlink(outside, link);
  await expect(downloadDocument(input(), host, async () => link)).rejects.toThrow('regular destination');
  expect(await readFile(outside, 'utf8')).toBe('preserve');
});

it.each(['created after selection', 'edited after selection', 'edited partial', 'confirmed overwrite'])(
  'publishes only the staged bytes and destination the user confirmed (%s)', async reason => {
    const root = await folder();
    const destination = join(root, 'original.pdf');
    if (reason !== 'created after selection') await writeFile(destination, 'old');
    let fetches = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (++fetches === 3) {
        if (reason === 'edited partial') {
          const name = (await readdir(root)).find(entry => entry.startsWith('.orchestra-download-'));
          expect(name).toBeDefined();
          await writeFile(join(root, name!), 'replaced');
        } else if (reason !== 'confirmed overwrite') await writeFile(destination, 'independent change');
      }
      return file();
    }));
    const save = downloadDocument(input(), host, async () => destination);
    if (reason === 'confirmed overwrite') {
      await expect(save).resolves.toEqual({ cancelled: false, fileName: 'original.pdf' });
      expect(await readFile(destination, 'utf8')).toBe(original);
    } else {
      await expect(save).rejects.toThrow();
      expect(await readFile(destination, 'utf8')).toBe(reason === 'edited partial' ? 'old' : 'independent change');
    }
    expect(fetches).toBe(3);
    expect(await readdir(root)).toEqual(['original.pdf']);
  });

it.each(['denied', 'missing identity'])('does not open a save dialog when document authorization is %s', async reason => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: reason === 'denied' ? 403 : 200 })));
  const choose = vi.fn();
  await expect(downloadDocument(input(), host, choose)).rejects.toThrow('unavailable');
  expect(choose).not.toHaveBeenCalled();
});

it.each(['withdrawn', 'version', 'bytes', 'corrupt', 'grant', 'session', 'before rename'])(
  'preserves a destination and cleans up when a delayed original changes (%s)', async reason => {
    const root = await folder();
    const destination = join(root, 'original.pdf');
    await writeFile(destination, 'preserve');
    let bearer = 'synthetic', selected = false;
    const local = { credentials: () => ({ ...host.credentials()!, bearer }) } as HostClient;
    const fetch = vi.fn(async () => {
      if (!selected) return file();
      if (reason === 'version') return file(original, randomUUID());
      if (reason === 'bytes') return file('different');
      if (reason === 'corrupt') return file('corrupt', version, hash(original));
      if (reason === 'grant') return file(original, version, hash(original), hash('new grant'));
      if (reason === 'session') return file();
      if (reason === 'before rename' && (await readdir(root)).length === 1) return file();
      return new Response(null, { status: 403 });
    });
    vi.stubGlobal('fetch', fetch);
    const choose = vi.fn(async () => {
      await Promise.resolve();
      selected = true;
      if (reason === 'session') bearer = 'different';
      return destination;
    });
    await expect(downloadDocument(input(), local, choose)).rejects.toThrow();
    expect(choose).toHaveBeenCalledOnce();
    expect(await readFile(destination, 'utf8')).toBe('preserve');
    expect(await readdir(root)).toEqual(['original.pdf']);
    if (reason === 'before rename') expect(fetch).toHaveBeenCalledTimes(3);
  });

it.each(['historical', 'archived', 'inspection', 'different project', 'renderer digest'])(
  'refuses a %s pack before opening a dialog', async reason => {
    const request = preflight();
    const extra = reason === 'historical' ? { requiresRefresh: true } :
      reason === 'archived' ? { status: 'archived' } :
      reason === 'inspection' ? { exportBinding: undefined, requiresRefresh: undefined } :
      reason === 'different project' ? { projectId: randomUUID() } : { bodyMarkdown: '# Changed' };
    vi.stubGlobal('fetch', vi.fn(async () => pack(request, extra)));
    const choose = vi.fn();
    await expect(downloadPreflight(request, host, choose)).rejects.toThrow('unavailable');
    expect(choose).not.toHaveBeenCalled();
  });

it.each(['withdrawn', 'refreshed', 'content', 'historical', 'before rename', 'cancelled', 'unchanged'])(
  'rechecks the exact export-authorized pack after native selection (%s)', async reason => {
    const root = await folder();
    const destination = join(root, 'selected.md');
    const request = preflight();
    let selected = false;
    const fetch = vi.fn(async (url: string) => {
      expect(url).toMatch(/\/agent-context-packs\/[a-f0-9-]+\?purpose=export$/);
      if (!selected || reason === 'unchanged') return pack(request);
      if (reason === 'refreshed') return pack(request, { exportBinding: hash('new generation') });
      if (reason === 'historical') return pack(request, { requiresRefresh: true });
      if (reason === 'content') return pack(request, { bodyMarkdown: '# Different' });
      if (reason === 'before rename' && !(await readdir(root)).length) return pack(request);
      return new Response(null, { status: 403 });
    });
    vi.stubGlobal('fetch', fetch);
    const choose = vi.fn(async () => {
      await Promise.resolve();
      selected = true;
      return reason === 'cancelled' ? undefined : destination;
    });
    const save = downloadPreflight(request, host, choose);
    if (reason === 'unchanged') {
      await expect(save).resolves.toEqual({ cancelled: false, fileName: 'selected.md' });
      expect(await readFile(destination, 'utf8')).toBe(
        `# Orchestra Agent Preflight\n\nProject ID: ${request.projectId}\nContext pack ID: ${request.packId}\n\n${markdown}`);
      expect(fetch).toHaveBeenCalledTimes(3);
    } else {
      if (reason === 'cancelled') {
        await expect(save).resolves.toEqual({ cancelled: true });
        expect(fetch).toHaveBeenCalledOnce();
      } else await expect(save).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
      if (reason === 'before rename') expect(fetch).toHaveBeenCalledTimes(3);
    }
    expect(choose).toHaveBeenCalledOnce();
  });


it('does not forward native original bindings to renderer requests', async () => {
  const { projectId, documentId } = input();
  vi.stubGlobal('fetch', vi.fn(async () => file()));
  const response = await localHttp(new Request(
    `orchestra://app/v1/projects/${projectId}/documents/${documentId}/file`), host);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(original);
  for (const name of ['version', 'sha256', 'grant'])
    expect(response.headers.has('x-orchestra-document-' + name)).toBe(false);
});

it('requires an exact digest and rejects any renderer-supplied content before fetching', async () => {
  const fetch = vi.fn();
  const select = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const extra of [{ bodySha256: undefined }, { bodySha256: 'bad' }, { bodyMarkdown: markdown }]) {
    await expect(downloadPreflight({ ...preflight(), ...extra }, host, select)).rejects.toThrow();
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
});

it.each(['absent', 'invalid', 'replaced', 'interrupted', 'denied'])(
  'fails closed without opening a chooser for a %s displayed version', async reason => {
    const request = { ...input(), versionId: reason === 'absent' ? undefined : reason === 'invalid' ? 'bad' : version };
    const fetch = vi.fn(async () => {
      if (reason === 'interrupted') throw new Error('private transport detail');
      if (reason === 'denied') return new Response(null, {status: 403});
      return file(original, randomUUID()); // Same bytes, different revision
    });
    vi.stubGlobal('fetch', fetch);
    const choose = vi.fn();
    const result = await downloadDocument(request, host, choose).catch(documentDownloadFailure);
    expect(result).toMatchObject({ ok: false, error: { code: 'source_access_changed' } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(choose).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(reason === 'absent' || reason === 'invalid' ? 0 : 1);
  });

it('distinguishes a local destination error from unverifiable remote bytes', async () => {
  const root = await folder();
  const destination = join(root, 'original.pdf');
  const fetch = vi.fn(async () => file());
  vi.stubGlobal('fetch', fetch);
  const disk = await downloadDocument(input(), host, async () => root).catch(documentDownloadFailure);
  expect(disk).toMatchObject({ ok: false, error: { code: 'download_destination_failed' } });
  expect(JSON.stringify(disk)).not.toContain(root);
  fetch.mockResolvedValueOnce(file()).mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.error(new Error('private wire detail')); }
  }), { headers: file().headers }));
  const failure = await downloadDocument(input(), host, async () => destination).catch(documentDownloadFailure);
  expect(failure).toMatchObject({ ok: false, error: { code: 'source_access_changed' } });
  expect(JSON.stringify(failure)).not.toContain('private');
  expect(await readdir(root)).toEqual([]);
});

it('withdraws access when the native authority itself cannot be verified', async () => {
  const choose = vi.fn();
  const closed = { credentials: () => { throw new Error('private engine detail'); } } as unknown as HostClient;
  const result = await downloadDocument(input(), closed, choose).catch(documentDownloadFailure);
  expect(result).toMatchObject({ ok: false, error: { code: 'source_access_changed' } });
  expect(choose).not.toHaveBeenCalled();
});
