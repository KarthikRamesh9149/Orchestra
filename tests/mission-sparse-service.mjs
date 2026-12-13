// Helper for the opt-in PostgreSQL suite. All identities, vectors and records
// are generated in that disposable cluster. No live provider is contacted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SocratesService } from "../src/modules/socrates/service.ts";
import { transactionClient } from "../src/lib/jobs/postgres-worker.ts";
import { documentTitlePageSize, matchingTitlePage } from "../src/lib/retrieval/sparse/titles.ts";
import { drainSparseChunkIndex, searchAuthorizedAlternateChunks } from "../src/lib/retrieval/sparse/postgres.ts";
import { buildScaleFixture, seedSql } from "../scripts/desktop/benchmark-scale-native.mjs";

function fixture(db) {
  const events = [];
  const service = Object.assign(Object.create(SocratesService.prototype), {
    prisma: db,
    env: { SOCRATES_SPARSE_RETRIEVAL: true, GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS: true,
      OPENAI_EMBEDDING_MODEL: "mock", SOCRATES_RETRIEVAL_TOP_K: 1 },
    telemetry: { increment: key => events.push(key) },
    cachedV1Evidence: () => assert.fail("Should never consult an unscoped recent document cache"),
    findSocratesV1DocumentEvidenceIds: () => assert.fail("Should never request an unscoped full-text shortlist"),
    findBetaHybridDocumentEvidence: () => assert.fail("Should never request an unscoped semantic shortlist")
  });
  return { service, events };
}

export async function profileSparseTitles(t, db, projectId, actorUserId) {
  const { service } = fixture(db);
  const start = performance.now();
  const titles = await service.findSocratesV1ExplicitDocumentScope(projectId, "In Handbook 9999, find the policy", actorUserId);
  assert.deepEqual(titles.map(row => row.title), ["Handbook 9999"]);
  const titleMs = performance.now() - start;
  const fallbackStart = performance.now();
  const result = await searchAuthorizedAlternateChunks(db, { projectId, actorUserId,
    query: "automatic cancellation", method: "text", includeRecent: true });
  assert.equal(result.ranked.length, 48);
  assert.equal(result.recent.length, 120);
  t.diagnostic(JSON.stringify({ count: 10000, explicitTitleMs: +titleMs.toFixed(3),
    textAndRecentMs: +(performance.now() - fallbackStart).toFixed(3) }));
}

export async function profileScopedServiceQueries(t, db, projectId, actorUserId, provider) {
  const { service } = fixture(db);
  const cases = [
    ["phrase", "automatic cancellation", 8],
    ["frequent", "scheduled policy team 12", 8],
    ["named", "In Handbook 9999 what is the scheduled policy", 1],
    ["absent", "missingterm", 0],
    ["strict", "ORC-9999", 1],
    ["overview", "What is this project?", 8]
  ];
  const times = [];
  const samples = {};
  for (let repeat = 0; repeat < 4; repeat++) {
    for (const [label, query, expected] of cases) {
      const start = performance.now();
      const rows = await service.findSocratesV1DocumentEvidence(projectId, query, true, actorUserId);
      const elapsed = +(performance.now() - start).toFixed(3);
      times.push(elapsed);
      (samples[label] ??= []).push(elapsed);
      assert.equal(rows.length, expected, label);
      if (label === "named" || label === "strict") assert.equal(rows[0].documentVersion.document.title, "Handbook 9999");
    }
  }
  times.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ count: 10000, service: provider, queries: times.length,
    p50: times[11], p95: times[22], max: times[23], samples }));
}

