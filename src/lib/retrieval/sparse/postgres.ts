import { Prisma, type PrismaClient } from "@prisma/client";
import { reserveNamedMatches } from "./comparison.js";
import { hostedDriveScope } from "./drive.js";
import { authorizeSharedDocumentRead, unavailableEvidence } from "../lineage.js";
import { buildRecallPreservingWebsearchQuery } from "../lexical.js";
import { sparseIdentifierKey, sparseQueryTerms, tokenizeSparseSelective, type SparseHit } from "./index.js";

export { drainSparseChunkIndex, indexSparseChunkBatch } from "./ingestion.js";

export type SparseChunkQuery = {
  projectId: string;
  actorUserId: string;
  query: string;
  /** Omit for the whole authorized project. An explicit empty set always means none. */
  documentIds?: readonly string[];
  /** Reserve a qualifying hit per document for a narrow, named comparison. */
  reserveDocumentMatches?: boolean;
  /** Strict lookups accept whole technical keys only. An explicit empty set matches nothing. */
  requiredIdentifiers?: readonly string[];
  limit?: number;
};

export type SparseChunkResult = { status: "ready"; hits: SparseHit[] } | { status: "incomplete" };
type Db = Prisma.TransactionClient;
type Version = { id: string; revision: number };
type Candidate = Version & { documentId: string; derived: boolean };
type Ranked = { complete: boolean; id: string | null; score: number | null };
const pageSize = 1024;

