import { Prisma, type PrismaClient } from "@prisma/client";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { sparseDocumentTerms, tokenizeSparseSelective } from "./index.js";

type BatchScope = {
  projectId?: string;
  documentVersionId?: string;
  parseRevision?: number;
};
type Source = { id: string; title: string | null; text: string | null };
type Update = { id: string; length: number | null; terms: Record<string, number> };

function filters(input: BatchScope) {
  const { projectId, documentVersionId, parseRevision } = input;
  if (parseRevision !== undefined && (!Number.isSafeInteger(parseRevision) || parseRevision < 1 || !documentVersionId)) {
    throw new RangeError("Invalid sparse parse revision");
  }
  if (documentVersionId !== undefined && !projectId) throw new Error("Missing sparse project");
  return Prisma.sql`
    ${projectId === undefined ? Prisma.empty : Prisma.sql`AND c.project_id = ${projectId}::uuid`}
    ${documentVersionId === undefined ? Prisma.empty : Prisma.sql`AND c.document_version_id = ${documentVersionId}::uuid`}
    ${parseRevision === undefined ? Prisma.empty : Prisma.sql`AND c.parse_revision = ${parseRevision}::integer`}
  `;
}

function encode(source: Source): Update {
  const { id, title, text } = source;
  const rejected = { id, length: null, terms: {} };
  if (title === null || text === null) return rejected;
  try {
    const { length, counts } = sparseDocumentTerms({ title, text }, { tokenize: tokenizeSparseSelective, titleWeight: 2 });
    return { id, length, terms: Object.fromEntries(counts) };
  } catch (error) {
    if (error instanceof RangeError) return rejected;
    throw error;
  }
}

/**
 * Backend maintenance only. Claim, tokenize and publish in one transaction.
 * A crash leaves dirty work available. SKIP LOCKED lets workers make progress
 * on disjoint rows. Zero processed can also mean another writer holds a lock.
 */
export async function indexSparseChunkBatch(
  prisma: PrismaClient, input: BatchScope & { projectId: string; limit?: number }
): Promise<{ processed: number; failed: number }> {
  if (!input.projectId) throw new RangeError("Missing sparse project");
  return claimAndIndex(prisma, input);
}

async function claimAndIndex(
  prisma: PrismaClient, input: BatchScope & { limit?: number }, window?: string[]
): Promise<{ processed: number; failed: number }> {
  const limit = input.limit ?? 128;
  if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Invalid sparse batch size");
  const scope = filters(input);
  return prisma.$transaction(async tx => {
    // Start with the ordered, partial pending index. Fetch only the current
    // source behind each candidate. The chunk job can still be "processing".
    const rows = await tx.$queryRaw<Source[]>(Prisma.sql`
      SELECT c.chunk_id AS id, source.title, source.text
      FROM public.sparse_chunk_index c
      CROSS JOIN LATERAL (
        SELECT CASE WHEN octet_length(d.title) <= 262144 THEN d.title END AS title,
               CASE WHEN octet_length(dc.content) <= 262144 THEN dc.content END AS text
        FROM public.document_chunks dc
        JOIN public.document_versions v ON v.id = dc.document_version_id AND v.project_id = dc.project_id
          AND v.parse_revision = dc.parse_revision
        JOIN public.documents d ON d.id = v.document_id AND d.project_id = dc.project_id
          AND d.current_version_id = v.id AND d.archived_at IS NULL
        WHERE dc.id = c.chunk_id AND dc.project_id = c.project_id
          AND dc.document_version_id = c.document_version_id AND dc.parse_revision = c.parse_revision
        FOR SHARE OF d, v, dc SKIP LOCKED
      ) source
      WHERE c.format = 0 ${scope}
        ${window ? Prisma.sql`AND c.chunk_id = ANY(${window}::uuid[])` : Prisma.empty}
      ORDER BY c.project_id, c.document_version_id, c.parse_revision, c.chunk_id
      LIMIT ${limit}
      FOR UPDATE OF c SKIP LOCKED
    `);
    if (!rows.length) return { processed: 0, failed: 0 };
    const batch: Update[] = [];
    let units = 0;
    let slice = performance.now();
    for (const row of rows) {
      // Large document chunks can monopolize the desktop event loop. Yield
      // without releasing the transaction locks or publishing a partial row.
      if (batch.length && performance.now() - slice >= 4) {
        await yieldTurn();
        slice = performance.now();
      }
      batch.push(encode(row));
      units += (row.text?.length ?? 0) + (row.title?.length ?? 0);
      // Do not let one batch of very large chunks build an unbounded parameter.
      if (units >= 512 * 1024) break;
    }
    const written = await tx.$queryRaw<{ processed: number; failed: number }[]>(Prisma.sql`
      WITH payload AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          AS x(id uuid, length integer, terms jsonb)
      ), published AS (
        UPDATE public.sparse_chunk_index s
        SET format = CASE WHEN p.length IS NULL THEN -1 ELSE 2 END,
            token_length = p.length,
            frequencies = CASE WHEN p.length IS NOT NULL THEN p.terms END
        FROM payload p WHERE s.chunk_id = p.id AND s.format = 0
        RETURNING s.format
      )
      SELECT count(*)::integer AS processed, (count(*) FILTER (WHERE format = -1))::integer AS failed
      FROM published
    `);
    if (written[0]?.processed !== batch.length) throw new Error("Sparse indexing conflict");
    return written[0];
  }, { timeout: 15_000 });
}

