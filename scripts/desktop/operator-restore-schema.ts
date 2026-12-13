import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const compactMigration = '20261213040000_compact_sparse';
export const historySql = `SELECT jsonb_build_object(
  'history', (SELECT jsonb_agg(jsonb_build_object('name',migration_name,'checksum',checksum)
    ORDER BY migration_name COLLATE "C") FROM public._prisma_migrations WHERE rolled_back_at IS NULL),
  'unfinished', (SELECT count(*) FROM public._prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL),
  'index', to_regclass('public.sparse_chunk_index') IS NOT NULL,
  'terms', to_regclass('public.sparse_chunk_terms') IS NOT NULL,
  'frequencyColumn', (SELECT atttypid::regtype::text FROM pg_catalog.pg_attribute
    WHERE attrelid=to_regclass('public.sparse_chunk_index') AND attname='frequencies'
      AND attnum>0 AND NOT attisdropped))`;

export async function expectedHistory() {
  const root = new URL('../../prisma/migrations/', import.meta.url);
  const names = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(e => e.name).sort();
  return Promise.all(names.map(async name => ({
    name, checksum: createHash('sha256').update(await readFile(new URL(name + '/migration.sql', root))).digest('hex')
  })));
}

const count = z.number().int().nonnegative();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const history = z.object({ history: z.array(z.object({ name: z.string(), checksum: hash })).nonempty(),
  unfinished: z.literal(0), index: z.boolean(), terms: z.boolean(), frequencyColumn: z.literal('jsonb').nullable() });

export function compareHistory(before: unknown, after: unknown, expected: Awaited<ReturnType<typeof expectedHistory>>) {
  const source = history.safeParse(before), restored = history.safeParse(after);
  if (!source.success || !restored.success || !isDeepStrictEqual(source.data, restored.data)) {
    throw Error('Restore history diverged or a migration is unfinished');
  }
  const rows = source.data.history;
  if (!isDeepStrictEqual(rows, expected.slice(0, rows.length))) throw Error('Unrecognised migration name or checksum');
  const sparse = rows.some(row => row.name === '20261213010000_sparse_chunks');
  const compact = rows.some(row => row.name === compactMigration);
  if (source.data.index !== sparse || source.data.terms !== sparse || (compact && !sparse) ||
      source.data.frequencyColumn !== (compact ? 'jsonb' : null)) {
    throw Error('Sparse schema contradicts migration history');
  }
  return { sparse, compact, applied: rows.length, missing: expected.slice(rows.length).map(row => row.name) };
}

// Select the shape from a verified migration history. Never retry a failed
// compact check as format 1. The complete physical digest includes old versions
// and their actual state. Only the current digest normalises the storage format.
export function sparseSql(format: 1 | 2) {
  if (format !== 1 && format !== 2) throw Error('Unknown sparse index format');
  const frequencies = format === 2 ? 'i.frequencies'
    : `CASE WHEN i.format=1 THEN coalesce(terms.dictionary, '{}'::jsonb) END`;
  return `WITH rows AS (
    SELECT to_jsonb(i) AS physical, i.format, i.token_length, c.id AS cid,
      (i.project_id=c.project_id AND i.document_version_id=c.document_version_id
       AND i.parse_revision=c.parse_revision AND v.project_id=c.project_id AND d.project_id=c.project_id) AS bound,
      (d.archived_at IS NULL AND d.current_version_id=v.id AND v.parse_revision=c.parse_revision) AS current,
      terms.n, terms.valid, ${frequencies} AS dictionary
    FROM public.document_chunks c
    FULL JOIN public.sparse_chunk_index i ON i.chunk_id=c.id
    LEFT JOIN public.document_versions v ON v.id=c.document_version_id
    LEFT JOIN public.documents d ON d.id=v.document_id
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, coalesce(bool_and(t.project_id=c.project_id AND t.frequency>0 AND t.term<>''),true) AS valid,
        jsonb_object_agg(t.term,t.frequency) AS dictionary
      FROM public.sparse_chunk_terms t WHERE t.chunk_id=c.id
    ) terms
  ), checked AS (
    SELECT r.*,
      bound AND valid AND CASE
        WHEN format IN (0,-1) THEN token_length IS NULL AND dictionary IS NULL AND n=0
        WHEN format=${format} THEN token_length>=0 AND jsonb_typeof(dictionary)='object'
          AND (token_length=0)=(dictionary='{}'::jsonb) AND ${format === 2 ? 'n=0' : 'true'}
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(dictionary)='object' THEN dictionary ELSE '{}'::jsonb END) p
            WHERE p.key='' OR CASE WHEN jsonb_typeof(p.value)='number' THEN
              (p.value::numeric NOT BETWEEN 1 AND 2147483647 OR trunc(p.value::numeric)<>p.value::numeric)
            ELSE true END
          )
        ELSE false END AS valid_row
    FROM rows r
  )
  SELECT jsonb_build_object(
    'format', ${format},
    'hash', encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex'),
      '' ORDER BY cid),''),'UTF8')),'hex'),
    'currentHash', encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(
      jsonb_build_array(cid,token_length,dictionary)::text,'UTF8')),'hex'),'' ORDER BY cid)
      FILTER (WHERE current AND format=${format}),''),'UTF8')),'hex'),
    'invalid', count(*) FILTER (WHERE valid_row IS NOT TRUE) +
      (SELECT count(*) FROM public.sparse_chunk_terms t WHERE NOT EXISTS
        (SELECT 1 FROM public.sparse_chunk_index i WHERE i.chunk_id=t.chunk_id)),
    'indexed', count(*) FILTER (WHERE current AND format=${format}),
    'pending', count(*) FILTER (WHERE current AND format=0),
    'unsupported', count(*) FILTER (WHERE current AND format=-1)
  ) FROM checked r`;
}

const summary = z.object({ hash, currentHash: hash, format: z.union([z.literal(1), z.literal(2)]),
  invalid: z.literal(0), indexed: count, pending: count, unsupported: count });

export function compareSparse(before: unknown, after: unknown, chunks: number, format: 1 | 2) {
  const source = summary.safeParse(before), restored = summary.safeParse(after);
  if (!source.success || !restored.success || source.data.format !== format ||
      !isDeepStrictEqual(source.data, restored.data) ||
      source.data.indexed + source.data.pending + source.data.unsupported !== chunks) {
    throw Error('Sparse rows are corrupt, incomplete or differ from the original');
  }
  return source.data;
}

// Additional assertion for an already verified V1 restore upgraded in place.
// It does not replace history, physical snapshot, receipt or file comparisons.
export function verifyCompactBackfill(before: unknown, after: unknown, chunks: number) {
  const legacy = summary.parse(before), compact = summary.parse(after);
  if (chunks < 1 || legacy.format !== 1 || compact.format !== 2 ||
      [legacy, compact].some(s => s.indexed !== chunks || s.pending || s.unsupported) ||
      legacy.currentHash !== compact.currentHash) {
    throw Error('Compact upgrade did not preserve all current term frequencies and token lengths');
  }
}
