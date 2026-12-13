import { afterEach, expect, it, vi } from 'vitest';
import { desktopBootstrap } from './desktop';

afterEach(() => {
  delete window.orchestra;
  vi.useRealTimers();
});

function bridge() {
  const api = {
    status: vi.fn(),
    waitForRuntime: vi.fn(),
    bootstrap: vi.fn().mockResolvedValue({ ok: true, data: { onboarded: true } }),
    completeOnboarding: vi.fn()
  };
  window.orchestra = api;
  return api;
}

it('continues from the readiness notification without a polling interval', async () => {
  vi.useFakeTimers();
  const api = bridge();
  let ready!: (result: { state: string }) => void;
  api.waitForRuntime.mockReturnValue(new Promise(done => { ready = done; }));
  const result = desktopBootstrap();
  expect(api.bootstrap).not.toHaveBeenCalled();
  ready({ state: 'ready' });
  await expect(result).resolves.toEqual({ onboarded: true });
  expect(api.status).not.toHaveBeenCalled();
  expect(api.bootstrap).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('supports the previous immediate-status bridge', async () => {
  vi.useFakeTimers();
  const api = bridge();
  delete window.orchestra!.waitForRuntime;
  api.status.mockResolvedValueOnce({ state: 'starting' }).mockResolvedValue({ state: 'ready' });
  const result = desktopBootstrap();
  await vi.advanceTimersByTimeAsync(150);
  await expect(result).resolves.toEqual({ onboarded: true });
  expect(api.status).toHaveBeenCalledTimes(2);
});

it.each(['failed', 'stopping'])('does not bootstrap when startup is %s', async state => {
  const api = bridge();
  api.waitForRuntime.mockResolvedValue({ state, message: 'Engine unavailable' });
  await expect(desktopBootstrap()).rejects.toThrow('Engine unavailable');
  expect(api.bootstrap).not.toHaveBeenCalled();
});

it('times out even if a readiness message stalls and ignores a late notification', async () => {
  vi.useFakeTimers();
  const api = bridge();
  let ready!: (result: { state: string }) => void;
  api.waitForRuntime.mockReturnValue(new Promise(done => { ready = done; }));
  const failure = expect(desktopBootstrap()).rejects.toThrow('startup timed out');
  await vi.advanceTimersByTimeAsync(180_000);
  await failure;
  ready({ state: 'ready' });
  await Promise.resolve();
  expect(api.bootstrap).not.toHaveBeenCalled();
});