async function searchSnapshot<T>(prisma: PrismaClient, search: (tx: Db) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    // A client-side deadline alone does not cancel an active PostgreSQL
    // statement. Keep stricter database settings and restore the setting
    // when invoked through a worker's shared transaction facade.
    const [setting] = await tx.$queryRaw<{ previous: string }[]>`
      SELECT setting AS previous,
        set_config('statement_timeout', LEAST(NULLIF(setting::integer, 0), 5000)::text, true)
      FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'
    `;
    if (!setting) throw new Error("Missing PostgreSQL statement timer");
    const result = await search(tx);
    if (setting.previous === "0" || Number(setting.previous) > 5000) {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${setting.previous}, true)`;
    }
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 });
}

// Upload labels are editable descriptions. Reserved origins require a
// resolver even when their binding is missing. Regardless of the label,
// any actual binding or dependency also forces full resolution.
function direct(projectId: string) {
  // These sets are constant for the transaction. Keep them uncorrelated to
  // avoid probing two connector indexes for every current document.
  return Prisma.sql`(
    v.lineage_json IS NULL
    AND (v.source_label IS NULL OR v.source_label NOT IN ('google_drive', 'notion', 'generated_by_socrates'))
    AND v.id NOT IN (SELECT f.document_version_id FROM public.project_drive_files f
      WHERE f.project_id = ${projectId}::uuid AND f.document_version_id IS NOT NULL)
    AND v.id NOT IN (SELECT r.document_version_id FROM public.project_notion_resources r
      WHERE r.project_id = ${projectId}::uuid AND r.document_version_id IS NOT NULL)
  )`;
}

// Small explicit scopes are cheaper and simpler to check in full. Do not
// inspect every connector binding in a project to read one named document.
const narrow = (input: SparseChunkQuery) => input.documentIds !== undefined && input.documentIds.length <= 64;
const namedComparison = (input: SparseChunkQuery) =>
  input.reserveDocumentMatches === true && narrow(input) && (input.documentIds?.length ?? 0) > 1;

function hosted(permitted: boolean) {
  // Match both identities as a set. A direct LEFT JOIN here can produce a
  // full nested loop when there are many bindings but few connections.
  return Prisma.sql`(
    v.lineage_json IS NULL AND (v.source_label IS NULL OR v.source_label NOT IN ('notion', 'generated_by_socrates'))
    AND (v.id, v.document_id) IN (SELECT id, document_id FROM hosted_drive
      WHERE document_id IS NOT NULL ${permitted ? Prisma.sql`AND permitted` : Prisma.empty})
  )`;
}

function versionScope({ projectId, actorUserId, documentIds }: SparseChunkQuery) {
  const explicit = documentIds === undefined ? Prisma.empty : Prisma.sql`
    AND d.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(documentIds)}::jsonb))
  `;
  return Prisma.sql`
    FROM public.documents d
    JOIN public.document_versions v ON v.id = d.current_version_id
      AND v.document_id = d.id AND v.project_id = d.project_id
    WHERE d.project_id = ${projectId}::uuid AND d.archived_at IS NULL
      AND d.current_version_id IS NOT NULL AND v.status IN ('ready', 'partial')
      AND (d.visibility = 'shared_with_client' OR EXISTS (
        SELECT 1 FROM public.project_members member WHERE member.project_id = ${projectId}::uuid
          AND member.user_id = ${actorUserId}::uuid AND member.is_active AND member.project_role IN ('manager', 'dev')
      ))
      ${explicit}
  `;
}

// Resolve every remaining provider, generated version and non-plain source
// before computing corpus statistics. The direct and single hosted Drive
// branches stay in PostgreSQL.
async function authorizeDependencies(tx: Db, input: SparseChunkQuery): Promise<Version[]> {
  const { projectId, actorUserId } = input;
  const visible: Version[] = [];
  let cursor: string | undefined;
  for (;;) {
    const rows: Candidate[] = await tx.$queryRaw<Candidate[]>(Prisma.sql`
      ${narrow(input) ? Prisma.empty : Prisma.sql`WITH ${hostedDriveScope(projectId)}`}
      SELECT d.id AS "documentId", v.id AS id, v.parse_revision AS revision,
        (v.lineage_json IS NOT NULL OR v.source_label IS NOT DISTINCT FROM 'generated_by_socrates') AS derived
      ${versionScope(input)}
        ${narrow(input) ? Prisma.empty : Prisma.sql`AND NOT ${hosted(false)} AND NOT ${direct(projectId)}`}
        ${cursor ? Prisma.sql`AND d.id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY d.id LIMIT ${pageSize}
    `);
    // Provider documents without a lineage payload have no parent graph.
    // Resolve derived ones separately
    // to keep their transitive closure outside the ordinary page's ref budget.
    for (const derived of [false, true]) {
      const group = rows.filter(row => row.derived === derived);
      const size = derived ? 32 : pageSize;
      for (let start = 0; start < group.length; start += size) {
        const batch = group.slice(start, start + size);
        const allowed = await authorizeSharedDocumentRead(tx, projectId, actorUserId, batch.map(({ id, revision }) =>
          [{ kind: "document_version", id, revision }]));
        for (let j = 0; j < batch.length; j++) {
          if (allowed[j]) visible.push({ id: batch[j].id, revision: batch[j].revision });
        }
      }
    }
    if (rows.length < pageSize) break;
    cursor = rows[rows.length - 1].documentId;
  }
  return visible;
}

function eligibleVersions(input: SparseChunkQuery, visible: Version[]) {
  const { projectId } = input;
  const verified = Prisma.sql`SELECT id, revision FROM jsonb_to_recordset(${JSON.stringify(visible)}::jsonb)
    AS x(id uuid, revision integer)`;
  if (narrow(input)) return Prisma.sql`eligible AS (${verified})`;
  return Prisma.sql`
    ${hostedDriveScope(projectId)}, eligible AS (
      SELECT v.id, v.parse_revision AS revision ${versionScope(input)}
        AND (${hosted(true)} OR ${direct(projectId)})
      UNION ALL ${verified}
    )
  `;
}