export async function exerciseSparseService(t, { db, sql, orgId, owner, client, add }) {
  const projectId = randomUUID();
  await db.project.create({ data: { id: projectId, orgId, name: "Fallback", slug: "fallback", status: "active", createdBy: owner } });
  await db.projectMember.createMany({ data: [
    { projectId, userId: owner, projectRole: "manager", isActive: true },
    { projectId, userId: client, projectRole: "client", isActive: true }
  ] });
  const { service, events } = fixture(db);
  const read = (query, semantic = true) => service.findSocratesV1DocumentEvidence(projectId, query, semantic, client);
  assert.deepEqual(await service.findSocratesV1DocumentEvidence(projectId, "lattice", true, undefined), []);
  const titles = actor => service.findSocratesV1ExplicitDocumentScope(projectId, "In Roster 10.pdf find lattice", actor);
  const fallback = () => searchAuthorizedAlternateChunks(db, {
    projectId, actorUserId: client, query: "lattice", method: "text", includeRecent: true
  });
  const selected = await add(db, { project: projectId, title: "Roster 10.PDF", text: "Lattice waiver IN-147",
    id: "ffffffff-ffff-4fff-8fff-ffffffffffff" });
  const near = await add(db, { project: projectId, title: "Roster 1", text: "Parking spaces IN-1470" });
  const before = await fallback();
  assert.deepEqual(before.ranked, [selected.chunk]);
  assert.deepEqual(new Set(before.recent), new Set([selected.chunk, near.chunk]));
  // All 300 private rows sort ahead of the accessible exact title. They also
  // dominate unscoped relevance, recency and vector result limits.
  sql(`
    CREATE TEMP TABLE restricted AS SELECT
       ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid AS doc,
       gen_random_uuid() AS version, repeat('lattice ', 12) AS body FROM generate_series(1,300) i;
    INSERT INTO documents(id, project_id, kind, title, current_version_id, uploaded_by, visibility, updated_at)
      SELECT doc, '${projectId}', 'reference', 'Roster 10', version, '${owner}', 'internal', now() FROM restricted;
    INSERT INTO document_versions(id, project_id, document_id, status, file_key, checksum_sha256, mime_type, file_size, uploaded_by)
      SELECT version, '${projectId}', doc, 'ready', version::text, version::text, 'text/plain', 32, '${owner}' FROM restricted;
    INSERT INTO document_chunks(id, project_id, document_version_id, chunk_index, content, lexical_content, token_count, created_at)
      SELECT gen_random_uuid(), '${projectId}', version, 0, body, body, 12, now() + interval '1 day' FROM restricted;
  `);
  assert.deepEqual(await fallback(), before);
  assert.deepEqual((await titles(client)).map(item => item.id), [selected.id]);
  assert.equal((await titles(owner)).length, 26, "Do not collapse an ambiguous scope to unrestricted search");
  await assert.rejects(db.$transaction(async tx => {
    const worker = transactionClient(tx);
    const scoped = fixture(worker).service;
    await tx.document.update({ where: { id: near.id }, data: { title: "Budget Check" } });
    const expected = await tx.document.findMany({
      where: { projectId, archivedAt: null, currentVersionId: { not: null } },
      orderBy: { id: "asc" }, select: { id: true, title: true, currentVersionId: true }
    });
    assert(expected.length > documentTitlePageSize);
    const question = "find roster 10 and budget check";
    const long = question + " " + Array.from({ length: 36 }, (_, i) => "term" + i).join(" ");
    const settings = () => tx.$queryRaw`SELECT current_setting('plan_cache_mode') AS mode,
      current_setting('statement_timeout') AS timer, current_setting('enable_nestloop') AS joins,
      current_setting('jit') AS compiler`;
    for (const mode of ["auto", "force_generic_plan", "force_custom_plan"]) {
      await tx.$queryRaw`SELECT set_config('plan_cache_mode', ${mode}, true) AS mode,
        set_config('statement_timeout', '1500', true) AS timer, set_config('jit', 'off', true) AS compiler`;
      const before = await settings();
      for (const request of [question, long]) {
        const rows = [];
        for (;;) {
          const page = await matchingTitlePage(worker, projectId, request, rows.at(-1)?.id);
          assert(page.length <= documentTitlePageSize);
          rows.push(...page);
          assert(rows.length <= expected.length);
          if (page.length < documentTitlePageSize) break;
        }
        assert.deepEqual(rows, expected, "merge all prefixes in UUID order across pages");
      }
      assert.deepEqual(await settings(), before);
    }
    const visible = () => scoped.findSocratesV1ExplicitDocumentScope(projectId, "In Roster 10 find lattice", client);
    assert.deepEqual((await visible()).map(row => row.id), [selected.id]);
    await tx.document.update({ where: { id: selected.id }, data: { title: "Retitled charter" } });
    assert.deepEqual(await visible(), []);
    await tx.document.update({ where: { id: selected.id }, data: { title: selected.title, currentVersionId: null } });
    assert.deepEqual(await visible(), []);
    await tx.document.update({ where: { id: selected.id }, data: { currentVersionId: selected.version, archivedAt: new Date() } });
    assert.deepEqual(await visible(), []);
    throw new Error("restore title control");
  }, { timeout: 15000 }), /restore title control/);
  assert.deepEqual((await titles(client)).map(item => item.id), [selected.id]);
  const selectedResult = await read("In Roster 10 find lattice");
  assert.deepEqual(selectedResult.map(item => item.id), [selected.chunk]);
  assert.equal(selectedResult[0].explicitDocumentScopeTitle, "Roster 10.PDF");
  assert(events.includes("orchestra_socrates_sparse_incomplete_total"));
  assert.deepEqual((await read("Find IN-147")).map(row => row.id), [selected.chunk]);
  assert.deepEqual(new Set((await read("What is this project?", false)).map(row => row.id)),
    new Set([selected.chunk, near.chunk]));
  assert.deepEqual(await searchAuthorizedAlternateChunks(db, { projectId, actorUserId: client,
    query: "lattice", method: "text", includeRecent: true, documentIds: [] }), { ranked: [], recent: [] });
  await drainSparseChunkIndex(db, { projectId });
  assert.deepEqual(await read("Find IN-14"), []);
  assert.deepEqual(await read("unmentioned"), []);
  assert.deepEqual((await read("In Roster 10 find lattice")).map(item => item.id), [selected.chunk]);
  const vector = (a, b) => [a, b, ...Array(1534).fill(0)];
  const probe = vector(1, 0);
  sql(`UPDATE document_chunks SET embedding = (CASE
        WHEN id = '${selected.chunk}' THEN '${JSON.stringify(vector(0.8, 0.6))}'
        WHEN id = '${near.chunk}' THEN '${JSON.stringify(vector(0, 1))}'
        ELSE '${JSON.stringify(probe)}' END)::extensions.vector WHERE project_id = '${projectId}';`);
  let embeds = 0;
  service.env.OPENAI_EMBEDDING_MODEL = "synthetic-fixture";
  service.embeddingProvider = { embedText: async () => { embeds++; return probe; } };
  const semantic = await read("unmentioned");
  assert.deepEqual(semantic.map(row => row.id), [selected.chunk]);
  assert.equal(semantic[0].semanticDocumentMatch, true);
  assert.equal(embeds, 1);
  // Simulate a membership change between acquisition of ranked IDs and use
  // of their hydrated content. The post-fetch lineage check must catch this.
  let revokedDuringHydration = false;
  const extended = db.$extends({ query: { documentChunk: { async findMany({ args, query }) {
    const rows = await query(args);
    if (args.include?.section || args.select?.section) {
      assert(rows.some(row => row.id === selected.chunk), "The ranked shared chunk reached hydration");
      revokedDuringHydration = true;
      await db.projectMember.updateMany({ where: { projectId, userId: client }, data: { isActive: false } });
    }
    return rows;
  } } } });
  service.prisma = extended;
  await assert.rejects(read("lattice"), error => error.code === "source_access_changed");
  assert(revokedDuringHydration, "The authority race must actually execute");
  service.prisma = db;
  assert.deepEqual(await read("unmentioned"), []);
  assert.equal(embeds, 1, "Do not embed another question after the actor loses access");
  assert.deepEqual(await titles(client), []);
  // Prefix screening can only reduce work. A collision must not authorize
  // the shorter title, and Unicode case folding stays with the application.
  const prefix = "a".repeat(32);
  const names = [
    ["(Revenue): -- Team / Analysis.pdf", "Find the revenue team analysis"],
    ["BUDGET ___    Notes.md", "Where are the budget notes?"],
    ["Übersicht 2024 REF", "Find Übersicht 2024 REF"],
    ["Kilo Approval", "Find kilo approval"],
    [prefix + "more Source", "Search " + prefix + "more source"]
  ];
  await add(db, { project: projectId, title: prefix + "other Source" });
  service.prisma = db;
  for (const [title, query] of names) {
    const item = await add(db, { project: projectId, title });
    const found = await service.findSocratesV1ExplicitDocumentScope(projectId, query, owner);
    assert.deepEqual(found.map(row => row.id), [item.id], title);
  }
  t.diagnostic("Scoped FTS, recent, vector, duplicate titles and post-hydration revocation passed");
}

