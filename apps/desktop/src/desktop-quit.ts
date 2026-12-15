import type { HostClient, HostCloseOutcome } from './host-client.js';

export const quitDeadlines = { flush: 2_000, total: 30_000 } as const;
interface QuitWindow {
  isDestroyed(): boolean;
  once(event: 'closed', listener: () => void): unknown;
  close(): void;
}
type Concern = 'window' | 'settings' | 'source' | 'runtime' | 'deadline' | 'keychain';
type QuitOptions = {
  windows: readonly QuitWindow[];
  host: Pick<HostClient, 'close' | 'launched' | 'waitForExit'>;
  settings?: Promise<boolean>;
  source?: Promise<unknown>;
  keychain?: Promise<void>;
  restart: boolean;
  warn: (message: string) => Promise<void>;
  finish: (restart: boolean) => void;
};

const recovery: Record<Concern, string> = {
  keychain: 'macOS is still handling the Keychain request. You can decline it to finish quitting.',
  window: 'A window has not finished closing. Wait for it to respond, save any open drafts and choose Quit again.',
  settings: 'Saving your AI settings could not be confirmed. Check your settings before using AI again.',
  source: 'A source update could not be confirmed. Check source permissions before using this workspace again.',
  runtime: 'The local runtime did not confirm a clean stop. Check that it has stopped before reopening Orchestra.',
  deadline: 'Shutdown confirmation took more than 30 seconds.',
};

/**
 * One deadline covers all prerequisites. A deadline is an observable failure,
 * never permission to destroy a draft, abandon a withdrawal or start another
 * engine. Keep the app lock and observe late completions in recovery mode.
 */
export function beginDesktopQuit(options: QuitOptions) {
  const started = performance.now();
  const windows = new Set(options.windows.filter(window => !window.isDestroyed()));
  const failed = new Set<Concern>();
  let saving = !!options.settings;
  let updating = !!options.source;
  let waitingForKeychain = !!options.keychain;
  let stopping = true;
  let expired = false;
  let notified = false;
  let finished = false;
  let showing: Promise<void> | undefined;

  function warn() {
    if (showing) return showing;
    notified = true;
    const issues = new Set(failed);
    if (waitingForKeychain) issues.add('keychain');
    else if (windows.size) issues.add('window');
    if (saving) issues.add('settings');
    if (updating) issues.add('source');
    if (stopping && options.host.launched) issues.add('runtime');
    const detail = [...issues].map(issue => recovery[issue]).join('\n\n');
    const pending = windows.size || saving || updating || stopping || waitingForKeychain;
    const status = pending
      ? 'Orchestra is still waiting for pending work. Keep it open and choose Quit again to check progress.'
      : 'Check your work after reopening Orchestra.';
    showing = options.warn([detail, status, 'Automatic restart is disabled.'].join('\n\n'))
      .finally(() => { showing = undefined; });
    return showing;
  }

  const deadline = setTimeout(() => {
    expired = true;
    void warn();
  }, quitDeadlines.total);

  let allClosed!: () => void;
  const closed = new Promise<void>(resolve => { allClosed = resolve; });
  for (const window of windows) {
    window.once('closed', () => {
      windows.delete(window);
      if (!windows.size) allClosed();
    });
  }
  if (!windows.size) allClosed();

  function closeWindows() {
    if (waitingForKeychain) return;
    for (const window of windows) {
      try { window.close(); } // Normal pagehide flushes renderer-owned drafts.
      catch { failed.add('window'); }
    }
  }

  // Electron's macOS thread pool can block *after* the quit event while
  // a Keychain request is open. Keep the recovery UI and app lock alive.
  const settled = options.keychain?.then(() => {
    waitingForKeychain = false;
    closeWindows();
  });
  const saved = options.settings?.then(ok => {
    if (!ok) failed.add('settings');
  }, () => { failed.add('settings'); }).finally(() => { saving = false; });
  const updated = options.source?.catch(() => {
    failed.add('source');
  }).finally(() => { updating = false; });

  // Start draining even if a renderer or credential write never completes.
  // Keep observing both, including any pending source receipt being written
  // after a lost host acknowledgement.
  const ready = Promise.all([closed, saved, settled]);
  let timer: ReturnType<typeof setTimeout>;
  const grace = new Promise<void>(resolve => { timer = setTimeout(resolve, quitDeadlines.flush); });
  const stopped = Promise.race([ready, grace]).then(async () => {
    clearTimeout(timer);
    let outcome: HostCloseOutcome;
    try { outcome = await options.host.close(); }
    catch { outcome = 'failed'; }
    // A pre-launch quit has no process to drain and cannot authorize restart.
    if (options.host.launched ? outcome !== 'exited' : options.restart) failed.add('runtime');
    await options.host.waitForExit();
    stopping = false;
  });

  void Promise.all([ready, updated, stopped]).then(async () => {
    clearTimeout(deadline);
    // A busy event loop can delay the timer past a late exit notification.
    if (!expired && performance.now() - started >= quitDeadlines.total) {
      expired = true;
      failed.add('deadline');
    }
    finished = true;
    if (showing) await showing;
    else if (failed.size && !notified) await warn();
    options.finish(options.restart && !expired && !failed.size && options.host.launched);
  });

  closeWindows();
  return {
    retry() {
      if (finished || !expired) return;
      closeWindows();
      if (windows.size || saving || updating || stopping || waitingForKeychain) void warn();
    }
  };
}