function rankSql(
  input: SparseChunkQuery, visible: Version[], terms: string[], limit: number, required: number, projectScan: boolean
) {
  const { projectId } = input;
  // The only generated SQL identifiers are ordinals 0..127. Never interpolate
  // user-provided words as SQL syntax or JSON paths. Preserve query order when
  // adding scores to give the same tie behavior as the typed ranker.
  const columns = terms.map((term, i) => ({
    term, frequency: Prisma.raw("f" + i), weight: Prisma.raw("w" + i)
  }));
  const counts = Prisma.join(columns.map(({ term, frequency }) =>
    Prisma.sql`(s.frequencies -> ${term}::text)::integer AS ${frequency}`));
  // The reciprocal document/version join has a tiny estimated row count.
  // Projecting every term there serializes the expensive JSONB lookups. A
  // separate scan lets PostgreSQL distribute that projection when possible.
  // Only the project-local map projection runs on scan workers. No
  // statistics, ranking or cutoff occur until the authorized version set
  // and all four chunk identities match. A missing or stale map still
  // invalidates the entire authorized population. Building a second UUID
  // dictionary duplicated this join for every passage.
  const indexed = Prisma.sql`s.format = 2 AND s.frequencies IS NOT NULL`;
  const maps = projectScan ? Prisma.sql`(
    SELECT s.chunk_id, s.project_id, s.document_version_id, s.parse_revision,
           s.token_length, (${indexed}) AS indexed, ${counts}
    FROM public.sparse_chunk_index s
    WHERE s.project_id = ${projectId}::uuid
    OFFSET 0
  ) s` : Prisma.sql`public.sparse_chunk_index s`;
  const projected = projectScan ? Prisma.join(columns.map(({ frequency }) => Prisma.sql`s.${frequency}`)) : counts;
  const frequencies = Prisma.join(columns.map(({ frequency }) =>
    Prisma.sql`count(${frequency})::double precision AS ${frequency}`));
  const weights = Prisma.join(columns.map(({ frequency, weight }) =>
    Prisma.sql`ln(1.0 + (n - ${frequency} + 0.5) / (${frequency} + 0.5)) AS ${weight}`));
  // Skip the BM25 arithmetic for absent terms without changing the addition order.
  const score = Prisma.join(columns.map(({ frequency, weight }) =>
    Prisma.sql`(CASE WHEN ${frequency} IS NULL THEN 0::double precision ELSE ${weight} * ${frequency} * 2.2::double precision / (${frequency} + norm) END)`), " + ");
  // Required identifiers are the first ordinals. They restrict results only
  // after the full authorized population has supplied all term statistics.
  const predicate = Prisma.join(columns.slice(0, required || columns.length)
    .map(({ frequency }) => Prisma.sql`${frequency} IS NOT NULL`), required ? " AND " : " OR ");
  const reserve = namedComparison(input);
  const matches = Prisma.sql`SELECT a.id, ${reserve ? Prisma.sql`a.document_version_id, ` : Prisma.empty}${score} AS score
      FROM authorized a
      CROSS JOIN LATERAL (
        SELECT 1.2::double precision *
          (0.25::double precision + 0.75::double precision * a.token_length / NULLIF(w.mean_length, 0)) AS norm
      ) normalization
      WHERE w.complete AND (${predicate})`;
  const shortlist = reserve ? reserveNamedMatches(matches, Prisma.sql`score DESC, id`, limit) : Prisma.sql`${matches}
      ORDER BY score DESC, a.id LIMIT ${limit}`;
  return Prisma.sql`
    WITH ${eligibleVersions(input, visible)}, authorized AS MATERIALIZED (
      SELECT c.id, ${reserve ? Prisma.sql`c.document_version_id, ` : Prisma.empty}s.token_length,
             COALESCE(${projectScan ? Prisma.sql`s.indexed` : indexed}, false) AS indexed,
             ${projected}
      FROM eligible a
      JOIN public.document_chunks c ON c.document_version_id = a.id
        AND c.parse_revision = a.revision AND c.project_id = ${projectId}::uuid
      LEFT JOIN ${maps} ON s.chunk_id = c.id
        AND s.document_version_id = a.id AND s.parse_revision = a.revision AND s.project_id = c.project_id
    ), stats AS (
      SELECT count(*)::double precision AS n, avg(token_length::double precision) AS mean_length,
             COALESCE(bool_and(indexed), true) AS complete, ${frequencies}
      FROM authorized
    ), weights AS MATERIALIZED (
      SELECT complete, mean_length, ${weights} FROM stats
    )
    SELECT w.complete, hit.id, hit.score
    FROM weights w
    LEFT JOIN LATERAL (
      ${shortlist}
    ) hit ON true
    ORDER BY hit.score DESC, hit.id
  `;
}

