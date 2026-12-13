// Opt-in offline integration with the shipped PostgreSQL tools, Prisma and real migrations.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { createSparseBackfillStep, sparseIndexStatus } from "../src/lib/retrieval/sparse/ingestion.ts";
import { repairLegacyDesktopAttemptsSql } from "../src/desktop/migration-manifest.ts";
import { retryDesktopBrainRefresh, sourceRefreshRequest } from "../src/lib/jobs/source-refresh.ts";
import { PostgresWorker, transactionClient } from "../src/lib/jobs/postgres-worker.ts";
import { authorizeSharedDocumentRead, sealLineage } from "../src/lib/retrieval/lineage.ts";
import { authorizeDocumentEvidence } from "../src/lib/retrieval/source-access.ts";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.ts";
import { buildAuthorizedSparseIndex, tokenizeSparseSelective } from "../src/lib/retrieval/sparse/index.ts";
import { drainSparseChunkIndex, indexSparseChunkBatch, searchAuthorizedAlternateChunks, searchAuthorizedSparseChunks } from "../src/lib/retrieval/sparse/postgres.ts";
import { exerciseNamedComparisonCoverage } from "./mission-named-comparison-postgres.mjs";
import { exerciseScaleRetrievalControls, exerciseSparseService, profileScopedServiceQueries, profileSparseTitles } from "./mission-sparse-service.mjs";

const bin = resolve(".desktop/runtime/native/pgsql/bin");
const projectId = randomUUID(), orgId = randomUUID(), owner = randomUUID(), client = randomUUID(), other = randomUUID();
const scope = { projectId, tenantId: orgId, viewerId: owner, visibilityRevision: "development" };
const database = "postgres";
const seed = `
  INSERT INTO organizations(id,name,slug,updated_at)
    VALUES ('${orgId}','Sparse development','sparse-dev',now()), ('${other}','Foreign','foreign',now());
  INSERT INTO users(id,org_id,email,normalized_email,display_name,global_role,workspace_role_default,updated_at)
    SELECT id::uuid,'${orgId}',email,email,'Synthetic','owner','manager',now()
    FROM (VALUES ('${owner}','manager@sparse.invalid'),('${client}','viewer@sparse.invalid')) x(id,email);
  INSERT INTO projects(id,org_id,name,slug,status,created_by,updated_at)
    VALUES ('${projectId}','${orgId}','Search','search','active','${owner}',now()),
           ('${other}','${other}','Foreign','foreign','active','${owner}',now());
  INSERT INTO project_members(id,project_id,user_id,project_role,is_active,updated_at)
    VALUES (gen_random_uuid(),'${projectId}','${owner}','manager',true,now()),
           (gen_random_uuid(),'${projectId}','${client}','client',true,now());`;