type PendingKey = { project: string; version: string; revision: number; chunk: string };

/**
 * Rotate through a bounded page of pending keys, including dormant revisions.
 * An archived document can remain pending indefinitely. Avoid walking every
 * such document on each idle tick, or starving rows after a locked prefix.
 * The cursor is a scheduling hint only. A restart or wrap can safely revisit
 * any row since the actual claim checks the current state and source again.
 */
export function createSparseBackfillStep(prisma: PrismaClient) {
  const pageSize = 256;
  let after: PendingKey | undefined;
  return async function step() {
    const rows = await prisma.$queryRaw<PendingKey[]>(Prisma.sql`
      SELECT project_id AS project, document_version_id AS version, parse_revision AS revision, chunk_id AS chunk
      FROM public.sparse_chunk_index WHERE format = 0
        ${after ? Prisma.sql`AND (project_id, document_version_id, parse_revision, chunk_id)
          > (${after.project}::uuid, ${after.version}::uuid, ${after.revision}::integer, ${after.chunk}::uuid)` : Prisma.empty}
      ORDER BY project_id, document_version_id, parse_revision, chunk_id LIMIT ${pageSize}
    `);
    const result = rows.length
      ? await claimAndIndex(prisma, { limit: 32 }, rows.map(row => row.chunk))
      : { processed: 0, failed: 0 };
    // Continue draining this page while it is productive. Otherwise advance
    // past the entire dormant/locked window, or wrap after the last page.
    if (!result.processed) after = rows.length === pageSize ? rows[pageSize - 1] : undefined;
    return { ...result, more: result.processed > 0 || after !== undefined };
  };
}

type SparseStatus = { total: number; indexed: number; pending: number; failed: number; missing: number };

/** Backend operator counts for current revisions only. Never expose to end users. */
export async function sparseIndexStatus(
  prisma: PrismaClient, input: BatchScope & { projectId: string }
): Promise<SparseStatus> {
  if (!input.projectId) throw new RangeError("Missing sparse project");
  const [status] = await prisma.$queryRaw<SparseStatus[]>(Prisma.sql`
    SELECT count(*)::integer AS total,
      (count(*) FILTER (WHERE s.format = 2 AND s.frequencies IS NOT NULL))::integer AS indexed,
      (count(*) FILTER (WHERE s.format = 0))::integer AS pending,
      (count(*) FILTER (WHERE s.format = -1))::integer AS failed,
      (count(*) FILTER (WHERE s.chunk_id IS NULL))::integer AS missing
    FROM public.document_chunks c
    JOIN public.document_versions v ON v.id = c.document_version_id AND v.project_id = c.project_id
      AND v.parse_revision = c.parse_revision
    JOIN public.documents d ON d.id = v.document_id AND d.project_id = c.project_id
      AND d.current_version_id = v.id AND d.archived_at IS NULL
    LEFT JOIN public.sparse_chunk_index s ON s.chunk_id = c.id AND s.project_id = c.project_id
      AND s.document_version_id = c.document_version_id AND s.parse_revision = c.parse_revision
    WHERE true ${filters(input)}
  `);
  if (!status || status.total !== status.indexed + status.pending + status.failed + status.missing) {
    throw new Error("Invalid sparse index state");
  }
  return status;
}

/** Bound maintenance work. Never report readiness for locked or failed chunks. */
export async function drainSparseChunkIndex(
  prisma: PrismaClient, input: BatchScope & { projectId: string; maxBatches?: number }
): Promise<{ processed: number; batches: number }> {
  const max = input.maxBatches ?? 256;
  if (!input.projectId || !Number.isInteger(max) || max < 1 || max > 10_000) throw new RangeError("Invalid sparse drain");
  let processed = 0, batches = 0, waits = 0;
  for (;;) {
    if (batches < max) {
      const result = await indexSparseChunkBatch(prisma, input);
      if (result.processed > 0) {
        processed += result.processed;
        batches++;
        continue;
      }
    }
    const status = await sparseIndexStatus(prisma, input);
    if (status.missing) throw new Error("Sparse index state missing");
    if (status.failed) throw new Error("Sparse index contains unsupported input");
    if (!status.pending) return { processed, batches };
    if (batches >= max || ++waits > 10) throw new Error("Sparse indexing incomplete");
    await delay(25);
  }
}
