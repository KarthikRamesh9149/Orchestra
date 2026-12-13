import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { migrationLedgerSql } from './migration-manifest.js';

export const provisionJournal = '.orchestra-first-install';

export async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function writeExclusive(path: string, value: string | Buffer) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
  } finally { await file.close(); }
}

// The verified, C-locale pg_controldata executable reads the same stable ID
// as pg_control_system(). Never grant recovery based on a directory name.
export function clusterIdentity(control: string) {
  const ids = [...control.matchAll(/^Database system identifier:[ \t]+([1-9][0-9]{0,19})[ \t]*$/gm)];
  if (ids.length !== 1) throw new Error('Missing database system identifier');
  return ids[0][1];
}

function proof(key: string, id: string) {
  return createHmac('sha256', key).update('orchestra:first-install:v1\0' + id).digest();
}

export async function beginProvision(cluster: string, key: string, id: string) {
  await writeExclusive(join(cluster, provisionJournal), proof(key, id));
  await syncDirectory(cluster);
}

export async function verifyProvision(cluster: string, key: string, id: string) {
  const expected = proof(key, id);
  const file = await open(join(cluster, provisionJournal), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size === expected.length) {
      const value = Buffer.alloc(expected.length + 1);
      const { bytesRead } = await file.read(value, 0, value.length, 0);
      if (bytesRead === expected.length && timingSafeEqual(expected, value.subarray(0, bytesRead))) return;
    }
    throw new Error('Invalid first-install journal');
  } finally { await file.close(); }
}

export async function finishProvision(cluster: string) {
  await unlink(join(cluster, provisionJournal));
  await syncDirectory(cluster);
}

// Called only for the authenticated, never-served installation. A replay
// cannot authorize rebuilding an enrolled database or replacing a ledger.
// All nonempty ledgers still go through ordinary strict prefix validation.
export async function resumeProvision(sql: (query: string, database?: string) => Promise<string>) {
  const database = await sql(`SELECT CASE
    WHEN EXISTS (SELECT FROM pg_roles WHERE rolname='orchestra_desktop_runtime')
      OR EXISTS (SELECT FROM pg_database WHERE datname NOT IN ('postgres','orchestra','template0','template1'))
      THEN 'used'
    WHEN EXISTS (SELECT FROM pg_database WHERE datname='orchestra') THEN 'present'
    ELSE 'absent' END`);
  if (database === 'absent') {
    await sql('CREATE DATABASE orchestra');
    return true;
  }
  if (database !== 'present') throw new Error('First installation could not be confirmed');

  // An interruption may leave the database or Prisma's empty ledger. Any
  // other application relation requires a nonempty, verifiable history.
  const state = await sql(`SELECT CASE
    WHEN EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)'
        AND c.relkind IN ('r','p','f','m','v','S')
        AND NOT (n.nspname='public' AND c.relname='_prisma_migrations' AND c.relkind='r'))
      THEN 'populated'
    WHEN to_regclass('public._prisma_migrations') IS NULL THEN 'blank'
    ELSE 'ledger' END`, 'orchestra');
  if (state === 'blank') return true;
  if (state === 'ledger') {
    const rows: unknown = JSON.parse(await sql(migrationLedgerSql, 'orchestra'));
    return Array.isArray(rows) && rows.length === 0;
  }
  if (state === 'populated') return false;
  throw new Error('Unrecognized first-install database');
}
