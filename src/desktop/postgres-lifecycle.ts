import type { ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// The owner gets time to observe the postmaster exit before the host's
// deadline. The Electron client has its own outer 30 second budget.
export const postgresDeadlines = { immediate: 10_000, force: 12_000, host: 15_000 } as const;

function markerCleared(cluster: string): boolean {
  try { lstatSync(join(cluster, 'postmaster.pid')); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

/** Only the watchdog owns this process handle. Never signal a PID read from
 * disk, and never delete a marker to make an abnormal exit look successful. */
export function supervisePostgres(child: ChildProcess, cluster: string, finish: (ok: boolean) => void) {
  let closing = false, failed = false, finished = false;
  let immediate: NodeJS.Timeout | undefined, force: NodeJS.Timeout | undefined;
  const done = (ok: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(immediate);
    clearTimeout(force);
    finish(ok);
  };
  child.on('error', () => {
    failed = true;
    // A failed spawn has no child and emits no exit. A failed signal still
    // requires watching the actual process until it exits.
    if (child.pid === undefined) done(false);
  });
  child.once('exit', (code, signal) => {
    done(closing && !failed && code === 0 && signal === null && markerCleared(cluster));
  });
  const signal = (name: NodeJS.Signals) => {
    try { if (!child.kill(name)) failed = true; }
    catch { failed = true; }
  };
  return () => {
    if (closing || finished) return;
    closing = true;
    immediate = setTimeout(() => { failed = true; signal('SIGQUIT'); }, postgresDeadlines.immediate);
    force = setTimeout(() => { failed = true; signal('SIGKILL'); }, postgresDeadlines.force);
    signal('SIGINT');
  };
}

/** Disconnect asks the dedicated owner to stop the database, including
 * when the host itself crashes. On deadline keep the owner alive to reap
 * its child and report failure to the caller. */
export function stopPostgresWatchdog(child: ChildProcess): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(false);
  return new Promise(resolve => {
    let failed = false;
    const error = () => { failed = true; };
    const finish = (ok: boolean) => {
      clearTimeout(deadline);
      child.off('exit', exit);
      child.off('error', error);
      resolve(ok);
    };
    const exit = (code: number | null, signal: NodeJS.Signals | null) => finish(!failed && code === 0 && signal === null);
    const deadline = setTimeout(() => finish(false), postgresDeadlines.host);
    child.once('exit', exit);
    child.on('error', error);
    if (child.connected) {
      try { child.disconnect(); }
      catch { failed = true; child.kill('SIGTERM'); }
    }
  });
}