function setup(t) {
  // Unix-domain socket paths have a much smaller limit than the worktree path.
  const root = mkdtempSync("/tmp/orchestra-sparse-");
  const socket = root;
  const data = join(root, "db");
  const env = { PATH: "/usr/bin:/bin", LANG: "C", HOME: root, CHECKPOINT_DISABLE: "1" };
  const run = (cmd, args, input) => execFileSync(join(bin, cmd), args,
    { env, input, timeout: 60_000, maxBuffer: 16 * 1024 ** 2 }).toString().trim();
  const sql = query => run("psql", ["-h", socket, "-U", "builder", "-d", database, "-XqAt", "-v", "ON_ERROR_STOP=1"], query);
  let started = false, db;
  t.after(async () => {
    await db?.$disconnect();
    if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    rmSync(root, { recursive: true, force: true });
  });
  run("initdb", ["-D", data, "-U", "builder", "--no-locale", "-E", "UTF8", "--auth-host=reject", "--auth-local=trust"]);
  appendFileSync(join(data, "postgresql.conf"), `\nlisten_addresses=''\nunix_socket_directories='${socket}'\nunix_socket_permissions=0700\n`);
  if (process.env.ORCHESTRA_SPARSE_SCALE) {
    appendFileSync(join(data, "postgresql.conf"), "max_wal_size='192MB'\nmin_wal_size='64MB'\nwal_compression='pglz'\n");
  }
  run("pg_ctl", ["-D", data, "-l", join(root, "server.log"), "-w", "start"]);
  started = true;
  sql("CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;" +
      "CREATE SCHEMA extensions; ALTER DATABASE postgres SET search_path TO public,extensions;");
  const url = "postgresql://builder@localhost/postgres?connection_limit=6&host=" + encodeURIComponent(socket);
  const deploy = (...args) => execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy", ...args],
    { env: { ...env, DATABASE_URL: url }, timeout: 120_000 });
  const legacy = join(root, "legacy");
  mkdirSync(join(legacy, "migrations"), { recursive: true });
  cpSync("prisma/schema.prisma", join(legacy, "schema.prisma"));
  const migrations = readdirSync("prisma/migrations", { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const applied = () => sql(`SELECT migration_name FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"`).split("\n");
  const applyThrough = (from, through) => {
    for (const name of migrations.slice(from, through)) {
      cpSync(join("prisma/migrations", name), join(legacy, "migrations", name), { recursive: true });
    }
    deploy("--schema", join(legacy, "schema.prisma"));
    assert.deepEqual(applied(), migrations.slice(0, through));
  };
  assert.equal(migrations[85], "20261118120000_deep_research_action_completions");
  assert.equal(migrations[88], "20261213010000_sparse_chunks");
  assert.equal(migrations[92], "20261213050000_message_revision");
  applyThrough(0, 86);
  sql(seed);
  sql(seedBulk(1, false));
  // The old worker charged the first lease but failed its receipt without
  // incrementing attempt_count. Keep cancellation and mismatched controls.
  const requests = Array.from({ length: 6 }, (_, i) => sourceRefreshRequest(projectId, String(i).padStart(16, "0")));
  function priorFailure({ name, payload, idempotencyKey }) {
    sql(`INSERT INTO desktop_jobs(name,idempotency_key,payload,status,attempts,fence,failure_code)
        VALUES ('${name}','${idempotencyKey}','${JSON.stringify(payload)}','failed',1,1,'handler_failed');
      INSERT INTO job_runs(id,job_type,idempotency_key,payload_json,status,finished_at,last_error)
        SELECT gen_random_uuid(),name,idempotency_key,payload,'failed',now(),failure_code FROM desktop_jobs
        WHERE idempotency_key='${idempotencyKey}'`);
  }
  requests.slice(0,5).forEach(priorFailure);
  sql(`INSERT INTO desktop_job_cancellations(job_id) SELECT id FROM desktop_jobs
        WHERE idempotency_key='${requests[1].idempotencyKey}';
      UPDATE job_runs SET payload_json='{}' WHERE idempotency_key='${requests[2].idempotencyKey}';
      UPDATE job_runs SET last_error='other' WHERE idempotency_key='${requests[3].idempotencyKey}';
      UPDATE desktop_jobs SET max_attempts=1 WHERE idempotency_key='${requests[4].idempotencyKey}'`);
  // Compare every field of the original rows across the upgrade. Version
  // lineage is added in migration 87 and must be NULL for an existing source.
  const populated = () => JSON.parse(sql(`SELECT jsonb_build_object(
    'documents', (SELECT jsonb_agg(d ORDER BY d.id) FROM documents d),
    'versions', (SELECT jsonb_agg(to_jsonb(v)-'lineage_json' ORDER BY v.id) FROM document_versions v),
    'chunks', (SELECT jsonb_agg(c ORDER BY c.id) FROM document_chunks c),
    'members', (SELECT jsonb_agg(m ORDER BY m.id) FROM project_members m),
    'grants', (SELECT jsonb_agg(g ORDER BY g.id) FROM organization_memberships g))`));
  const original = populated();
  assert.deepEqual(Object.fromEntries(Object.entries(original).map(([name, rows]) => [name, rows.length])),
    { documents: 1, versions: 1, chunks: 1, members: 2, grants: 2 });
  assert.equal(original.documents[0].current_version_id, original.versions[0].id);
  assert.equal(original.chunks[0].document_version_id, original.versions[0].id);
  assert.deepEqual(original.members.filter(m => m.is_active).map(m => m.project_role).sort(), ["client", "manager"]);
  assert.deepEqual(original.grants.filter(g => g.is_active).map(g => g.user_id).sort(), [owner, client].sort());
  // Exercise both an older unindexed database and one that already published
  // a v1 posting. Migration must never expose half of the old posting list.
  applyThrough(86, 89);
  assert.deepEqual(populated(), original);
  assert.equal(sql("SELECT format FROM sparse_chunk_index"), "0");
  // V1 included the complete ORC-1 identifier and its components. The
  // "Handbook 1" title contributed two tokens, weighted twice for frequency.
  sql(`UPDATE sparse_chunk_index SET format=1,token_length=13;
    INSERT INTO sparse_chunk_terms(project_id,term,chunk_id,frequency)
      SELECT project_id,term,chunk_id,frequency FROM sparse_chunk_index
      CROSS JOIN (VALUES ('handb',2),('1',4),('deliv',1),('queue',1),('item',1),('=orc-1',1),
        ('orc',1),('polic',1),('team',1),('sched',1),('plann',1)) AS posting(term,frequency);`);
  const v1 = JSON.parse(sql(`SELECT jsonb_build_array(i.chunk_id,i.token_length,jsonb_object_agg(t.term,t.frequency))
    FROM sparse_chunk_index i JOIN sparse_chunk_terms t USING(chunk_id,project_id)
    WHERE i.format=1 GROUP BY i.chunk_id`));
  deploy();
  assert.deepEqual(applied(), migrations);
  priorFailure(requests[5]); // Current-schema mismatches must stay blocked.
  const snapshotJobs = () => sql("SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM desktop_jobs j");
  const queue = snapshotJobs();
  for (let restart = 0; restart < 2; restart++) {
    sql(repairLegacyDesktopAttemptsSql);
    assert.equal(snapshotJobs(), queue);
    assert.equal(sql("SELECT string_agg(attempt_count::text,',' ORDER BY idempotency_key) FROM job_runs WHERE status='failed'"), "1,0,0,0,0,0");
  }
  assert.deepEqual(populated(), original);
  assert.equal(sql("SELECT lineage_json IS NULL FROM document_versions"), "t");
  assert.equal(sql("SELECT count(*) FROM sparse_chunk_terms"), "0");
  assert.equal(sql("SELECT (format=0 AND frequencies IS NULL AND token_length IS NULL) FROM sparse_chunk_index"), "t");
  sql(`CREATE ROLE sparse_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public,extensions TO sparse_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sparse_runtime;
    DO $roles$ DECLARE t record; BEGIN
      FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP
        EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO sparse_runtime',t.tablename);
        EXECUTE format('CREATE POLICY sparse_runtime_access ON public.%I TO sparse_runtime USING (true) WITH CHECK (true)',t.tablename);
      END LOOP;
    END $roles$;`);
  const runtime = url.replace("builder@", "sparse_runtime@");
  db = new PrismaClient({ datasources: { db: { url: runtime } } });
  const statusCli = (...args) => execFileSync(process.execPath,
    ["--import", "tsx", "src/lib/retrieval/sparse/maintenance.ts", projectId, ...args],
    { env: { ...env, DATABASE_URL: runtime }, timeout: 15_000 }).toString().trim().split("\n").map(line => JSON.parse(line));
  t.diagnostic(JSON.stringify({ server: sql("SHOW server_version"), populatedBaseline: 86, sparseV1: 89, migrations: migrations.length }));
  return { db, sql, statusCli, v1 };
}

async function add(db, { project = projectId, title = "Record", text = "Alpha", visibility = "shared_with_client",
  id = randomUUID(), sourceLabel, lineageJson } = {}) {
  const version = randomUUID(), chunk = randomUUID();
  await db.document.create({ data: { id, projectId: project, title, currentVersionId: version, kind: "reference", uploadedBy: owner, visibility } });
  await db.documentVersion.create({ data: { id: version, projectId: project, documentId: id, status: "ready",
    sourceLabel, lineageJson, fileKey: version, checksumSha256: version, mimeType: "text/plain", fileSize: 1n, uploadedBy: owner } });
  await db.documentChunk.create({ data: { id: chunk, projectId: project, documentVersionId: version, chunkIndex: 0,
    tokenCount: 1, content: text, lexicalContent: text } });
  return { id, version, chunk, text, title };
}

function seedBulk(count, indexed = true) {
  return `
    CREATE TEMP TABLE batch AS
      SELECT i, gen_random_uuid() AS doc, gen_random_uuid() AS version, gen_random_uuid() AS chunk,
        'Handbook ' || i AS title, 'Delivery queue item ORC-' || i || ' policy team ' || (i%41) ||
        CASE WHEN i%19=0 THEN ' automatic cancellation' ELSE ' scheduled planning' END AS body
      FROM generate_series(1,${count}) i;
    INSERT INTO documents (id, project_id, kind, title, current_version_id, uploaded_by, visibility, updated_at)
      SELECT doc,'${projectId}','reference',title,version,'${owner}','shared_with_client',now() FROM batch;
    INSERT INTO document_versions (id, project_id, document_id, status, file_key, checksum_sha256, mime_type, file_size, uploaded_by, source_label)
      SELECT version,'${projectId}',doc,'ready',version::text,version::text,'text/plain',40,'${owner}',
        CASE WHEN i % 2 = 0 THEN 'Manually described upload' END FROM batch;
    INSERT INTO document_chunks (id, project_id, document_version_id, chunk_index, content, lexical_content, token_count)
      SELECT chunk,'${projectId}',version,0,body,body,12 FROM batch;
    ANALYZE documents; ANALYZE document_versions; ANALYZE document_chunks; ${indexed ? "ANALYZE sparse_chunk_index;" : ""}`;
}

function assertParity(actual, expected) {
  assert.equal(actual.status, "ready");
  assert.deepEqual(actual.hits.map(row => row.id), expected.map(row => row.id));
  expected.forEach(({ score }, i) => assert(Math.abs(score - actual.hits[i].score) < 1e-10));
}
const ms = (start) => Number((performance.now() - start).toFixed(3));
const mb = bytes => Number((Number(bytes) / 2 ** 20).toFixed(3));

test("isolated SQL sparse retrieval and worker lifecycle", async t => {
  const { db, sql, statusCli, v1 } = setup(t);
  if (process.env.ORCHESTRA_SPARSE_SCALE) {
    const { exerciseSparseScale } = await import("./mission-sparse-scale.mjs");
    return exerciseSparseScale(t, { db, sql, orgId, owner }, process.env.ORCHESTRA_SPARSE_SCALE);
  }
  const search = (query, options = {}) => searchAuthorizedSparseChunks(db, { actorUserId: owner, projectId, query, ...options });
  const drain = (options = {}) => drainSparseChunkIndex(db, { projectId, ...options });
  const readyEmpty = { status: "ready", hits: [] };
  await t.test("only the exact legacy failure can resume after an authorized retry", async () => {
    const request = sourceRefreshRequest(projectId, "0000000000000000");
    const where = { idempotencyKey: request.idempotencyKey };
    const prior = await db.jobRun.findUniqueOrThrow({ where });
    assert.equal(prior.attemptCount, 1);
    await assert.rejects(retryDesktopBrainRefresh(db, request, prior, async () => { throw Error("revoked"); }), /revoked/);
    assert.deepEqual(await db.jobRun.findUniqueOrThrow({ where }), prior);
    let checked = false;
    assert.equal(await retryDesktopBrainRefresh(db, request, prior, async () => () => { checked = true; }), true);
    assert(checked);
    assert.equal((await db.jobRun.findUniqueOrThrow({ where })).status, "pending");
    const queued = await db.desktopJob.findFirstOrThrow({ where });
    assert.equal(queued.status, "queued");
    assert.equal(queued.attempts, 1);
    await db.desktopJob.deleteMany({ where: { name: request.name } });
    await db.jobRun.deleteMany({ where: { jobType: request.name } });
  });
  await t.test("migration backfills old data through the idle desktop worker and an explicit operator path", async () => {
    const initial = { total: 1, indexed: 0, pending: 1, failed: 0, missing: 0 };
    assert.deepEqual(await sparseIndexStatus(db, { projectId }), initial);
    assert.deepEqual(statusCli(), [{ before: initial }]);
    assert.deepEqual(await search("ORC-1"), { status: "incomplete" });
    const errors = [];
    const worker = new PostgresWorker(db, () => ({}), e => errors.push(e));
    worker.start();
    try {
      const deadline = Date.now() + 10_000;
      while ((await sparseIndexStatus(db, { projectId })).pending && Date.now() < deadline) await delay(100);
    } finally {
      await worker.close();
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(JSON.parse(sql("SELECT jsonb_build_array(chunk_id,token_length,frequencies) FROM sparse_chunk_index WHERE format=2")), v1);
    assert.equal((await search("ORC-1")).hits.length, 1);
    await db.document.updateMany({ where: { projectId }, data: { title: "Revised" } });
    const [before, done] = statusCli("--drain");
    assert.deepEqual(before, { before: initial });
    assert.deepEqual(done, { processed: 1, batches: 1, after: { ...initial, indexed: 1, pending: 0 } });
    await db.document.updateMany({ where: { projectId }, data: { archivedAt: new Date() } });
  });

  const allowed = await add(db, { title: "Approved", text: "Alpha record QA-10" });
  const second = await add(db, { title: "Alpha note", text: "Approved QA-11" });
  const shared = [allowed, second];
  await t.test("scoped BM25 matches the typed implementation and distinguishes incomplete from empty", async () => {
    assert.deepEqual(await search("alpha"), { status: "incomplete" });
    assert.deepEqual(await search("alpha", { documentIds: [] }), readyEmpty);
    assert.deepEqual(await search("alpha", { actorUserId: randomUUID() }), readyEmpty);
    assert.deepEqual(await drain(), { processed: 2, batches: 1 });
    assert.deepEqual(await drain(), { processed: 0, batches: 0 });
    const local = buildAuthorizedSparseIndex(shared.map(d => ({ id: d.chunk, title: d.title, text: d.text })), scope,
      { tokenize: tokenizeSparseSelective, titleWeight: 2 });
    for (const query of ["alpha", "approved", "alpha QA-10", "unmatched", "alpha' OR 1=1 --"]) {
      assertParity(await search(query), local.search(query, scope, 100));
    }
    assert.equal((await search("alpha", { documentIds: [allowed.id] })).hits[0].id, allowed.chunk);
    assert.deepEqual(await search("alpha", { documentIds: [other] }), readyEmpty);
    assert.equal(sql("SELECT has_table_privilege('authenticated', 'sparse_chunk_terms', 'select')"), "f");
    for (const role of ["anon", "authenticated"]) {
      for (const operation of ["SELECT", "INSERT", "UPDATE"]) {
        assert.equal(sql(`SELECT has_column_privilege('${role}','sparse_chunk_index','frequencies','${operation}')`), "f");
      }
    }
    await db.$transaction(async tx => {
      for (const timeout of ["1500", "0"]) {
        const join = timeout === "1500" ? "on" : "off";
        const jit = timeout === "1500" ? "off" : "on";
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${timeout}, true)`;
        await tx.$queryRaw`SELECT set_config('enable_nestloop', ${join}, true)`;
        await tx.$queryRaw`SELECT set_config('jit', ${jit}, true)`;
        const result = await searchAuthorizedSparseChunks(transactionClient(tx), { projectId, actorUserId: owner, query: "alpha" });
        assert.equal(result.hits.length, 2);
        const [after] = await tx.$queryRaw`SELECT setting FROM pg_catalog.pg_settings WHERE name='statement_timeout'`;
        assert.equal(after.setting, timeout, "a scoped lookup must restore its caller's database timeout");
        const [plan] = await tx.$queryRaw`SELECT current_setting('enable_nestloop') AS value, current_setting('jit') AS jit`;
        assert.equal(plan.value, join, "restore caller's join setting before nested use");
        assert.equal(plan.jit, jit, "restore caller's compiler setting before nested use");
      }
    });
  });

  await t.test("dormant pending rows cannot hide a current backlog beyond the probe", async () => {
    const expected = await search("alpha");
    await assert.rejects(db.$transaction(async tx => {
      const doc = await add(tx, { text: "Alpha" });
      const read = () => searchAuthorizedSparseChunks(transactionClient(tx), { projectId, actorUserId: owner, query: "alpha" });
      const version = { id: doc.version };
      await tx.document.update({ where: { id: doc.id }, data: { archivedAt: new Date() } });
      assert.deepEqual(await read(), expected);
      await tx.document.update({ where: { id: doc.id }, data: { archivedAt: null, currentVersionId: null } });
      assert.deepEqual(await read(), expected);
      await tx.document.update({ where: { id: doc.id }, data: { currentVersionId: doc.version } });
      await tx.documentVersion.update({ where: version, data: { status: "processing" } });
      assert.deepEqual(await read(), expected);
      await tx.documentVersion.update({ where: version, data: { status: "partial", parseRevision: 2 } });
      assert.deepEqual(await read(), expected);
      await tx.$executeRaw`INSERT INTO document_chunks
        (id, project_id, document_version_id, parse_revision, chunk_index, content, lexical_content, token_count)
        SELECT gen_random_uuid(), ${projectId}::uuid, ${doc.version}::uuid,
          CASE WHEN i < 16 THEN 1 ELSE 2 END, i, 'Alpha', 'Alpha', 1 FROM generate_series(1,16) i`;
      assert.deepEqual(await read(), { status: "incomplete" });
      await tx.documentVersion.update({ where: version, data: { parseRevision: 1 } });
      assert.deepEqual(await read(), { status: "incomplete" });
      throw new Error("restore backlog");
    }), /restore backlog/);
  });

  await t.test("full-text and recent cutoffs match across project plans and restore caller settings", async () => {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('min_parallel_table_scan_size', '0', true)`;
      const plan = async (mode, workers) => {
        await tx.$queryRaw`SELECT set_config('max_parallel_workers_per_gather', ${workers}, true)`;
        await tx.$queryRaw`SELECT set_config('plan_cache_mode', ${mode}, true)`;
        const settings = () => tx.$queryRaw`SELECT current_setting('parallel_setup_cost') AS setup,
          current_setting('parallel_tuple_cost') AS tuples, current_setting('plan_cache_mode') AS plan,
          current_setting('enable_nestloop') AS nested, current_setting('jit') AS compiler,
          current_setting('max_parallel_workers_per_gather') AS workers, current_setting('statement_timeout') AS timeout`;
        const before = await settings();
        const result = [];
        for (const includeRecent of [true, false]) {
          for (const query of ["approved alpha", "xyzzy-no-match", ""]) {
            result.push(await searchAuthorizedAlternateChunks(transactionClient(tx), {
              projectId, actorUserId: owner, method: "text", includeRecent, query
            }));
            assert.deepEqual(await settings(), before);
          }
        }
        return result;
      };
      const control = await plan("auto", "0");
      assert.equal(control[0].ranked.length, 2);
      assert.equal(control[0].recent.length, 2);
      for (const mode of ["force_generic_plan", "auto", "force_custom_plan"]) {
        assert.deepEqual(await plan(mode, "2"), control);
      }
    }, { isolationLevel: "RepeatableRead", timeout: 15000 });
  });

  await t.test("serial and project scans agree on ties, stale maps and caller settings", async () => {
    const query = "approved alpha";
    const expected = await search(query);
    assert.equal(expected.hits.length, 2);
    assert.equal(expected.hits[0].score, expected.hits[1].score);
    assert(expected.hits[0].id < expected.hits[1].id);
    const mutations = [
      tx => tx.$executeRaw`UPDATE sparse_chunk_index SET parse_revision = parse_revision + 1
        WHERE chunk_id = ${allowed.chunk}::uuid`,
      tx => tx.$executeRaw`UPDATE sparse_chunk_index SET document_version_id = ${second.version}::uuid
        WHERE chunk_id = ${allowed.chunk}::uuid`,
      tx => tx.$executeRaw`UPDATE sparse_chunk_index SET project_id = ${other}::uuid
        WHERE chunk_id = ${allowed.chunk}::uuid`
    ];
    for (const mutate of mutations) {
      await assert.rejects(db.$transaction(async tx => {
        const read = () => searchAuthorizedSparseChunks(transactionClient(tx), { projectId, actorUserId: owner, query });
        // This tiny fixture needs a smaller local planning threshold to
        // exercise project projection as well as the direct join.
        await tx.$queryRaw`SELECT set_config('min_parallel_table_scan_size', '0', true)`;
        const select = async (workers, mode) => {
          await tx.$queryRaw`SELECT set_config('plan_cache_mode', ${mode}, true)`;
          await tx.$queryRaw`SELECT set_config('max_parallel_workers_per_gather', ${workers}, true)`;
          await tx.$queryRaw`SELECT set_config('parallel_setup_cost', '735.5', true) AS setup,
            set_config('parallel_tuple_cost', '0.039', true) AS tuples`;
          const result = await read();
          const [after] = await tx.$queryRaw`SELECT current_setting('parallel_setup_cost') AS setup,
            current_setting('parallel_tuple_cost') AS tuples,
            current_setting('max_parallel_workers_per_gather') AS workers, current_setting('plan_cache_mode') AS mode`;
          assert.deepEqual(after, { setup: "735.5", tuples: "0.039", workers, mode });
          return result;
        };
        const plans = [["0", "auto"], ["1", "auto"], ["2", "force_generic_plan"],
          ["2", "auto"], ["2", "force_custom_plan"]];
        for (const plan of plans) assert.deepEqual(await select(...plan), expected);
        assert.equal(await mutate(tx), 1);
        for (const plan of plans) assert.deepEqual(await select(...plan), { status: "incomplete" });
        throw new Error("restore stale map");
      }), /restore stale map/);
    }
  });

  await t.test("compact map rejects legacy publication, invalid counts and missing rows", async () => {
    const id = allowed.chunk;
    assert.equal(sql(`SELECT format FROM sparse_chunk_index WHERE chunk_id='${id}'`), "2");
    assert.equal(sql(`SELECT frequencies->>'appro' FROM sparse_chunk_index WHERE chunk_id='${id}'`), "2");
    const invalid = [null, [], {}, { a: -1 }, { a: 0 }, { a: 0.5 }, { a: 2147483648 }, { a: "1" },
      { a: true }, { a: [1] }, { a: [] }, { a: {} }, { a: null }];
    for (const map of invalid) {
      sql(`DO $$ BEGIN
        UPDATE sparse_chunk_index SET frequencies='${JSON.stringify(map)}'::jsonb WHERE chunk_id='${id}';
        RAISE EXCEPTION 'accepted malformed term frequencies';
        EXCEPTION WHEN check_violation THEN NULL;
      END $$;`);
    }
    sql(`DO $$ BEGIN
      UPDATE sparse_chunk_index SET format=1 WHERE chunk_id='${id}';
      RAISE EXCEPTION 'accepted retired storage format';
      EXCEPTION WHEN check_violation THEN NULL;
    END $$;`);
    assert.equal(sql(`SELECT bool_and(format=1) FROM sparse_chunk_index WHERE chunk_id='${id}'`), "f",
      "older readers must see the compact format as incomplete");
    await assert.rejects(db.$transaction(async tx => {
      await tx.$executeRaw`DELETE FROM sparse_chunk_index WHERE chunk_id=${id}::uuid`;
      assert.deepEqual(await searchAuthorizedSparseChunks(transactionClient(tx),
        { projectId, actorUserId: owner, query: "approved" }), { status: "incomplete" });
      throw new Error("restore map");
    }), /restore map/);
    assert.equal((await search("approved")).hits.length, 2);
    const many = Array.from({ length: 127 }, (_, n) => "z" + n);
    assert.deepEqual(await search(["approved", ...many].join(" ")), await search("approved"));
    const reference = await search("approved alpha");
    const padded = [...many.slice(0, 48), "approved", ...many.slice(48, 100), "alpha", ...many.slice(100, 126)];
    assert.deepEqual(await search(padded.join(" ")), reference);
    // Numeric JSONB permits integral decimals. Keep the spelling local to this transaction.
    await assert.rejects(db.$transaction(async tx => {
      assert.equal(await tx.$executeRaw`UPDATE sparse_chunk_index
        SET frequencies=jsonb_set(frequencies, '{appro}', '2.000'::jsonb) WHERE chunk_id=${id}::uuid`, 1);
      assert.deepEqual(await searchAuthorizedSparseChunks(transactionClient(tx),
        { projectId, actorUserId: owner, query: padded.join(" ") }), reference);
      throw new Error("restore integer spelling");
    }), /restore integer spelling/);
  });

  await t.test("mandatory compound keys bind the same row before limiting and preserve soft-term scoring", async t => {
    const both = await add(db, { text: "QA-10 QA-11 alpha alpha" });
    const near = await add(db, { text: "QA-100 QA-11 alpha alpha alpha" });
    const split = await add(db, { text: "QA 10 QA 11 alpha" });
    t.after(() => db.document.updateMany({ where: { id: { in: [both.id, near.id, split.id] } }, data: { archivedAt: new Date() } }));
    await drain();
    const rows = [...shared, both, near, split];
    const local = buildAuthorizedSparseIndex(rows.map(d => ({ id: d.chunk, title: d.title, text: d.text })), scope,
      { tokenize: tokenizeSparseSelective, titleWeight: 2 });
    const requiredIdentifiers = ["QA-10", "QA-11"];
    const onlyBoth = await search("QA-10 QA-11 alpha", { requiredIdentifiers, limit: 1 });
    assertParity(onlyBoth, local.search("QA-10 QA-11 alpha", scope, 100).filter(hit => hit.id === both.chunk));
    assert.deepEqual(await search("alpha", { requiredIdentifiers, documentIds: [allowed.id, second.id] }), readyEmpty);
    assert.deepEqual(await search("alpha", { requiredIdentifiers: [] }), readyEmpty);
    assert.deepEqual(await search("alpha", { requiredIdentifiers: ["QA-1"] }), readyEmpty);
    assert.deepEqual(await search("QA-10 QA-11 alpha", { requiredIdentifiers: ["QA-10", "qa‑10", "QA-11"] }), onlyBoth);
    assertParity(await search("", { requiredIdentifiers }), local.searchIdentifiers(requiredIdentifiers, scope));
    assert.deepEqual((await search("", { requiredIdentifiers })).hits.map(x => x.id), [both.chunk]);
    await assert.rejects(search("alpha", { requiredIdentifiers: ["QA-10*"] }), /Unsupported sparse identifier/);
  });

  await t.test("permission and session changes apply on the next request with no result reuse", async () => {
    const membership = await db.organizationMembership.findFirstOrThrow({ where: { userId: client, organizationId: orgId } });
    const sessionId = randomUUID();
    const identity = { userId: client, orgId, organizationMembershipId: membership.id, sessionId };
    const read = (overrides = {}) => withAuthenticatedRequest({ ...identity, ...overrides },
      () => search("alpha", { actorUserId: client }));
    assert.deepEqual(await read(), readyEmpty);
    const validUntil = new Date(Date.now() + 300_000);
    const session = await db.refreshToken.create({ data: {
      userId: client, orgId, sessionId, tokenHash: randomUUID(), expiresAt: validUntil
    } });
    const updateSession = data => db.refreshToken.update({ where: { id: session.id }, data });
    assert.equal((await read({ accessExpiresAt: Math.floor(validUntil.getTime() / 1000) })).hits.length, 2);
    assert.deepEqual(await read({ accessExpiresAt: Math.floor(Date.now() / 1000) - 1 }), readyEmpty);
    assert.deepEqual(await read({ organizationMembershipId: randomUUID() }), readyEmpty);
    assert.deepEqual(await read({ orgId: other }), readyEmpty);
    await updateSession({ expiresAt: new Date(0) });
    assert.deepEqual(await read(), readyEmpty);
    await updateSession({ expiresAt: validUntil });
    try {
      await db.organizationMembership.update({ where: { id: membership.id }, data: { isActive: false } });
      assert.deepEqual(await read(), readyEmpty);
    } finally {
      await db.organizationMembership.update({ where: { id: membership.id }, data: { isActive: true } });
    }
    try {
      await db.user.update({ where: { id: client }, data: { isActive: false } });
      assert.deepEqual(await read(), readyEmpty);
    } finally {
      await db.user.update({ where: { id: client }, data: { isActive: true } });
    }
    assert.equal((await read()).hits.length, 2);
    await updateSession({ revokedAt: new Date() });
    assert.deepEqual(await read(), readyEmpty);
  });

  await t.test("private, cross-project, withdrawn and derived content never changes client statistics or top-k", async () => {
    const query = () => search("alpha", { actorUserId: client, limit: 1 });
    const before = await query();
    assert.equal(before.hits.length, 1);
    const privateDoc = await add(db, { title: "Alpha", text: "Alpha Alpha Alpha", visibility: "internal" });
    const derived = await add(db, { title: "Alpha", text: "Alpha",
      lineageJson: { __lineage: { v: 1, refs: [{ kind: "document_version", id: privateDoc.version, revision: 1 }] } } });
    await add(db, { text: "Alpha Alpha", sourceLabel: "generated_by_socrates" });
    await add(db, { project: other, text: "Alpha Alpha" });
    const drive = await add(db, { text: "Alpha Alpha", sourceLabel: "google_drive" });
    assert.deepEqual(await query(), before, "unindexed denied rows cannot force an incomplete result");
    assert.deepEqual(await search("alpha"), { status: "incomplete" });
    await drain();
    await drainSparseChunkIndex(db, { projectId: other });
    assert.deepEqual(await query(), before);
    assert.equal((await search("alpha")).hits.length, 4);
    const connection = await db.projectDriveConnection.create({ data: {
      orgId, projectId, connectedByUserId: owner, status: "connected", credentialRef: "synthetic-fixture" } });
    const root = await db.projectDriveSyncRoot.create({ data: { connectionId: connection.id, projectId, orgId,
      googleFileId: "source", rootType: "selected_file", name: "selected", mimeTypeAllowlist: [] } });
    await db.projectDriveFile.create({ data: { connectionId: connection.id, projectId, orgId,
      driveFileId: "source", name: "source", mimeType: "text/plain", documentId: drive.id, documentVersionId: drive.version } });
    assert.equal((await search("alpha", { actorUserId: client })).hits.length, 3);
    await db.projectDriveSyncRoot.update({ where: { id: root.id }, data: { selected: false } });
    assert.deepEqual(await query(), before);
    await db.projectDriveSyncRoot.update({ where: { id: root.id }, data: { selected: true } });
    await db.projectDriveConnection.update({ where: { id: connection.id }, data: { status: "disconnected" } });
    assert.deepEqual(await query(), before);
    // A missing label never turns a withdrawn connector binding into a plain upload.
    await db.documentVersion.update({ where: { id: drive.version }, data: { sourceLabel: null } });
    assert.deepEqual(await query(), before);
    await db.document.update({ where: { id: privateDoc.id }, data: { visibility: "shared_with_client" } });
    assert.equal((await search("alpha", { actorUserId: client })).hits.length, 4);
    await db.document.update({ where: { id: privateDoc.id }, data: { archivedAt: new Date() } });
    assert.deepEqual(await query(), before);
    assert.deepEqual(await search("alpha", { documentIds: [derived.id] }), readyEmpty);
    await db.projectMember.updateMany({ where: { projectId, userId: client }, data: { isActive: false } });
    assert.deepEqual(await query(), readyEmpty);
    assert.deepEqual(await withAuthenticatedRequest({ userId: client, orgId }, () => search("alpha")), readyEmpty);
    assert.deepEqual(await withAuthenticatedRequest({ userId: owner, orgId: other }, () => search("alpha")), readyEmpty);
  });

  await t.test("hosted Drive predicate, native desktop retention and Notion match the source reader", async t => {
    const doc = await add(db, { sourceLabel: "google_drive", text: "Alpha managed record", title: "Managed" });
    const note = await add(db, { sourceLabel: "notion", text: "Alpha note", title: "Linked" });
    const docs = [allowed, doc, note], documentIds = docs.map(item => item.id);
    t.after(() => db.document.updateMany({ where: { id: { in: [doc.id, note.id] } }, data: { archivedAt: new Date() } }));
    await drain();
    let checks = 0;
    const check = async (expectedDrive, expectedNotion = false) => {
      // Check against the owning policy, and verify that even the scores of
      // other authorized rows exclude every denied or withdrawn document.
      const versions = await db.documentVersion.findMany({ where: { id: { in: docs.map(item => item.version) } },
        select: { id: true, sourceLabel: true } });
      const authorized = await authorizeDocumentEvidence(db, projectId,
        versions.map(version => ({ documentVersionId: version.id, documentVersion: version })));
      const ids = new Set(authorized.map(item => item.documentVersionId));
      assert.equal(ids.has(doc.version), expectedDrive);
      assert.equal(ids.has(note.version), expectedNotion);
      const visible = docs.filter(item => ids.has(item.version));
      const local = buildAuthorizedSparseIndex(visible.map(item => ({ id: item.chunk, title: item.title, text: item.text })),
        scope, { tokenize: tokenizeSparseSelective, titleWeight: 2 });
      assertParity(await search("alpha", { documentIds }), local.search("alpha", scope, 100));
      local.dispose();
      const global = buildAuthorizedSparseIndex([...visible, second].map(item =>
        ({ id: item.chunk, title: item.title, text: item.text })), scope, { tokenize: tokenizeSparseSelective, titleWeight: 2 });
      assertParity(await search("alpha"), global.search("alpha", scope, 100));
      global.dispose();
      checks++;
    };
    await check(false);
    const connection = await db.projectDriveConnection.create({ data: { projectId, orgId, connectedByUserId: owner,
      status: "connected", credentialRef: "synthetic-fixture" } });
    const file = await db.projectDriveFile.create({ data: { orgId, projectId, connectionId: connection.id,
      driveFileId: "file", name: "source", mimeType: "text/plain", documentId: doc.id, documentVersionId: doc.version } });
    const edit = data => db.projectDriveFile.update({ where: { id: file.id }, data });
    const configure = data => db.projectDriveConnection.update({ where: { id: connection.id }, data });
    await check(false); // Active but no selected root.
    const root = await db.projectDriveSyncRoot.create({ data: { orgId, projectId, connectionId: connection.id,
      googleFileId: "folder", rootType: "folder", name: "Folder", mimeTypeAllowlist: [] } });
    const select = data => db.projectDriveSyncRoot.update({ where: { id: root.id }, data });
    await edit({ parentsJson: ["folder"] });
    await check(true);
    await edit({ parentsJson: { folder: true } });
    await check(false);
    await edit({ metadataJson: { allowedRootIds: [root.id] } });
    await check(true);
    await configure({ status: "syncing" });
    await check(true);
    for (const credentialRef of [null, "", "  ", "\t", "\u00a0\ufeff"]) {
      await configure({ credentialRef });
      await check(false);
    }
    await configure({ credentialRef: "synthetic-fixture", disconnectedAt: new Date() });
    await check(false);
    await configure({ disconnectedAt: null });
    await check(true);
    await edit({ metadataJson: { allowedRootIds: [root.id], desktopWithdrawn: true } });
    await check(false);
    await select({ rootType: "selected_file", googleFileId: "file" });
    await edit({ metadataJson: {}, trashed: true });
    await check(false);
    await edit({ trashed: false, documentVersionId: null });
    await check(false);
    await edit({ documentVersionId: doc.version });
    await check(true);
    await edit({ documentId: note.id });
    await check(false);
    await edit({ documentId: doc.id });
    const duplicate = await db.projectDriveFile.create({ data: { orgId, projectId, connectionId: connection.id,
      driveFileId: "shadow", name: "second", mimeType: "text/plain", documentId: doc.id, documentVersionId: doc.version } });
    await db.projectDriveSyncRoot.create({ data: { orgId, projectId, connectionId: connection.id,
      googleFileId: "shadow", rootType: "selected_file", name: "Shadow", mimeTypeAllowlist: [] } });
    await check(false);
    await db.projectDriveFile.delete({ where: { id: duplicate.id } });
    await configure({ status: "disconnected" });
    await check(false);
    await configure({ status: "connected" });
    await edit({ metadataJson: { desktop: true } });
    await check(false); // One native marker alone cannot authorize access.
    await configure({ accessMode: "selected_files", credentialRef: null, metadataJson: { desktop: true } });
    await check(true);
    await configure({ status: "disconnected", metadataJson: { desktop: true, desktopRetained: true } });
    await check(true);
    await select({ selected: false });
    await check(false);
    await select({ selected: true });
    await edit({ metadataJson: { desktop: true, desktopWithdrawn: true } });
    await check(false);
    await edit({ metadataJson: { desktop: true } });
    await configure({ credentialRef: "synthetic-reference" });
    await check(false);
    await configure({ credentialRef: null });
    const connector = await db.communicationConnector.create({ data: { projectId, provider: "notion", accountLabel: "Local",
      createdBy: owner, status: "connected" } });
    const resource = await db.projectNotionResource.create({ data: { orgId, projectId, connectorId: connector.id,
      notionResourceId: "synthetic", resourceType: "page", title: "Note", indexStatus: "indexed",
      documentId: note.id, documentVersionId: note.version } });
    await check(true, true);
    const duplicateNote = await db.projectNotionResource.create({ data: { orgId, projectId, connectorId: connector.id,
      notionResourceId: "second", resourceType: "page", title: "Duplicate", indexStatus: "indexed",
      documentId: note.id, documentVersionId: note.version } });
    await check(true, false);
    await db.projectNotionResource.delete({ where: { id: duplicateNote.id } });
    await db.projectNotionResource.update({ where: { id: resource.id }, data: { indexStatus: "failed" } });
    await check(true, false);
    await db.projectNotionResource.update({ where: { id: resource.id }, data: { indexStatus: "indexed" } });
    await db.documentVersion.update({ where: { id: note.version }, data: { sourceLabel: "Named upload" } });
    await db.communicationConnector.update({ where: { id: connector.id }, data: { status: "revoked" } });
    await check(true, false);
    await configure({ status: "connected", accessMode: "full_drive", credentialRef: "synthetic-fixture", metadataJson: {} });
    await edit({ metadataJson: {} });
    await db.projectNotionResource.update({ where: { id: resource.id }, data: { documentId: doc.id, documentVersionId: doc.version } });
    await check(false, true);
    await db.communicationConnector.update({ where: { id: connector.id }, data: { status: "connected" } });
    await check(false, true); // Two individually active bindings are still ambiguous.
    t.diagnostic("Differential source access cases=" + checks);
  });

  await t.test("rename, rollback, supersession, reparse, oversized input, deletion and contention are fail-closed", async () => {
    const temp = await add(db, { title: "Prior", text: "obsoleted" });
    const only = { documentIds: [temp.id] };
    const maintenance = { documentVersionId: temp.version, parseRevision: 1 };
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT chunk_id FROM sparse_chunk_index WHERE chunk_id = ${temp.chunk}::uuid FOR UPDATE`;
      assert.equal((await indexSparseChunkBatch(db, { projectId, ...maintenance })).processed, 0);
      assert.deepEqual(await search("prior", only), { status: "incomplete" });
    });
    // A writer can lock the source just before changing the content. Never
    // publish the pre-edit text while waiting to acquire the queue row.
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM document_chunks WHERE id = ${temp.chunk}::uuid FOR UPDATE`;
      assert.equal((await indexSparseChunkBatch(db, { projectId, ...maintenance })).processed, 0);
      await tx.documentChunk.update({ where: { id: temp.chunk }, data: { content: "corrected" } });
    });
    const concurrent = await Promise.all([drain(maintenance), drain(maintenance)]);
    assert.equal(concurrent[0].processed + concurrent[1].processed, 1);
    assert.equal((await search("corrected", only)).hits.length, 1);
    assert.deepEqual(await search("obsoleted", only), readyEmpty);
    assert.equal((await search("prior", only)).hits.length, 1);
    await assert.rejects(db.$transaction(async tx => {
      await tx.document.update({ where: { id: temp.id }, data: { title: "Changed" } });
      throw new Error("rollback");
    }), /rollback/);
    assert.equal((await search("prior", only)).hits.length, 1);
    await db.document.update({ where: { id: temp.id }, data: { title: "Changed" } });
    assert.deepEqual(await search("prior", only), { status: "incomplete" });
    assert.equal(sql(`SELECT frequencies IS NULL FROM sparse_chunk_index WHERE chunk_id = '${temp.chunk}'`), "t");
    assert.equal(sql(`SELECT count(*) FROM sparse_chunk_terms WHERE chunk_id = '${temp.chunk}'`), "0");
    await drain(maintenance);
    assert.deepEqual(await search("prior", only), readyEmpty);
    assert.equal((await search("changed", only)).hits.length, 1);
    await db.documentChunk.update({ where: { id: temp.chunk }, data: { content: "x".repeat(65_537) } });
    await assert.rejects(drain(maintenance), /unsupported input/);
    assert.deepEqual(await search("changed", only), { status: "incomplete" });
    await db.documentChunk.update({ where: { id: temp.chunk }, data: { content: "replacement" } });
    await drain(maintenance);
    assert.deepEqual(await search("obsoleted", only), readyEmpty);
    await db.documentVersion.update({ where: { id: temp.version }, data: { parseRevision: 2 } });
    assert.deepEqual(await search("replacement", only), readyEmpty);
    await db.documentChunk.update({ where: { id: temp.chunk }, data: { parseRevision: 2 } });
    assert.deepEqual(await search("replacement", only), { status: "incomplete" });
    await drain({ documentVersionId: temp.version, parseRevision: 2 });
    assert.equal((await search("replacement", only)).hits.length, 1);
    await db.document.update({ where: { id: temp.id }, data: { currentVersionId: null } });
    assert.deepEqual(await search("replacement", only), readyEmpty);
    await db.documentChunk.delete({ where: { id: temp.chunk } });
    assert.equal(sql(`SELECT count(*) FROM sparse_chunk_index WHERE chunk_id = '${temp.chunk}'`), "0");
    assert.equal(sql(`SELECT count(*) FROM sparse_chunk_terms WHERE chunk_id = '${temp.chunk}'`), "0");
  });

  for (const count of [1000, 10000]) {
    await t.test("search over " + count + " synthetic one-chunk documents", async () => {
      await db.document.updateMany({ where: { projectId }, data: { archivedAt: new Date() } });
      const start = performance.now();
      sql(seedBulk(count));
      const ingestMs = ms(start);
      const indexStart = performance.now();
      const indexed = await drain();
      const indexingMs = ms(indexStart);
      assert.equal(indexed.processed, count);
      sql("ANALYZE sparse_chunk_index; ANALYZE sparse_chunk_terms;");
      const rows = await db.documentChunk.findMany({
        where: { projectId, documentVersion: { document: { archivedAt: null } } },
        select: { id: true, content: true, documentVersion: { select: { document: { select: { title: true } } } } }
      });
      assert.equal(rows.length, count);
      const local = buildAuthorizedSparseIndex(rows.map(row => ({ id: row.id, title: row.documentVersion.document.title, text: row.content })),
        scope, { tokenize: tokenizeSparseSelective, titleWeight: 2 });
      const times = [];
      for (let i = 0; i < 24; i++) {
        const query = ["ORC-" + (count - i), "automatic cancellation", "scheduled policy team 12", "missingterm"][i % 4];
        const t0 = performance.now();
        const actual = await search(query);
        times.push(ms(t0));
        assertParity(actual, local.search(query, scope, 100));
      }
      if (count === 10000) {
        await profileSparseTitles(t, db, projectId, owner);
        await profileScopedServiceQueries(t, db, projectId, owner, "direct");
        const drive = await db.projectDriveConnection.create({ data: {
          projectId, orgId, connectedByUserId: owner, status: "connected", credentialRef: "synthetic-fixture" } });
        const folder = await db.projectDriveSyncRoot.create({ data: { projectId, orgId, connectionId: drive.id,
          rootType: "folder", googleFileId: "synthetic-folder", name: "Synthetic", mimeTypeAllowlist: [] } });
        sql(`INSERT INTO project_drive_files
            (org_id, project_id, connection_id, drive_file_id, name, mime_type, parents_json, document_id, document_version_id, updated_at)
          SELECT '${orgId}', '${projectId}', '${drive.id}', current_version_id::text, 'Synthetic', 'text/plain',
            '["synthetic-folder"]'::jsonb, id, current_version_id, now() FROM documents
          WHERE project_id = '${projectId}' AND archived_at IS NULL;
          ANALYZE project_drive_files;`);
        const providerTimes = [];
        for (let i = 0; i < 24; i++) {
          const query = ["ORC-" + (count - i), "automatic cancellation", "scheduled policy team 12", "missingterm"][i % 4];
          const started = performance.now();
          const result = await search(query);
          providerTimes.push(ms(started));
          assertParity(result, local.search(query, scope, 100));
        }
        providerTimes.sort((a, b) => a - b);
        t.diagnostic(JSON.stringify({ count, provider: "Drive", queries: providerTimes.length, p50: providerTimes[11],
          p95: providerTimes[22], max: providerTimes[23] }));
        await profileScopedServiceQueries(t, db, projectId, owner, "Drive");
        await db.projectDriveSyncRoot.update({ where: { id: folder.id }, data: { selected: false } });
        assert.deepEqual(await search("ORC-9999"), readyEmpty);
      }
      local.dispose();
      times.sort((a, b) => a - b);
      t.diagnostic(JSON.stringify({ count, ingestMs, indexingMs, ...indexed, queries: times.length, p50: times[11], p95: times[22], max: times[23],
        processPeakMiB: mb(process.resourceUsage().maxRSS * 1024),
        totalIndexMiB: mb(sql("SELECT pg_total_relation_size('sparse_chunk_terms') + pg_total_relation_size('sparse_chunk_index')")) }));
    });
  }

  await t.test("idle backfill skips a complete dormant page, bounds writes and revisits revived revisions", async () => {
    const doc = await add(db, { text: "superseded" });
    const scope = { projectId, documentVersionId: doc.version };
    await db.documentVersion.update({ where: { id: doc.version }, data: { parseRevision: 2 } });
    // The original chunk plus 255 others fill the first page. Only the
    // following 33 chunks match the current revision.
    sql(`INSERT INTO document_chunks (id, project_id, document_version_id, parse_revision, chunk_index, content, lexical_content, token_count)
      SELECT gen_random_uuid(), '${projectId}', '${doc.version}', CASE WHEN i < 256 THEN 1 ELSE 2 END,
        i, 'Backfill', 'Backfill', 1 FROM generate_series(1,288) i;`);
    assert.equal((await sparseIndexStatus(db, scope)).pending, 33);
    const step = createSparseBackfillStep(db);
    assert.deepEqual(await step(), { processed: 0, failed: 0, more: true });
    assert.deepEqual(await step(), { processed: 32, failed: 0, more: true });
    assert.deepEqual(await step(), { processed: 1, failed: 0, more: true });
    assert.deepEqual(await step(), { processed: 0, failed: 0, more: false });
    assert.equal((await sparseIndexStatus(db, scope)).indexed, 33);
    await db.documentVersion.update({ where: { id: doc.version }, data: { parseRevision: 1 } });
    assert.deepEqual(await step(), { processed: 32, failed: 0, more: true });
    assert.equal((await sparseIndexStatus(db, scope)).pending, 224);
  });

  await t.test("Named comparisons reserve authorized matching passages before both cutoffs",
    subtest => exerciseNamedComparisonCoverage(subtest, { db, sql, orgId, owner, client, add }));
  await t.test("Socrates applies actor scope before every alternate shortlist and rechecks hydration",
    subtest => exerciseSparseService(subtest, { db, sql, orgId, owner, client, add }));
  await t.test("Socrates preserves the scale fixture's targets and excludes off-topic padding",
    subtest => exerciseScaleRetrievalControls(subtest, { db, sql, orgId, owner }));
});

