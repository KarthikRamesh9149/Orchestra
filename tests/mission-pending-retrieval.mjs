// Opt-in diagnostic for a full-text search while the secondary index is pending.
// The imported supervisor only accepts a newly created private socket cluster.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setup, documentService, elapsed } from "./fixtures/sparse-postgres.mjs";
import { buildScaleFixture, seedSql } from "../scripts/desktop/benchmark-scale-native.mjs";
import { Prisma } from "@prisma/client";
import { transactionClient } from "../src/lib/jobs/postgres-worker.ts";
import { searchAuthorizedAlternateChunks } from "../src/lib/retrieval/sparse/postgres.ts";

const summarize = list => [...list].sort((a, b) => a - b)[Math.ceil(list.length / 2) - 1];
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function watch(db, state) {
  return new Proxy(db, { get(target, key) {
    if (key === "$transaction") return (fn, options) =>
      target.$transaction(tx => fn(watch(tx, state)), options);
    if (key !== "$queryRaw") return Reflect.get(target, key, target);
    return async (...args) => {
      const statement = Array.isArray(args[0]) ? Prisma.sql(args[0], ...args.slice(1)) : args[0];
      const sql = statement?.text ?? "";
      const graph = sql.includes("direct chunk graph");
      const tag = graph ? "chunkAccess" : sql.includes("weights AS MATERIALIZED") ? "rank" : sql.includes("ts_rank(") ? "fulltext" :
        sql.includes("s.format = 0") ? "pending" : sql.includes("AS derived") ? "scope" :
        sql.includes("strpos(") ? "title" : "other";
      const start = performance.now();
      const result = await target.$queryRaw(...args);
      state.times[tag] = (state.times[tag] ?? 0) + elapsed(start);
      // Inspect the custom plan separately from the timed observations. A
      // warmed generic plan can hide a new-process scan of the whole project.
      if (state.explain && (graph || ["rank", "fulltext", "pending"].includes(tag))) {
        const requested = graph ? statement.values.find(value => Array.isArray(value))?.length : null;
        if (graph) assert.ok(requested > 0, "missing bounded chunk ID input");
        const label = graph ? tag + requested : tag;
        if (graph && state.plans[label]) return result;
        const [plan] = await target.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, TIMING FALSE, FORMAT JSON) ${statement}`);
        const data = plan["QUERY PLAN"][0];
        const nodes = [];
        let chunkLoops = 0;
        function inspect(n, depth) {
          if (graph && n["Relation Name"] === "document_chunks") chunkLoops = Math.max(chunkLoops, n["Actual Loops"]);
          if (depth < 6 || n["Actual Loops"] > 10 || n["Actual Rows"] > 100) {
            nodes.push([depth, n["Node Type"], n["Relation Name"], n["Index Name"],
              n["Plan Rows"], n["Actual Rows"], n["Actual Loops"], n["Shared Hit Blocks"], n["Shared Read Blocks"]]);
          }
          for (const child of n.Plans ?? []) inspect(child, depth + 1);
        }
        inspect(data.Plan, 0);
        state.plans[label] = { ms: data["Execution Time"], nodes, ...(graph ? { requested, chunkLoops } : {}) };
      }
      return result;
    };
  } });
}

test("fresh native population retains the expected evidence while indexing is pending", async t => {
  const { db, sql, orgId, owner } = setup(t);
  const projectId = randomUUID();
  await db.project.create({ data: { id: projectId, orgId, slug: "pending", name: "Pending", status: "active", createdBy: owner } });
  await db.projectMember.create({ data: { projectId, userId: owner, projectRole: "manager", isActive: true } });
  const fixture = buildScaleFixture({ documents: 10000, chunksPerDocument: 4 }, projectId, owner, randomUUID());
  sql(seedSql(fixture, randomUUID()));
  // Three local decoys use an archived document, a previous version and
  // an old parse. Count them separately from the live 40,000-row corpus.
  const allPending = () => Number(sql(`SELECT count(*) FROM sparse_chunk_index WHERE project_id = '${projectId}' AND format = 0`));
  const pending = () => Number(sql(`SELECT count(*) FROM sparse_chunk_index s
    JOIN document_versions v ON v.id=s.document_version_id AND s.parse_revision=v.parse_revision AND v.project_id=s.project_id
    JOIN documents d ON d.id=v.document_id AND d.current_version_id=v.id AND d.project_id=s.project_id
    WHERE s.project_id='${projectId}' AND s.format=0 AND d.archived_at IS NULL`));
  assert.equal(allPending(), 40003);
  assert.equal(pending(), 40000);
  const state = { times: {}, plans: {}, explain: false };
  const service = documentService(watch(db, state));
  for (const [i, item] of fixture.cases.entries()) {
    const pair = await db.$transaction(async tx => {
      const lookup = async workers => {
        await tx.$queryRaw`SELECT set_config('max_parallel_workers_per_gather', ${workers}, true)`;
        const start = performance.now();
        const result = await searchAuthorizedAlternateChunks(transactionClient(tx), {
          projectId, actorUserId: owner, method: "text", includeRecent: true, query: item.question
        });
        return { ms: elapsed(start), result };
      };
      const directFirst = i % 2 === 0;
      const a = await lookup(directFirst ? "0" : "2");
      const b = await lookup(directFirst ? "2" : "0");
      assert.deepEqual(a.result, b.result);
      assert.equal(a.result.recent.length, 120);
      assert([...a.result.ranked, ...a.result.recent].every(id => !fixture.forbidden.includes(id)));
      return { directMs: directFirst ? a.ms : b.ms, plannedMs: directFirst ? b.ms : a.ms, shortlist: digest(a.result) };
    }, { isolationLevel: "RepeatableRead", timeout: 15000 });
    const observations = [];
    const repeats = [0, 2].includes(i) ? 8 : 1;
    let first;
    for (let n = 0; n < repeats; n++) {
      state.times = {};
      const start = performance.now();
      const rows = await service.findSocratesV1DocumentEvidence(projectId, item.question, true, owner);
      observations.push({ ms: elapsed(start), ...state.times });
      assert(item.expected.every(id => rows.some(x => x.id === id)), item.name);
      assert(rows.every(x => !fixture.forbidden.includes(x.id)), item.name);
      const ids = rows.map(x => x.id);
      if (first) assert.deepEqual(ids, first);
      first = ids;
    }
    t.diagnostic(JSON.stringify({ name: item.name, ids: digest(first), pair, observations, medianMs: summarize(observations.map(o => o.ms)) }));
    if (i === 0) {
      state.explain = true;
      await service.findSocratesV1DocumentEvidence(projectId, item.question, true, owner);
      t.diagnostic(JSON.stringify(state.plans));
      state.explain = false;
      const checks = Object.values(state.plans).filter(plan => plan.requested);
      assert.ok(checks.length > 0, "the chunk authorization probe did not run");
      for (const { requested, chunkLoops } of checks) {
        assert.ok(chunkLoops > 0 && chunkLoops <= requested,
          `Chunk authorization performed ${chunkLoops} scans for ${requested} requested IDs`);
      }
    }
  }
  assert.equal(allPending(), 40003);
  assert.equal(pending(), 40000);
});
