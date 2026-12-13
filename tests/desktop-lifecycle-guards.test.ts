import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureNativeMigrations, verifyAppliedMigrations } from '../src/desktop/migration-manifest.js';
import { postgresDeadlines, stopPostgresWatchdog, supervisePostgres } from '../src/desktop/postgres-lifecycle.js';
import { PostgresJobDispatcher } from '../src/lib/jobs/postgres.js';
import { PostgresWorker } from '../src/lib/jobs/postgres-worker.js';
import type { PrismaClient } from '@prisma/client';

const approved = new Map([['02', 'two'], ['03', 'three'], ['01', 'one']]);
const exact = [...approved.keys()].sort().map(name => ({ name, checksum: approved.get(name), applied: true }));
const phases = (rows: unknown, fresh = false) => ({
  fresh, read: vi.fn(async (): Promise<unknown> => rows),
  prepare: vi.fn(async () => {}), deploy: vi.fn(async () => {})
});

describe('native migration admission', () => {
  it('allows a fresh install only after reading the exact post-deployment ledger', async () => {
    const ops = phases(exact, true);
    expect(await ensureNativeMigrations(approved, ops)).toBe(false);
    expect(ops.deploy).toHaveBeenCalledOnce();
    expect(ops.read).toHaveBeenCalledOnce();
    expect(ops.deploy.mock.invocationCallOrder[0]).toBeLessThan(ops.read.mock.invocationCallOrder[0]);
    expect(verifyAppliedMigrations(approved, [...exact].reverse())).toBe(3);
  });

  it('allows an exact historical prefix and re-verifies, then reopens without deploying', async () => {
    const ops = phases(exact);
    ops.read.mockResolvedValueOnce([exact[1], exact[0]]);
    expect(await ensureNativeMigrations(approved, ops)).toBe(false);
    expect(ops.read).toHaveBeenCalledTimes(2);
    expect(await ensureNativeMigrations(approved, ops)).toBe(true);
    expect(ops.read).toHaveBeenCalledTimes(3);
    expect(ops.deploy).toHaveBeenCalledOnce();
  });

  it.each([
    ['empty', []], ['gap', [exact[0], exact[2]]], ['missing first', [exact[1]]],
    ['duplicate', [...exact, exact[0]]], ['newer', [...exact, {name: '04', checksum: 'four', applied: true}]],
    ['changed checksum', [{ ...exact[0], checksum: 'bad' }]],
    ['unfinished', [{ ...exact[0], applied: false }]],
    ['malformed status', [{ ...exact[0], applied: 'true' }]], ['malformed row', [null]], ['invalid response', {}]
  ])('rejects %s without attempting any writes', async (_name, rows) => {
    const ops = phases(rows);
    await expect(ensureNativeMigrations(approved, ops)).rejects.toThrow();
    expect(ops.prepare).not.toHaveBeenCalled();
    expect(ops.deploy).not.toHaveBeenCalled();
  });

  it('does not turn query failure into deployment permission', async () => {
    const ops = phases(exact);
    ops.read.mockRejectedValueOnce(new Error('ledger read unavailable'));
    await expect(ensureNativeMigrations(approved, ops)).rejects.toThrow('ledger read unavailable');
    expect(ops.deploy).not.toHaveBeenCalled();
    expect(ops.prepare).not.toHaveBeenCalled();
  });

  it.each([true, false])('rejects an incomplete post-deploy ledger (fresh = %s)', async fresh => {
    const ops = phases([exact[0]],fresh);
    await expect(ensureNativeMigrations(approved, ops)).rejects.toThrow(/missing/i);
    expect(ops.deploy).toHaveBeenCalledOnce();
  });
});

function child() {
  return Object.assign(new EventEmitter(), {exitCode:null, signalCode:null, connected:true, pid:123,
    disconnect:vi.fn(), kill:vi.fn(() => true)}) as unknown as ChildProcess;
}