async function rankAuthorized(tx: Db, input: SparseChunkQuery, visible: Version[], terms: string[], limit: number, required: number) {
  const run = (projectScan: boolean) =>
    tx.$queryRaw<Ranked[]>(rankSql(input, visible, terms, limit, required, projectScan));
  return scopedPlan(tx, input, "public.sparse_chunk_index", run);
}

async function scopedPlan<T>(tx: Db, input: SparseChunkQuery, relation: "public.sparse_chunk_index" | "public.document_chunks",
  run: (scan: boolean) => Promise<T>) {
  if (narrow(input)) return run(false);
  // The version and its owning document point to each other. Treating those
  // comparisons as independent made the planner estimate four passages for
  // a 40,000-row project, then issue a random lookup for every passage. Favor
  // set joins for this statement alone. Named scopes keep indexed lookups.
  // The necessary one-row lateral output can still incur a synthetic cost
  // penalty on PostgreSQL 17. Keep that penalty from triggering JIT on hosts
  // with a compiler, which would add latency to a short, interactive query.
  // The compact frequency projection can benefit from one worker. Full-text
  // search still constructs an eligibility map and requires a larger table.
  // Respect the server's minimum scan size and worker limits.
  // A generic plan cannot use project selectivity and can lose the Gather
  // after repeated calls. Plan project scans for the current parameters and
  // leave an explicitly generic caller on the direct join.
  type Planner = { nested: string; jit: string; setup: string; transfer: string; mode: string; scan: boolean };
  const [setting] = await tx.$queryRaw<Planner[]>`
    WITH prior AS MATERIALIZED (
      SELECT current_setting('enable_nestloop') AS nested, current_setting('jit') AS jit,
        current_setting('parallel_setup_cost') AS setup, current_setting('parallel_tuple_cost') AS transfer,
        current_setting('plan_cache_mode') AS mode,
        ${input.documentIds === undefined} AND current_setting('plan_cache_mode') <> 'force_generic_plan'
          AND current_setting('max_parallel_workers_per_gather')::int >= 2
          AND current_setting('max_parallel_workers')::int >= 2
          AND pg_relation_size(${relation}::regclass) >=
            ${relation === "public.sparse_chunk_index" ? 1 : 3}::bigint *
              pg_size_bytes(current_setting('min_parallel_table_scan_size')) AS scan
    )
    SELECT prior.*, set_config('enable_nestloop', 'off', true) AS joins, set_config('jit', 'off', true) AS compiler,
      CASE WHEN scan THEN set_config('plan_cache_mode', 'force_custom_plan', true) END AS cache,
      CASE WHEN scan THEN set_config('parallel_setup_cost', LEAST(setup::float8, 200)::text, true) END AS startup,
      CASE WHEN scan THEN set_config('parallel_tuple_cost', LEAST(transfer::float8, 0.005)::text, true) END AS tuples
    FROM prior
  `;
  if (!setting) throw new Error("Missing PostgreSQL planner setting");
  const rows = await run(setting.scan);
  // SQL errors abort the transaction and roll back its local settings. On a
  // successful lookup restore them before any caller or lineage work runs.
  if (setting.scan || setting.nested !== "off" || setting.jit !== "off") {
    await tx.$queryRaw`SELECT set_config('enable_nestloop', ${setting.nested}, true) AS joins,
      set_config('jit', ${setting.jit}, true) AS compiler
      ${setting.scan ? Prisma.sql`,
        set_config('plan_cache_mode', ${setting.mode}, true) AS cache,
        set_config('parallel_setup_cost', ${setting.setup}, true) AS startup,
        set_config('parallel_tuple_cost', ${setting.transfer}, true) AS tuples` : Prisma.empty}`;
  }
  return rows;
}