test("direct chunk reads keep every pin and resolve exceptions against the live dependency graph", async t => {
  const { db } = setup(t);
  const docs = [];
  for (let i = 0; i < 12; i++) {
    const row = await add(db, { title: "Evidence " + i, text: "Original bytes " + i });
    const hash = createHash("sha256").update(row.text).digest("hex");
    assert.notEqual(hash, row.version);
    await db.documentVersion.update({ where: { id: row.version }, data: { checksumSha256: hash } });
    docs.push({ ...row, hash });
  }
  // The chunk names the source version, which separately pins the checksum.
  const refs = docs.map(row => ({ kind: "document_chunk", id: row.chunk, revision: 1, hash: row.version }));
  const groups = refs.map(ref => [ref]);
  let scans = 0;
  const watched = new Proxy(db, { get(target, key) {
    if (key !== "$queryRaw") return Reflect.get(target, key, target);
    return (...args) => {
      if (args[0]?.join?.("").includes("direct chunk graph")) scans++;
      return target.$queryRaw(...args);
    };
  } });
  const read = (user = owner) => authorizeSharedDocumentRead(watched, projectId, user, groups);
  const all = groups.map(() => true);
  const complete = async user => {
    // Adding a version to the first layer forces the ordinary graph resolver.
    const rows = await authorizeSharedDocumentRead(db, projectId, user,
      [...groups, [{ kind: "document_version", id: docs.at(-1).version }]]);
    return rows.slice(0, groups.length);
  };
  assert.deepEqual(await complete(owner), all);
  assert.deepEqual(await read(), all);
  assert.equal(scans, 1);
  assert.deepEqual(await read(client), all);
  assert.deepEqual(await read(client), await complete(client));
  const seal = await sealLineage(watched, projectId, owner, refs);
  assert.equal(seal.refs.length, refs.length * 2);
  for (const { version, chunk, hash } of docs) {
    assert.deepEqual(seal.refs.find(pin => pin.id === version),
      { kind: "document_version", id: version, hash, revision: 1 });
    assert.deepEqual(seal.refs.find(pin => pin.id === chunk),
      { kind: "document_chunk", id: chunk, hash: version, revision: 1 });
  }
  const mismatches = groups.map(([ref], i) => [i === 0 ? { ...ref, hash: docs[0].hash } :
    i === 1 ? { ...ref, revision: 2 } : ref]);
  assert.deepEqual(await authorizeSharedDocumentRead(watched, projectId, owner, mismatches), all.map((_, i) => i > 1));

  const connection = await db.projectDriveConnection.create({ data: {
    orgId, projectId, connectedByUserId: owner, status: "disconnected" } });
  await db.projectDriveFile.create({ data: { connectionId: connection.id, projectId, orgId,
    driveFileId: "withdrawn", name: "Withdrawn", mimeType: "text/plain", documentId: docs[0].id,
    documentVersionId: docs[0].version } });
  await db.document.update({ where: { id: docs[1].id }, data: { visibility: "internal" } });
  await db.documentVersion.update({ where: { id: docs[2].version }, data: { lineageJson: {
    __lineage: { v: 1, refs: [{ kind: "document_version", id: docs[1].version, revision: 1 }] }
  } } });
  await db.documentVersion.update({ where: { id: docs[3].version }, data: { sourceLabel: "notion" } });
  await db.document.update({ where: { id: docs[4].id }, data: { archivedAt: new Date() } });
  await db.documentVersion.update({ where: { id: docs[5].version }, data: { parseRevision: 2 } });
  assert.deepEqual(await read(), all.map((_, i) => i === 1 || i === 2 || i > 5));
  assert.deepEqual(await read(client), all.map((_, i) => i > 5));
  for (const user of [owner, client]) assert.deepEqual(await read(user), await complete(user));
  await assert.rejects(sealLineage(watched, projectId, owner, refs), { code: "source_access_changed" });
  await db.projectMember.updateMany({ where: { projectId, userId: owner }, data: { isActive: false } });
  const count = scans;
  assert.deepEqual(await read(), all.map(() => false));
  assert.equal(scans, count);
});

