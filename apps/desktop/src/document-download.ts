import { z } from 'zod';
import { open, rename, unlink, lstat, link } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { localHttp } from './local-http.js';
import type { HostClient } from './host-client.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const downloadSchema = z.object({
  projectId: z.string().guid(), documentId: z.string().guid(), versionId: z.string().guid()
}).strict();
const preflightSchema = z.object({ projectId: z.string().guid(), packId: z.string().guid(), bodySha256: digest }).strict();
type SelectPath = (name: string) => Promise<string | undefined>;
type AuthorizedFile = { name: string; binding: string; checksum: string; response: Response };
class SourceUnavailable extends Error {}
const unavailable = () => new SourceUnavailable('The authorized download is unavailable. Reopen the source and try again.');

// Only stable, non-sensitive messages may cross the native IPC boundary.
// A local path or disk error doesn't revoke an otherwise readable source.
export function documentDownloadFailure(error: unknown) {
  return { ok: false as const, error: error instanceof SourceUnavailable
    ? { code: 'source_access_changed', message: 'Cannot verify access. Reopen the source and try again.' }
    : { code: 'download_destination_failed', message: 'The original could not be saved. Check the destination and try again.' }
  };
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

export async function downloadDocument(input: unknown, host: HostClient, selectPath: SelectPath) {
  const parsed = downloadSchema.safeParse(input);
  if (!parsed.success) throw unavailable();
  const { projectId, documentId, versionId } = parsed.data;
  const path = `orchestra://app/v1/projects/${projectId}/documents/${documentId}/file?versionId=${versionId}`;
  return saveAuthorized(host, selectPath, async () => {
    const response = await localHttp(new Request(path), host, true).catch(() => { throw unavailable(); });
    const version = z.string().guid().safeParse(response.headers.get('x-orchestra-document-version'));
    const checksum = digest.safeParse(response.headers.get('x-orchestra-document-sha256'));
    const grant = digest.safeParse(response.headers.get('x-orchestra-document-grant'));
    if (response.status !== 200 || !response.body || !version.success || version.data !== versionId ||
        !checksum.success || !grant.success) {
      discard(response);
      throw unavailable();
    }
    const type = response.headers.get('content-type') ?? '';
    const extension = type.includes('pdf') ? '.pdf' : type.includes('wordprocessingml') ? '.docx' :
      type.includes('spreadsheetml') ? '.xlsx' : type.includes('csv') ? '.csv' : '.txt';
    return { response, name: `Orchestra-document-${documentId}${extension}`, checksum: checksum.data,
      binding: JSON.stringify([version.data, grant.data, type]) };
  });
}

export async function downloadPreflight(input: unknown, host: HostClient, selectPath: SelectPath) {
  const { projectId, packId, bodySha256 } = preflightSchema.parse(input);
  const path = `orchestra://app/v1/projects/${projectId}/agent-context-packs/${packId}?purpose=export`;
  const schema = z.object({ data: z.object({
    id: z.literal(packId), projectId: z.literal(projectId), status: z.literal('active'),
    requiresRefresh: z.literal(false), exportBinding: digest, bodyMarkdown: z.string().max(1024 * 1024)
  }) });
  return saveAuthorized(host, selectPath, async () => {
    const response = await localHttp(new Request(path), host);
    if (response.status !== 200) { discard(response); throw unavailable(); }
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw unavailable();
    const { bodyMarkdown, exportBinding } = parsed.data.data;
    // Renderer input is only an expectation. All bytes come from the current
    // authorized export and never from an inspection snapshot or IPC payload.
    if (!bodyMarkdown.trim() || sha256(bodyMarkdown) !== bodySha256) throw unavailable();
    const text = `# Orchestra Agent Preflight\n\nProject ID: ${projectId}\nContext pack ID: ${packId}\n\n${bodyMarkdown}`;
    return { response: new Response(text), name: `orchestra-preflight-${packId}.md`,
      checksum: sha256(text), binding: exportBinding };
  });
}

const fileIdentity = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');

async function destinationIdentity(path: string) {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Choose a regular destination file.');
    return fileIdentity(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

async function saveAuthorized(host: HostClient, selectPath: SelectPath, load: () => Promise<AuthorizedFile>) {
  const credentials = () => {
    try { return host.credentials(); }
    catch { throw unavailable(); }
  };
  const initial = credentials();
  if (!initial || host.shutdownSignal?.aborted) throw unavailable();
  const { port, token, bearer } = initial;
  const check = () => {
    const current = credentials();
    if (host.shutdownSignal?.aborted || !current || current.port !== port || current.token !== token ||
        current.bearer !== bearer) throw unavailable();
  };

  // No stream or open file is held while the user considers the native dialog.
  const expected = await load();
  discard(expected.response);
  check();
  const path = await selectPath(expected.name);
  if (!path) return { cancelled: true };
  const selected = await destinationIdentity(path);
  const verify = (current: AuthorizedFile) => {
    check();
    if (current.binding !== expected.binding || current.checksum !== expected.checksum) throw unavailable();
  };

  check();
  const source = await load();
  const temporary = join(dirname(path), '.orchestra-download-' + randomUUID());
  let staged = false;
  try {
    verify(source);
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    staged = true;
    let stagedIdentity: string;
    try {
      const reader = source.response.body?.getReader();
      if (!reader) throw unavailable();
      try {
        const hash = createHash('sha256');
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read().catch(() => { throw unavailable(); });
          if (done) break;
          size += value.length;
          if (size > 55 * 1024 * 1024) throw unavailable();
          hash.update(value);
          await handle.writeFile(value);
        }
        if (!size || hash.digest('hex') !== expected.checksum) throw unavailable();
      } finally { reader.releaseLock(); }
      await handle.sync();
      const written = await handle.stat({ bigint: true });
      stagedIdentity = fileIdentity(written);
      const persisted = createHash('sha256');
      for await (const block of handle.createReadStream({ start: 0, autoClose: false })) {
        persisted.update(block);
      }
      if (persisted.digest('hex') !== expected.checksum) throw new Error('The saved file changed. Choose a destination again.');
    } finally { await handle.close(); }

    // File writes, stream reads and fsync may all outlive a grant. Authorize
    // again after them, immediately before the atomic publication.
    check();
    const final = await load();
    discard(final.response);
    verify(final);
    // Another application may have changed either file while the final
    // authorization was in flight. Never overwrite a newly arrived file.
    const [current, partial] = await Promise.all([destinationIdentity(path), destinationIdentity(temporary)]);
    if (current !== selected || partial !== stagedIdentity) throw new Error('The saved file changed. Choose a destination again.');
    check();
    if (selected === null) {
      // Exclusive publication of the complete staged inode. The finally
      // block removes the temporary name; the selected name remains.
      await link(temporary, path);
    } else {
      await rename(temporary, path);
      staged = false;
    }
    return { cancelled: false, fileName: basename(path) };
  } finally {
    discard(source.response);
    if (staged) await unlink(temporary);
  }
}