describe('owned postmaster exit supervision', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('escalates only on the actual child, waits for exit and never counts an escalation as graceful', async () => {
    vi.useFakeTimers();
    const db=child(), end=vi.fn();
    const close=supervisePostgres(db, '/unused-synthetic', end);
    close();close();
    expect(db.kill).toHaveBeenCalledOnce();
    expect(db.kill).toHaveBeenCalledWith('SIGINT');
    await vi.advanceTimersByTimeAsync(postgresDeadlines.immediate);
    expect(db.kill).toHaveBeenLastCalledWith('SIGQUIT');
    await vi.advanceTimersByTimeAsync(postgresDeadlines.force-postgresDeadlines.immediate);
    expect(db.kill).toHaveBeenLastCalledWith('SIGKILL');
    expect(end).not.toHaveBeenCalled();
    db.emit('exit',0,null);
    expect(end).toHaveBeenCalledWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([[0,null,true],[1,null,false],[null,'SIGKILL',false]])('propagates owner exit %s/%s',async(code,signal,ok)=>{
    const owner=child();
    const result=stopPostgresWatchdog(owner);
    expect(owner.disconnect).toHaveBeenCalledOnce();
    owner.emit('exit',code,signal);
    expect(await result).toBe(ok);
    expect(owner.kill).not.toHaveBeenCalled();
  });
  it('gives the owner an outer margin and reports a deadline without killing the sole reaper',async()=>{
    vi.useFakeTimers();
    const owner=child();
    const result=stopPostgresWatchdog(owner);
    expect(postgresDeadlines.immediate).toBeLessThan(postgresDeadlines.force);
    expect(postgresDeadlines.force).toBeLessThan(postgresDeadlines.host);
    expect(postgresDeadlines.host).toBeLessThan(30_000);
    await vi.advanceTimersByTimeAsync(postgresDeadlines.host);
    expect(await result).toBe(false);
    expect(owner.kill).not.toHaveBeenCalled();
    expect(owner.listenerCount('exit')).toBe(0);
  });
  it('never accepts an unexpected clean exit or a spawn failure',()=>{
    const db=child(), end=vi.fn();
    supervisePostgres(db,'/unused-synthetic',end);
    db.emit('exit',0,null);
    expect(end).toHaveBeenCalledWith(false);
    const missing=child(), failed=vi.fn();
    Object.assign(missing,{pid:undefined});
    supervisePostgres(missing,'/unused-synthetic',failed);
    missing.emit('error',new Error('spawn failed'));
    expect(failed).toHaveBeenCalledWith(false);
  });
});

describe('terminal local claim revocation',()=>{
  it('cancels before the claim SQL if stopped while sweeping expired jobs',async()=>{
    const lock=new AbortController();
    const db={ $executeRaw:vi.fn(async()=>{lock.abort();}), $queryRaw:vi.fn() };
    const queue=new PostgresJobDispatcher(db as unknown as PrismaClient);
    expect(await queue.claim(lock.signal)).toBeNull();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
  it('does not take a lease when failure reconciliation throws or the engine stops',async()=>{
    for(const stop of [false,true]){
      let worker:PostgresWorker;
      const db={ $executeRaw:vi.fn(async (query:TemplateStringsArray)=>{
        if(query.join('').includes('document_versions')){
          if (!stop) throw new Error('sweep interrupted');
          worker.stopClaims();
        }
        return 0;
      }), $queryRaw:vi.fn(async()=>[]) };
      worker=new PostgresWorker(db as unknown as PrismaClient,()=>({}));
      if(stop)expect(await worker.runOnce()).toBe(false);
      else await expect(worker.runOnce()).rejects.toThrow('sweep interrupted');
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }
  });
  it('refuses later manual claims and cannot restart a revoked engine',async()=>{
    const db={ $executeRaw:vi.fn(), $queryRaw:vi.fn() };
    const worker=new PostgresWorker(db as unknown as PrismaClient,()=>({}));
    worker.stopClaims();
    worker.start();
    expect(await worker.runOnce()).toBe(false);
    await worker.close();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});