test("direct version pages reproduce ordinary grants and exact pins even with a mixed final page", async t => {
  const { db, sql } = setup(t);
  sql(seedBulk(650, false) + "UPDATE document_versions SET checksum_sha256 = replace(id::text, '-', '') || replace(id::text, '-', '');");
  const docs = await db.documentVersion.findMany({ where: { projectId, status: "ready" },
    select: { id: true, checksumSha256: true, documentId: true, parseRevision: true },
    orderBy: { id: "asc" } });
  assert(docs.length >= 650);
  const refs = docs.map(v => ({ kind: "document_version", id: v.id, hash: v.checksumSha256, revision: v.parseRevision }));
  let scans = 0, fallbacks = 0;
  const watched = new Proxy(db, { get(target, key) {
    if (key === "$queryRaw") return (...args) => {
      if (args[0]?.join?.("").includes("direct version page")) scans++;
      return target.$queryRaw(...args);
    };
    if (key === "documentVersion") return new Proxy(target.documentVersion, { get(model, method) {
      if (method === "findMany") return args => { fallbacks++; return model.findMany(args); };
      return Reflect.get(model, method);
    } });
    return Reflect.get(target, key, target);
  } });
  async function compare(user, inputs = refs) {
    const groups = inputs.map(r => [r]);
    const ordinary = [];
    for (let i = 0; i < groups.length; i += 64)
      ordinary.push(...await authorizeSharedDocumentRead(db, projectId, user, groups.slice(i, i + 64)));
    const current = await authorizeSharedDocumentRead(watched, projectId, user, groups);
    assert.deepEqual(current, ordinary);
    return current.flatMap((allowed, i) => allowed ? [] : [i]);
  }
  assert.deepEqual(await compare(owner), []);
  assert.equal(scans, 2);
  assert.equal(fallbacks, 0);
  assert.deepEqual(await compare(client), []);
  assert.deepEqual(await sealLineage(watched, projectId, owner, refs), { v: 1, refs });
  assert.deepEqual(await compare(owner, refs.map((ref, i) =>
    i === 12 ? { ...ref, hash: "0".repeat(64) } : i === 600 ? { ...ref, revision: 9 } : ref)), [12, 600]);
  const connection = await db.projectDriveConnection.create({ data: {
    orgId, projectId, connectedByUserId: owner, status: "disconnected" } });
  await db.projectDriveFile.create({ data: { connectionId: connection.id, projectId, orgId,
    driveFileId: "unselected", name: "Revoked", mimeType: "text/plain", documentId: docs[511].documentId,
    documentVersionId: docs[511].id } });
  await db.document.update({ where: { id: docs[512].documentId }, data: { visibility: "internal" } });
  await db.documentVersion.update({ where: { id: docs[518].id }, data: { lineageJson: {
    __lineage: { v: 1, refs: [refs[512]] }
  } } });
  await db.documentVersion.update({ where: { id: docs[521].id }, data: { sourceLabel: "notion" } });
  await db.document.update({ where: { id: docs[553].documentId }, data: { archivedAt: new Date() } });
  await db.document.update({ where: { id: docs[590].documentId }, data: { currentVersionId: null } });
  await db.documentVersion.update({ where: { id: docs[640].id }, data: { parseRevision: 2 } });
  assert.deepEqual(await compare(owner), [511, 521, 553, 590, 640]);
  assert.deepEqual(await compare(client), [511, 512, 518, 521, 553, 590, 640]);
  assert(fallbacks >= 3);
  await assert.rejects(sealLineage(watched, projectId, owner, refs), { code: "source_access_changed" });
  const before = scans;
  await db.projectMember.updateMany({ where: { projectId, userId: owner }, data: { isActive: false } });
  assert.deepEqual(await compare(owner), refs.map((_, i) => i));
  assert.equal(scans, before);
});
