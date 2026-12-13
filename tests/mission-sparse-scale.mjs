// Opt-in sibling of the SQL fixture. Never accepts connection details, file
// paths or external inputs. Both distributions use existing synthetic oracles.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { buildScaleFixture, durableProfile, seedSql } from "../scripts/desktop/benchmark-scale-native.mjs";
import { batches, controls, extraSql, parseOptions } from "../scripts/desktop/mission-load-model.mjs";
import { SocratesService } from "../src/modules/socrates/service.ts";
import { drainSparseChunkIndex, searchAuthorizedSparseChunks } from "../src/lib/retrieval/sparse/postgres.ts";
import { sparseDocumentTerms, sparseQueryTerms, sparseBm25Score, sparseIdf,
  tokenizeSparseSelective } from "../src/lib/retrieval/sparse/index.ts";

const elapsed = start => +(performance.now() - start).toFixed(3);

// A full 40,000-passage in-memory index exceeds the reference index's safety
// bounds. Retain frequencies only for these questions. Use the exact same
// analyzer and weights, with every eligible manager-visible row contributing.
function reference(rows, questions) {
  const frequency = new Map();
  for (const { terms } of questions) for (const term of terms) {
    frequency.set(term, { df: 0, values: new Uint32Array(rows.length) });
  }
  const lengths = new Uint32Array(rows.length);
  let total = 0;
  rows.forEach((row, i) => {
    const { length, counts } = sparseDocumentTerms(row, { tokenize: tokenizeSparseSelective, titleWeight: 2 });
    total += length;
    lengths[i] = length;
    for (const [term, entry] of frequency) {
      const tf = counts.get(term);
      if (!tf) continue;
      entry.df++;
      entry.values[i] = tf;
    }
  });
  return questions.map(({ terms, target }) => {
    const index = rows.findIndex(r => r.id === target);
    assert(index >= 0);
    const scores = new Float64Array(rows.length);
    const weights = terms.map(term => {
      const { df, values } = frequency.get(term);
      const idf = df ? sparseIdf(rows.length, df) : 0;
      const partial = i => values[i] ? sparseBm25Score(values[i], lengths[i], total / rows.length, idf) : 0;
      for (let i = 0; i < rows.length; i++) scores[i] += partial(i);
      return { term, df, tf: values[index], contribution: partial(index) };
    });
    const hits = rows.map(({ id }, i) => ({ id, score: scores[i] })).filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 100);
    return { hits, weights, score: scores[index] };
  });
}

// Explain an untimed repetition inside its exact scoring transaction. This
// preserves the runtime role, snapshot, project and local planner settings.
// Neither the bound values nor the raw plan are emitted.
function observe(db, observations) {
  return new Proxy(db, { get(target, key) {
    if (key === "$transaction") return (fn, options) =>
      target.$transaction(tx => fn(observe(tx, observations)), options);
    if (key === "$queryRaw") return async (...args) => {
      const start = performance.now();
      const result = await target.$queryRaw(...args);
      const text = args[0]?.text;
      if (text?.includes("weights AS MATERIALIZED")) {
        observations.rankMs = elapsed(start);
        if (observations.capture) observations.plan = await planSummary(target, args[0]);
      }
      if (text?.includes("strpos(")) observations.titlesMs = elapsed(start);
      return result;
    };
    return Reflect.get(target, key, target);
  } });
}