// A pending row can prove that ranking the whole corpus would fail.
// Select a small page via the existing partial index. A stale, hidden or
// foreign pending row proves nothing. In that case do the full query,
// including its completeness check, as usual. Use the same snapshot.
async function hasVisibleBacklog(tx: Db, input: SparseChunkQuery) {
  if (input.documentIds !== undefined) return false;
  // Filter dormant revisions after the limit. Binding each pending version
  // before joining its current document keeps the lookup bounded and avoids
  // a full lineage walk for archived or superseded rows. A current row still
  // needs the complete actor and dependency checks below.
  const rows = await tx.$queryRaw<Array<{ id: string; version: string; revision: number }>>`
    WITH pending AS MATERIALIZED (
      SELECT s.chunk_id, s.document_version_id, s.parse_revision, s.project_id
      FROM public.sparse_chunk_index s
      WHERE s.project_id = ${input.projectId}::uuid AND s.format = 0
      ORDER BY s.document_version_id, s.parse_revision, s.chunk_id LIMIT 16
    ), current_versions AS MATERIALIZED (
      SELECT p.chunk_id AS id, p.project_id, v.document_id,
             v.id AS version, v.parse_revision AS revision
      FROM pending p
      JOIN public.document_versions v ON v.id = p.document_version_id AND v.project_id = p.project_id
        AND v.parse_revision = p.parse_revision AND v.status IN ('ready', 'partial')
    )
    SELECT x.id, x.version, x.revision
    FROM current_versions x
    JOIN public.documents d ON d.id = x.document_id AND d.project_id = x.project_id
      AND d.current_version_id = x.version AND d.archived_at IS NULL
    JOIN public.document_chunks c ON c.id = x.id AND c.project_id = x.project_id
      AND c.document_version_id = x.version AND c.parse_revision = x.revision
  `;
  if (!rows.length) return false;
  const allowed = await authorizeSharedDocumentRead(tx, input.projectId, input.actorUserId,
    rows.map(({ id, version, revision }) => [{ kind: "document_chunk", id, hash: version, revision }]));
  return allowed.some(Boolean);
}

/**
 * Score only currently authorized chunks, using that same population for N,
 * document frequency, length normalization, and top-k. A dirty authorized
 * chunk invalidates the entire ranking. Consumers must reauthorize before
 * displaying or reusing evidence after the snapshot ends.
 */
