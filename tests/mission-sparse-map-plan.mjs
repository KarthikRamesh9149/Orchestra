// Opt-in, synthetic-only diagnostic. Use the pinned Node and socket-only
// PostgreSQL tools. No external database, service, corpus or provider.
import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { transactionClient } from "../src/lib/jobs/postgres-worker.ts";
import { searchAuthorizedSparseChunks } from "../src/lib/retrieval/sparse/postgres.ts";
import { elapsed, scalePopulation } from "./fixtures/sparse-postgres.mjs";

async function settings(tx) {
  const [row] = await tx.$queryRaw`
    SELECT current_setting('max_parallel_workers_per_gather') AS workers,
      current_setting('max_parallel_workers') AS available, current_setting('plan_cache_mode') AS mode,
      current_setting('parallel_setup_cost') AS setup, current_setting('parallel_tuple_cost') AS transfer,
      current_setting('jit') AS jit, current_setting('enable_nestloop') AS nested,
      current_setting('statement_timeout') AS deadline
  `;
  return row;
}

// Omit predicates, parameters, IDs and original plan text.
async function explain(tx, statement) {
  const [row] = await tx.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) ${statement}`);
  const plan = row["QUERY PLAN"][0];
  const nodes = [];
  function visit(n) {
    if (n["Workers Planned"] != null || n["Relation Name"] === "sparse_chunk_index" ||
        n["CTE Name"] === "authorized" || n["CTE Name"] === "eligible") {
      nodes.push({ kind: n["Node Type"], name: n["Relation Name"] ?? n["CTE Name"],
        rows: n["Actual Rows"], loops: n["Actual Loops"], planned: n["Workers Planned"],
        launched: n["Workers Launched"], parallel: n["Parallel Aware"] });
    }
    for (const node of n.Plans ?? []) visit(node);
  }
  visit(plan.Plan);
  return { nodes, ms: plan["Execution Time"], reads: plan.Plan["Shared Read Blocks"],
    hits: plan.Plan["Shared Hit Blocks"], temp: plan.Plan["Temp Written Blocks"] };
}

async function rankPair(tx, input, reference, reverse, capture) {
  const prior = await settings(tx);
  assert(+prior.workers > 0 && +prior.available > 0, "requires a parallel-capable test cluster");
  const pair = {};
  let canonical;
  for (const arm of reverse ? ["project", "control"] : ["control", "project"]) {
    // Select the unchanged direct join via the product's serial fallback.
    // Restore the same worker allowance *before* executing either rank.
    if (arm === "control") await tx.$queryRaw`SELECT set_config('max_parallel_workers_per_gather','0',true)`;
    const measured = new Proxy(tx, { get(target, key) {
      if (key !== "$queryRaw") return Reflect.get(target, key, target);
      return async (...args) => {
        const statement = args[0];
        if (!statement?.text?.includes("weights AS MATERIALIZED")) return target.$queryRaw(...args);
        const projected = statement.text.includes("AS indexed,") && statement.text.includes("OFFSET 0");
        assert.equal(statement.text.includes("jsonb_object_agg(id::text, revision) FROM eligible"), false);
        if (arm === "control") {
          assert.equal(projected, false);
          await target.$queryRaw`SELECT set_config('max_parallel_workers_per_gather',${prior.workers},true)`;
        }
        const start = performance.now();
        const rows = await target.$queryRaw(statement);
        pair[arm] = { ms: elapsed(start), projected };
        if (capture) {
          pair[arm].plan = await explain(target, statement);
          const [prepared] = await target.$queryRaw`
            SELECT generic_plans::int AS generic, custom_plans::int AS custom
            FROM pg_prepared_statements WHERE statement = ${statement.text}
          `;
          if (prepared) {
            if (projected) assert.equal(prepared.generic, 0);
            pair[arm].prepared = prepared;
          }
        }
        return rows;
      };
    } });
    const result = await searchAuthorizedSparseChunks(transactionClient(measured), input);
    assert.deepEqual(await settings(tx), prior);
    assert(pair[arm]);
    assert.equal(result.status, "ready");
    assert.equal(result.hits.length, 100);
    assert.deepEqual(result.hits.map(r => r.id), reference.map(r => r.id));
    assert(result.hits.every((r, i) => Math.abs(r.score - reference[i].score) < 1e-10));
    if (canonical) assert.deepEqual(result.hits, canonical);
    canonical = result.hits;
  }
  return pair;
}

for (const distribution of ["native", "load"]) {
  test("project map projection, " + distribution, async t => {
    const { db, owner, projectId, controlsToCheck, expected } = await scalePopulation(t, distribution);
    for (let block = -1; block < 6; block++) {
      for (const q of block % 2 ? [1, 0] : [0, 1]) {
        const input = { projectId, actorUserId: owner, query: controlsToCheck[q].question };
        const reverse = (block + q) % 2 !== 0;
        const pair = await db.$transaction(tx => rankPair(tx, input, expected[q].hits, reverse, block < 0 || block === 5),
          { isolationLevel: "RepeatableRead", timeout: 15000 });
        t.diagnostic(JSON.stringify({ distribution, block, q, reverse, ...pair }));
        // Under this fixture's unmodified PostgreSQL defaults only the
        // larger native maps support a second parallel scan worker.
        // The frequency-only projection also runs on one worker now.
        // Require the old direct join as the paired control in both cases.
        assert.equal(pair.control.projected, false);
        assert.equal(pair.project.projected, true);
        if (block === -1 || block === 5) {
          const planned = pair.project.plan.nodes.filter(n => n.kind === "Gather");
          if (distribution === "native") assert(planned.some(n => n.planned >= 2));
          else assert(planned.some(n => n.planned === 1));
        }
      }
    }
  });
}