async function planSummary(tx, statement) {
  const [out] = await tx.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) ${statement}`);
  const plan = out["QUERY PLAN"][0];
  const nodes = [];
  function collect(n) {
    if (n["Actual Rows"] >= 100 || n["Actual Loops"] >= 100 || n === plan.Plan) {
      nodes.push({ kind: n["Node Type"], relation: n["Relation Name"] ?? n["CTE Name"],
        index: n["Index Name"], estimated: n["Plan Rows"], actual: n["Actual Rows"],
        loops: n["Actual Loops"], reads: n["Shared Read Blocks"], hits: n["Shared Hit Blocks"],
        temp: n["Temp Written Blocks"], heap: n["Heap Fetches"] });
    }
    for (const child of n.Plans ?? []) collect(child);
  }
  collect(plan.Plan);
  return { ms: plan["Execution Time"], nodes };
}

export async function prepareSparseScale(t, { db, sql, orgId, owner }, distribution) {
  assert(["native", "load"].includes(distribution));
  const settings = JSON.parse(sql(`SELECT json_object_agg(name,current_setting(name)) FROM pg_settings
    WHERE name IN ('fsync','full_page_writes','synchronous_commit','wal_level',
      'min_wal_size','max_wal_size','wal_compression','shared_buffers','work_mem')`));
  assert(durableProfile(settings));
  assert.equal(settings.max_wal_size, "192MB");
  assert.equal(settings.min_wal_size, "64MB");
  assert.equal(settings.wal_compression, "pglz");
  const projectId = randomUUID();
  const options = parseOptions(["--documents", "10000"]);
  await db.project.create({ data: { id: projectId, orgId, slug: "scale", name: "Scale", status: "active", createdBy: owner } });
  await db.projectMember.create({ data: { projectId, userId: owner, projectRole: "manager", isActive: true } });
  const fixture = distribution === "load" ? controls(options, projectId, owner) :
    buildScaleFixture({ documents: 10000, chunksPerDocument: 4 }, projectId, owner, randomUUID());
  const sizes = () => JSON.parse(sql(`SELECT json_build_object('databaseBytes',pg_database_size(current_database()),
    'writtenWal',pg_wal_lsn_diff(pg_current_wal_insert_lsn(),'0/0'::pg_lsn),
    'retainedWal',(SELECT sum(size) FROM pg_ls_waldir()),
    'indexBytes',pg_total_relation_size('sparse_chunk_index') + pg_total_relation_size('sparse_chunk_terms'),
    'supportBytes',pg_relation_size('sparse_chunk_eligibility') + pg_relation_size('sparse_active_title_prefix'))`));
  const start = performance.now();
  sql(seedSql(fixture, randomUUID()));
  if (distribution === "load") {
    for (const batch of batches(options)) sql(extraSql(batch, projectId, owner));
    sql("ANALYZE documents; ANALYZE document_versions; ANALYZE document_sections; ANALYZE document_chunks;");
  }
  const seedMs = elapsed(start);
  const before = sizes();
  const begin = performance.now();
  const indexed = await drainSparseChunkIndex(db, { projectId, maxBatches: 512 });
  const indexMs = elapsed(begin);
  assert.equal(indexed.processed, 40000);
  sql("ANALYZE sparse_chunk_index; ANALYZE sparse_chunk_terms;");
  t.diagnostic(JSON.stringify({ distribution, settings, seedMs, indexMs, indexed, before, after: sizes() }));
  const rows = await db.$queryRaw`SELECT c.id, d.title, c.content AS text
    FROM documents d JOIN document_versions v ON v.id=d.current_version_id AND v.document_id=d.id AND v.project_id=d.project_id
    JOIN document_chunks c ON c.document_version_id=v.id AND c.project_id=v.project_id AND c.parse_revision=v.parse_revision
    WHERE d.project_id=${projectId}::uuid AND d.archived_at IS NULL AND v.status IN ('ready','partial')`;
  assert.equal(rows.length, 40000);
  const controlsToCheck = [fixture.cases[0], fixture.cases[2]];
  const expected = reference(rows, controlsToCheck.map(item => ({
    terms: sparseQueryTerms(item.question, tokenizeSparseSelective), target: item.expected[0]
  })));
  return { projectId, fixture, controlsToCheck, expected };
}

export async function exerciseSparseScale(t, context, distribution) {
  const { db, owner } = context;
  const { projectId, fixture, controlsToCheck, expected } = await prepareSparseScale(t, context, distribution);
  const observations = {};
  const observed = observe(db, observations);
  for (const [i, item] of controlsToCheck.entries()) {
    const start = performance.now();
    const result = await searchAuthorizedSparseChunks(observed, { projectId, actorUserId: owner, query: item.question });
    const totalMs = elapsed(start);
    const { hits, weights, score } = expected[i];
    assert.equal(result.status, "ready");
    assert.deepEqual(result.hits.map(r => r.id), hits.map(r => r.id));
    assert(result.hits.every((r, j) => Math.abs(r.score - hits[j].score) < 1e-10));
    assert.equal(result.hits[0].id, item.expected[0]);
    const rankMs = observations.rankMs;
    observations.capture = true;
    observations.plan = undefined;
    const replay = await searchAuthorizedSparseChunks(observed, { projectId, actorUserId: owner, query: item.question });
    observations.capture = false;
    assert.deepEqual(replay, result);
    assert(observations.plan);
    t.diagnostic(JSON.stringify({ control: item.name, score, weights, rankMs, totalMs, plan: observations.plan }));
  }
  const service = Object.assign(Object.create(SocratesService.prototype), {
    prisma: observed, env: { SOCRATES_SPARSE_RETRIEVAL: true, GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS: true, OPENAI_EMBEDDING_MODEL: "mock" }
  });
  for (const item of fixture.cases) {
    const probes = [];
    for (let i = 0; i < (controlsToCheck.includes(item) ? 4 : 1); i++) {
      observations.titlesMs = 0;
      observations.rankMs = 0;
      const start = performance.now();
      const found = await service.findSocratesV1DocumentEvidence(projectId, item.question, true, owner);
      probes.push({ totalMs: elapsed(start), rankMs: observations.rankMs, titlesMs: observations.titlesMs });
      assert(item.expected.every(id => found.some(x => x.id === id)), item.name);
      assert(found.every(x => !fixture.forbidden.includes(x.id)), item.name);
      if (item.topicToken) assert(found.length && found.every(x => x.content.includes(item.topicToken)));
    }
    t.diagnostic(JSON.stringify({ service: item.name, probes }));
  }
}
