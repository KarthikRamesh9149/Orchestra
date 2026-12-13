import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeFixture, vectorPath } from './desktop-native-fixture.js';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HostClient } from '../apps/desktop/src/host-client.js';
import { verifyNativeBundle } from '../apps/desktop/src/integrity.js';
import { localHttp } from '../apps/desktop/src/local-http.js';
import { trackLocalHttpRequests } from '../src/desktop/http-drain.js';
import { mcpEndpoint } from '../src/desktop/mcp-endpoint.js';
import { startMcpSocket } from '../src/desktop/mcp-socket.js';

const roots: string[] = [];
describe('desktop readiness handoff', () => {
  it.each(['ready', 'failed'] as const)('delivers %s whether it happens before or after registration', async state => {
    const host = new HostClient(() => {});
    const first = host.waitForRuntime();
    expect(host.waitForRuntime()).toBe(first);
    host.status = { state, message: 'terminal' };
    expect(await first).toEqual(host.status);
    expect(await host.waitForRuntime()).toEqual(host.status);
  });

  it('bounds a stalled wait, re-arms it and resolves it during quit', async () => {
    vi.useFakeTimers();
    try {
      const host = new HostClient(() => {});
      const slow = host.waitForRuntime();
      await vi.advanceTimersByTimeAsync(5000);
      expect((await slow).state).toBe('starting');
      const retried = host.waitForRuntime();
      expect(retried).not.toBe(slow);
      await host.close();
      expect((await retried).state).toBe('stopping');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

async function profile(long = false) {
  const root = await mkdtemp(process.platform === 'darwin' ? '/private/tmp/oq-' : '/tmp/oq-');
  roots.push(root);
  if (!long) return root;
  const nested = join(root, '工'.repeat(37));
  await mkdir(nested, { mode: 0o700 });
  return nested;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('private MCP address', () => {
  it('keeps the original short path and resolves UTF-8 overflows per profile', async () => {
    const short = await profile();
    expect((await mcpEndpoint(short, 'listen')).path).toBe(join(short, 'mcp.sock'));
    const root = await profile(true);
    const other = await mcpEndpoint(await profile(true), 'listen');
    const handler = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    const server = await startMcpSocket(root, handler);
    let path: string | undefined;
    try {
      path = (await mcpEndpoint(root, 'connect')).path;
      expect(path).not.toBe(other.path);
      expect(Buffer.byteLength(path)).toBeLessThanOrEqual(100);
      expect((await lstat(dirname(path))).mode & 0o777).toBe(0o700);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      const token = 'mcp_' + 'a'.repeat(43);
      const socket = connect(path);
      let reply = '';
      socket.on('data', chunk => { reply += chunk; });
      const end = once(socket, 'end');
      socket.write(JSON.stringify({ token, request: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }) + '\n');
      await end;
      expect(JSON.parse(reply).response.result.tools).toEqual([]);
      expect(handler).toHaveBeenCalledWith('Bearer ' + token, expect.objectContaining({ method: 'tools/list' }));
    } finally {
      await server.close();
      await other.release();
    }
    await expect(lstat(dirname(path!))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(mcpEndpoint(root, 'connect')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects links, insecure directories and unexpected files without deleting them', async () => {
    const root = await profile(true);
    const endpoint = await mcpEndpoint(root, 'listen');
    const directory = dirname(endpoint.path);
    await chmod(directory, 0o755);
    await expect(mcpEndpoint(root, 'listen')).rejects.toThrow('Private MCP directory');
    await chmod(directory, 0o700);
    await writeFile(endpoint.path, 'preserve');
    try {
      await expect(startMcpSocket(root, vi.fn())).rejects.toThrow('Unexpected');
      await expect(mcpEndpoint(root, 'connect')).rejects.toThrow('Private runtime');
      await endpoint.release();
      expect(await readFile(endpoint.path, 'utf8')).toBe('preserve');
    } finally {
      await unlink(endpoint.path);
      await rmdir(directory);
    }
    await symlink(root, directory);
    try {
      await expect(mcpEndpoint(root, 'listen')).rejects.toThrow('Private MCP directory');
      await expect(mcpEndpoint(root, 'connect')).rejects.toThrow('Private MCP directory');
    } finally { await unlink(directory); }
  });
});

it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('verifies every block again and refuses path aliases and traversal', async () => {
  const root = await profile();
  const bytes = Buffer.alloc(1024 * 1024 + 17, 17);
  const { files } = await nativeFixture(root, bytes);
  const vector = files.find(entry => entry.path === vectorPath)!;
  const save = () => writeFile(join(root, 'native-manifest.json'), JSON.stringify({ platform: 'darwin-arm64', files }));
  await save();
  await verifyNativeBundle(root);
  const file = join(root, vector.path);
  bytes[bytes.length - 1] = 18;
  await writeFile(file, bytes);
  await expect(verifyNativeBundle(root)).rejects.toThrow('integrity mismatch');
  await unlink(file);
  await symlink(join(root, files[0]!.path), file);
  await expect(verifyNativeBundle(root)).rejects.toThrow('aliases');
  for (const path of ['native/../other', 'native/./other', files[0]!.path]) {
    vector.path = path;
    await save();
    await expect(verifyNativeBundle(root)).rejects.toThrow('inventory');
  }
});

it('drains completed writes after the cutoff and discards only unfinished uploads', async () => {
  const server = createServer();
  const drain = trackLocalHttpRequests(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected local listener');
  const pending = connect(address.port, '127.0.0.1');
  const complete = connect(address.port, '127.0.0.1');
  let received = '';
  complete.on('data', data => { received += data; });
  const response = new Promise<import('node:http').ServerResponse>(resolve => {
    server.on('request', (request, reply) => {
      request.resume();
      if (request.url === '/completed') request.on('end', () => resolve(reply));
    });
  });
  const closed = once(pending, 'close');
  pending.write('POST /incomplete HTTP/1.1\r\nHost: localhost\r\nContent-Length: 55\r\n\r\n1');
  complete.write('POST /completed HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1\r\n\r\n1');
  const reply = await response;
  const stopped = drain(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  try {
    await wait(1750);
    expect(pending.destroyed).toBe(true);
    await closed;
    expect(complete.destroyed).toBe(false);
    const end = once(complete, 'end');
    reply.end('committed');
    await end;
    expect(received).toContain('committed');
  } finally {
    pending.destroy();
    complete.destroy();
    await stopped;
  }
}, 7000);

it('cancels abandoned renderer reads on close and leaves submitted writes on their original signals', async () => {
  const host = new HostClient(() => {});
  host.credentials = () => ({ bearer: 'synthetic', port: 1, token: 'synthetic' });
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return Response.json({ data: {} });
  }));
  const path = 'orchestra://app/v1/projects/11111111-1111-4111-8111-111111111111/documents';
  expect((await localHttp(new Request(path), host)).status).toBe(200);
  expect((await localHttp(new Request('orchestra://app/v1/mcp/tokens', { method: 'POST', body: '{}' }), host, true)).status).toBe(200);
  expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
  const close = host.close();
  expect(host.close()).toBe(close);
  await close;
  expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
});
