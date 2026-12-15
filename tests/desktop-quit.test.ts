import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginDesktopQuit, quitDeadlines } from '../apps/desktop/src/desktop-quit.js';
import type { HostCloseOutcome } from '../apps/desktop/src/host-client.js';

function pending<T>() {
  let resolve!: (outcome: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function renderer() {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    close: vi.fn(() => {}),
    destroy: vi.fn(),
  });
}

function fixture() {
  const host = {
    launched: true,
    close: vi.fn(async (): Promise<HostCloseOutcome> => 'exited'),
    waitForExit: vi.fn(async () => {}),
  };
  return {
    host, restart: true, windows: [] as ReturnType<typeof renderer>[],
    warn: vi.fn(async (_detail: string) => {}), finish: vi.fn(),
  };
}

describe('desktop quit and recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('keeps the Keychain window responsive at the deadline and closes it once after the OS settles', async () => {
    const f = fixture(), keychain = pending<void>(), local = renderer();
    f.host.launched = false;
    local.close.mockImplementation(() => { local.emit('closed'); });
    const quit = beginDesktopQuit({ ...f, restart: false, windows: [local], keychain: keychain.promise });
    await vi.advanceTimersByTimeAsync(quitDeadlines.total);
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('Keychain'));
    expect(f.warn.mock.calls[0]![0]).not.toContain('drafts');
    quit.retry();
    expect(local.close).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    keychain.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(local.close).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows every window and pending AI save to finish before stopping the engine', async () => {
    const f = fixture(), local = renderer(), shared = renderer(), saved = pending<boolean>();
    f.windows.push(local, shared);
    const quit = beginDesktopQuit({ ...f, settings: saved.promise });
    local.emit('closed');
    saved.resolve(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.host.close).not.toHaveBeenCalled();
    quit.retry();
    expect(shared.close).toHaveBeenCalledOnce();
    shared.emit('closed');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.host.waitForExit).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledWith(true);
    expect(f.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stuck renderer, preserves its drafts and allows a normal retry without restart', async () => {
    const f = fixture(), stalled = renderer();
    f.windows.push(stalled);
    const quit = beginDesktopQuit(f);
    await vi.advanceTimersByTimeAsync(quitDeadlines.flush);
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(quitDeadlines.total - quitDeadlines.flush);
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('save any open drafts'));
    expect(f.finish).not.toHaveBeenCalled();
    stalled.close.mockImplementationOnce(() => { stalled.emit('closed'); });
    quit.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(stalled.destroy).not.toHaveBeenCalled();
    expect(stalled.close).toHaveBeenCalledTimes(2);
    expect(stalled.listenerCount('closed')).toBe(0);
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps protecting both a stalled settings write and a delayed withdrawal receipt after timeout', async () => {
    const f = fixture(), ai = pending<boolean>(), receipt = pending<void>();
    beginDesktopQuit({ ...f, settings: ai.promise, source: receipt.promise });
    await vi.advanceTimersByTimeAsync(quitDeadlines.total);
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn.mock.calls[0]![0]).toContain('AI settings');
    expect(f.warn.mock.calls[0]![0]).toContain('source permissions');
    ai.resolve(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.finish).not.toHaveBeenCalled();
    receipt.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(['negative', 'rejected'] as const)('reports a %s settings result and hides raw errors', async failure => {
    const f = fixture(), ai = pending<boolean>();
    beginDesktopQuit({ ...f, settings: ai.promise });
    if (failure === 'negative') ai.resolve(false);
    else ai.reject(new Error('sensitive value'));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('AI settings'));
    expect(f.warn.mock.calls[0]![0]).not.toContain('sensitive value');
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('reports an ordinary quit failure and keeps supervising after IPC disconnect until actual exit', async () => {
    const f = fixture(), exited = pending<void>();
    f.host.close.mockResolvedValue('deadline');
    f.host.waitForExit.mockReturnValue(exited.promise);
    const quit = beginDesktopQuit({ ...f, restart: false });
    await vi.advanceTimersByTimeAsync(quitDeadlines.total);
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('local runtime'));
    expect(f.finish).not.toHaveBeenCalled();
    quit.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.host.waitForExit).toHaveBeenCalledOnce();
    exited.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('counts the initial grace period against the same deadline and never promotes a late zero exit', async () => {
    const f = fixture(), saving = pending<boolean>(), stopped = pending<HostCloseOutcome>();
    f.host.close.mockReturnValue(stopped.promise);
    beginDesktopQuit({ ...f, settings: saving.promise });
    await vi.advanceTimersByTimeAsync(quitDeadlines.flush);
    saving.resolve(true);
    await vi.advanceTimersByTimeAsync(quitDeadlines.total - quitDeadlines.flush - 1);
    expect(f.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.finish).not.toHaveBeenCalled();
    stopped.resolve('exited');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('does not lose the deadline when a busy event loop delivers completion before its timer', async () => {
    const f = fixture();
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(30_101);
    beginDesktopQuit(f);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('30 seconds'));
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('keeps a failure warning visible until acknowledged and never requests a second relaunch', async () => {
    const f = fixture(), acknowledged = pending<void>();
    f.warn.mockReturnValue(acknowledged.promise);
    f.host.close.mockRejectedValue(new Error('private details'));
    const quit = beginDesktopQuit(f);
    await vi.advanceTimersByTimeAsync(60_000);
    quit.retry();
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn.mock.calls[0]![0]).not.toContain('private details');
    expect(f.finish).not.toHaveBeenCalled();
    acknowledged.resolve();
    await vi.advanceTimersByTimeAsync(0);
    quit.retry();
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