export async function searchAuthorizedSparseChunks(
  prisma: PrismaClient, input: SparseChunkQuery
): Promise<SparseChunkResult> {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("Invalid sparse result limit");
  if (input.documentIds?.length === 0 || input.requiredIdentifiers?.length === 0 || !input.actorUserId) {
    return { status: "ready", hits: [] };
  }
  const identifiers = input.requiredIdentifiers === undefined ? [] : input.requiredIdentifiers;
  if (!Array.isArray(identifiers) || identifiers.length > 128) throw new RangeError("Invalid sparse identifier count");
  const required = new Set(identifiers.map(value => sparseIdentifierKey(value, tokenizeSparseSelective)));
  // Required keys occupy the first ordinal positions. They count once toward
  // score, and every key must occur in the same chunk before the top-k cutoff.
  const terms = [...new Set([...required, ...sparseQueryTerms(input.query, tokenizeSparseSelective)])].slice(0, 128);
  if (!terms.length) return { status: "ready", hits: [] };
  return searchSnapshot(prisma, async tx => {
    // Full membership, organization, actor and live session checks from the
    // same resolver that will inspect provider and derived sources.
    const [active] = await authorizeSharedDocumentRead(tx, input.projectId, input.actorUserId, [[]]);
    if (!active) return { status: "ready" as const, hits: [] };
    if (await hasVisibleBacklog(tx, input)) return { status: "incomplete" as const };
    const visible = await authorizeDependencies(tx, input);
    const rows = await rankAuthorized(tx, input, visible, terms, limit, required.size);
    if (!rows[0]?.complete) return { status: "incomplete" as const };
    const hits: SparseHit[] = [];
    for (const { id, score } of rows) {
      if (!id) continue;
      if (score === null || !Number.isFinite(score) || score <= 0) throw new Error("Invalid sparse result");
      hits.push({ id, score });
    }
    // Defense in depth. Fail the whole rank if the full resolver disagrees.
    const allowed = await authorizeSharedDocumentRead(tx, input.projectId, input.actorUserId,
      hits.map(({ id }) => [{ kind: "document_chunk", id }]));
    if (allowed.length !== hits.length || !allowed.every(Boolean)) return { status: "incomplete" as const };
    return { status: "ready" as const, hits };
  });
}

type AlternateQuery = Pick<SparseChunkQuery, "projectId" | "actorUserId" | "query" | "documentIds"> & (
  | { method: "text"; includeRecent: boolean; reserveDocumentMatches?: boolean }
  | { method: "vector"; embedding: number[]; limit: number; minScore: number }
);
type AlternateHits = { ranked: string[]; recent: string[] };