export async function exerciseScaleRetrievalControls(t, { db, sql, orgId, owner }) {
  const projectId = randomUUID();
  const sample = buildScaleFixture({ documents: 100, chunksPerDocument: 4 }, projectId, owner, randomUUID());
  await db.project.create({ data: { id: projectId, orgId, name: "Topics", slug: "topics", status: "active", createdBy: owner } });
  await db.projectMember.create({ data: { projectId, userId: owner, projectRole: "manager", isActive: true } });
  sql(seedSql(sample, randomUUID()));
  await drainSparseChunkIndex(db, { projectId });
  const { service } = fixture(db);
  const visible = new Set(sample.chunks.filter(item => item.allowed).map(item => item.id));
  const observations = [];
  for (const entry of sample.cases) {
    const rows = await service.findSocratesV1DocumentEvidence(projectId, entry.question, true, owner);
    const found = new Set(rows.map(item => item.id));
    assert(rows.every(item => visible.has(item.id)), entry.name);
    assert(entry.expected.every(id => found.has(id)), entry.name);
    if (entry.topicToken) {
      assert(rows.length > 0);
      assert(rows.every(item => item.content.toLowerCase().includes(entry.topicToken.toLowerCase())), entry.name);
    }
    observations.push({ name: entry.name, count: rows.length, expected: entry.expected.length });
  }
  t.diagnostic(JSON.stringify({ retrievalControls: observations }));
}
