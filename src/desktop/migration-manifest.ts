import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type AppliedMigration = { name: string; checksum: string; applied: boolean };

export const migrationLedgerSql = `
  SELECT COALESCE(json_agg(json_build_object(
    'name', migration_name, 'checksum', checksum,
    'applied', finished_at IS NOT NULL AND rolled_back_at IS NULL
  )), '[]'::json) FROM public._prisma_migrations
`;

// Before the first lineage migration, a failed desktop lease did not
// advance its paired SQL receipt. Repair only a corroborated first failure.
// Never enqueue work, change status, or infer an attempt from content alone.
// Called after verifying the entire ledger, before any worker can start.
export const repairLegacyDesktopAttemptsSql = `
  UPDATE public.job_runs r SET attempt_count = 1
  FROM public.desktop_jobs j, public._prisma_migrations m
  WHERE m.migration_name = '20261213000000_source_lineage'
    AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL
    AND j.updated_at < m.started_at AND r.finished_at < m.started_at
    AND j.updated_at <= r.finished_at AND j.created_at <= j.updated_at
    AND r.created_at <= r.finished_at AND j.name = r.job_type
    AND j.name IN ('generate_source_package','generate_clarified_brief','generate_brain_graph',
                   'generate_product_brain','generate_live_doc','apply_accepted_change')
    AND j.idempotency_key = r.idempotency_key AND j.payload = r.payload_json
    AND j.failure_code = r.last_error AND j.failure_code <> ''
    AND j.status = 'failed' AND r.status = 'failed'
    AND j.attempts = 1 AND j.fence = 1 AND j.max_attempts > 1 AND r.attempt_count = 0
    AND j.owner_token IS NULL AND j.lease_until IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.desktop_job_cancellations c WHERE c.job_id = j.id);
`;

export function readMigrationManifest(directory: string): Map<string, string> {
  const approved = new Map<string, string>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Unexpected symlink in migration directory");
    if (!entry.isDirectory()) continue;
    const bytes = readFileSync(join(directory, entry.name, "migration.sql"));
    approved.set(entry.name, createHash("sha256").update(bytes).digest("hex"));
  }
  if (!approved.size) throw new Error("Source migration manifest is empty");
  return approved;
}

function verifiedPrefixLength(approved: ReadonlyMap<string, string>, rows: unknown): number {
  if (!approved.size) throw new Error("Source migration manifest is empty");
  if (!Array.isArray(rows)) throw new Error("Invalid database migration ledger");
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.name !== "string" || typeof row.checksum !== "string")
      throw new Error("Invalid database migration row");
    const checksum = approved.get(row.name);
    if (!checksum) throw new Error(`Unexpected database migration: ${row.name}`);
    if (row.applied !== true) throw new Error(`Unfinished database migration: ${row.name}`);
    if (seen.has(row.name)) throw new Error(`Duplicate database migration: ${row.name}`);
    if (checksum !== row.checksum) throw new Error(`Migration checksum mismatch: ${row.name}`);
    seen.add(row.name);
  }
  // Prisma applies migration directories in lexical order. Ledger rows have
  // no guaranteed SQL order. An interior gap is never a deployable suffix.
  const missing = [...approved.keys()].sort().slice(0, seen.size).find(name => !seen.has(name));
  if (missing) throw new Error(`Missing database migration: ${missing}`);
  return seen.size;
}

export function verifyAppliedMigrations(approved: ReadonlyMap<string, string>, rows: unknown): number {
  const count = verifiedPrefixLength(approved, rows);
  if (count !== approved.size) throw new Error("Missing database migration");
  return count;
}

/** Only a just-created database has no ledger. An existing database must
 * prove a nonempty contiguous prefix, including all checksums and outcomes. */
export async function ensureNativeMigrations(approved: ReadonlyMap<string, string>, operations: {
  fresh: boolean;
  read: () => Promise<unknown>;
  prepare: () => Promise<void>;
  deploy: () => Promise<void>;
}): Promise<boolean> {
  if (!approved.size) throw new Error("Source migration manifest is empty");
  const count = operations.fresh ? 0 : verifiedPrefixLength(approved, await operations.read());
  if (!operations.fresh && !count) throw new Error("Missing database migration history");
  await operations.prepare();
  if (count === approved.size) return true;
  await operations.deploy();
  verifyAppliedMigrations(approved, await operations.read());
  return false;
}