function alternateSql(input: AlternateQuery, visible: Version[], projectScan: boolean) {
  const current = Prisma.sql`
    FROM eligible a JOIN public.document_chunks c ON c.document_version_id = a.id
      AND c.parse_revision = a.revision AND c.project_id = ${input.projectId}::uuid
  `;
  if (input.method === "vector") {
    if (input.embedding.length !== 1536 || !input.embedding.every(Number.isFinite) ||
        !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000 || !Number.isFinite(input.minScore)) {
      throw new RangeError("Invalid scoped vector request");
    }
    // Materialize only distances, never an approximate top-k across actors.
    return Prisma.sql`
      WITH ${eligibleVersions(input, visible)}, distances AS MATERIALIZED (
        SELECT c.id, c.embedding OPERATOR(extensions.<=>) ${JSON.stringify(input.embedding)}::extensions.vector AS distance
        ${current} WHERE c.embedding IS NOT NULL
      )
      SELECT ARRAY(SELECT id FROM distances WHERE 1 - distance >= ${input.minScore}
        ORDER BY distance, id LIMIT ${input.limit}) AS ranked, ARRAY[]::uuid[] AS recent
    `;
  }
  const query = buildRecallPreservingWebsearchQuery(input.query);
  // Only authorized rows are eligible for either cutoff. On large projects
  // project each authorized score on its scan worker. Keep the positional
  // vectors out of the parallel exchange and fetch them for the 48 finalists.
  const score = Prisma.sql`ts_rank(c.lexical_search_vector, websearch_to_tsquery('english', ${query}), 1)`;
  const matches = Prisma.sql`c.lexical_search_vector @@ websearch_to_tsquery('english', ${query})`;
  if (query && projectScan) {
    // Keep the positional vector out of the parallel result. The same
    // eligible population supplies both cutoffs, including non-matches
    // in recency. Only the 48 finalists need their positions looked up.
    return Prisma.sql`
      WITH ${eligibleVersions(input, visible)}, candidates AS MATERIALIZED (
        SELECT scored.id, scored.created_at, scored.score
        FROM (
          SELECT c.id, c.created_at, c.document_version_id, c.parse_revision,
            CASE WHEN ${matches} THEN ${score} END AS score
          FROM public.document_chunks c
          WHERE c.project_id = ${input.projectId}::uuid
            AND c.parse_revision = (
              (SELECT jsonb_object_agg(id::text, revision) FROM eligible) -> c.document_version_id::text
            )::integer
          OFFSET 0
        ) scored JOIN eligible a ON a.id = scored.document_version_id AND a.revision = scored.parse_revision
      )
      SELECT ARRAY(
        SELECT top.id FROM (
          SELECT id, score, created_at FROM candidates WHERE score IS NOT NULL
          ORDER BY score DESC, created_at DESC, id LIMIT 48
        ) top
        CROSS JOIN LATERAL (
          SELECT c.lexical_search_vector FROM public.document_chunks c
          WHERE c.id = top.id AND c.project_id = ${input.projectId}::uuid LIMIT 1
        ) hit
        ORDER BY top.score DESC, ts_rank_cd(hit.lexical_search_vector, websearch_to_tsquery('english', ${query})) DESC,
          top.created_at DESC, top.id
      ) AS ranked,
      ${input.includeRecent ? Prisma.sql`ARRAY(
        SELECT id FROM candidates ORDER BY created_at DESC, id LIMIT 120
      )` : Prisma.sql`ARRAY[]::uuid[]`} AS recent`;
  }
  // Bound the expensive positional refinement even for large tied groups.
  const reserve = namedComparison(input);
  const matchingText = Prisma.sql`SELECT c.id, ${reserve ? Prisma.sql`c.document_version_id, ` : Prisma.empty}c.created_at, c.lexical_search_vector,
        ${score} AS score
      ${current} WHERE ${matches}`;
  const shortlist = reserve ? reserveNamedMatches(matchingText, Prisma.sql`score DESC, created_at DESC, id`, 48)
    : Prisma.sql`${matchingText}
      ORDER BY score DESC, c.created_at DESC, c.id LIMIT 48`;
  const ranked = query ? Prisma.sql`ARRAY(
    SELECT shortlist.id FROM (
      ${shortlist}
    ) shortlist ORDER BY shortlist.score DESC,
        ts_rank_cd(shortlist.lexical_search_vector, websearch_to_tsquery('english', ${query})) DESC,
        shortlist.created_at DESC, shortlist.id
  )` : Prisma.sql`ARRAY[]::uuid[]`;
  const recent = input.includeRecent ? Prisma.sql`ARRAY(
    SELECT c.id ${current} ORDER BY c.created_at DESC, c.id LIMIT 120
  )` : Prisma.sql`ARRAY[]::uuid[]`;
  return Prisma.sql`WITH ${eligibleVersions(input, visible)} SELECT ${ranked} AS ranked, ${recent} AS recent`;
}

/** Use the same version eligibility before every fallback limit. No sparse
 * postings are required, so this remains usable during a legacy backfill. */
export async function searchAuthorizedAlternateChunks(prisma: PrismaClient, input: AlternateQuery): Promise<AlternateHits> {
  const empty: AlternateHits = { ranked: [], recent: [] };
  if (!input.actorUserId || input.documentIds?.length === 0) return empty;
  return searchSnapshot(prisma, async tx => {
    const [active] = await authorizeSharedDocumentRead(tx, input.projectId, input.actorUserId, [[]]);
    if (!active) return empty;
    const visible = await authorizeDependencies(tx, input);
    const run = (scan: boolean) => tx.$queryRaw<AlternateHits[]>(alternateSql(input, visible, scan));
    const [hits] = input.method === "text" && input.documentIds === undefined
      ? await scopedPlan(tx, input, "public.document_chunks", run) : await run(false);
    if (!hits) throw unavailableEvidence();
    const ids = [...new Set([...hits.ranked, ...hits.recent])];
    const allowed = await authorizeSharedDocumentRead(tx, input.projectId, input.actorUserId,
      ids.map(id => [{ kind: "document_chunk", id }]));
    if (allowed.length !== ids.length || !allowed.every(Boolean)) throw unavailableEvidence();
    return hits;
  });
}
