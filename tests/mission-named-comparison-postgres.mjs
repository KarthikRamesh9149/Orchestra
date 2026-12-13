// Invoked by the disposable PostgreSQL suite. The two title permutations
// have identical sparse term counts, so body scores and UUID ties are real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SocratesService } from "../src/modules/socrates/service.ts";
import {
  drainSparseChunkIndex, searchAuthorizedAlternateChunks, searchAuthorizedSparseChunks
} from "../src/lib/retrieval/sparse/postgres.ts";

export async function exerciseNamedComparisonCoverage(t, { db, orgId, owner, client, add }) {
  const projectId = randomUUID();
  await db.project.create({ data: { id: projectId, orgId, name: "Comparison", slug: "comparison", status: "active", createdBy: owner } });
  await db.projectMember.createMany({ data: [
    { projectId, userId: owner, projectRole: "manager", isActive: true },
    { projectId, userId: client, projectRole: "client", isActive: true }
  ] });
  const long = await add(db, { project: projectId, title: "Harbor Ledger" });
  const short = await add(db, { project: projectId, title: "Ledger Harbor" });
  const hidden = await add(db, { project: projectId, title: short.title, visibility: "internal", text: "Private zircon QA-17" });
  const outside = await add(db, { project: projectId, title: "Unrequested", text: "Zircon QA-17" });
  const question = 'Compare documents "Harbor Ledger" and "Ledger Harbor" for zircon.';
  const documentIds = [long.id, short.id];
  const scope = { projectId, actorUserId: client, documentIds, query: question };
  const search = (options = {}) => searchAuthorizedSparseChunks(db, { ...scope, reserveDocumentMatches: true, ...options });
  const text = (options = {}) => searchAuthorizedAlternateChunks(db, {
    ...scope, method: "text", includeRecent: false, reserveDocumentMatches: true, ...options
  });
  const events = [];
  const service = Object.assign(Object.create(SocratesService.prototype), {
    prisma: db,
    env: { SOCRATES_SPARSE_RETRIEVAL: true, GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS: true,
      SOCRATES_MAX_EVIDENCE_EXCERPT_CHARS: 800, SOCRATES_MAX_EVIDENCE_ITEMS: 10 },
    telemetry: { increment: key => events.push(key) },
    embeddingProvider: { embedText: () => assert.fail("Named requests cannot expand to embeddings") },
    cachedV1Evidence: () => assert.fail("Named requests cannot use recent documents")
  });
  const read = () => service.findSocratesV1DocumentEvidence(projectId, question, true, client);
  const both = async (sparse, expectedFallback) => {
    service.env.SOCRATES_SPARSE_RETRIEVAL = sparse;
    events.length = 0;
    const rows = await read();
    assert.deepEqual(events, expectedFallback ? ["orchestra_socrates_sparse_incomplete_total"] : []);
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.slice(0, 2).map(row => row.id), [ids[0], last]);
    assert(rows.every(row => documentIds.includes(row.documentVersion.document.id)));
    const selected = service.selectSocratesV1Evidence(rows.map(row => service.socratesV1FromDocumentChunk(row)),
      question, "document_question", 2, new Set(["documents"]), service.comparisonSources(question, [long, short]));
    assert.deepEqual(service.socratesV1PromptEvidence(selected).map(item => item.documentId), documentIds);
    service.env.SOCRATES_SPARSE_RETRIEVAL = true;
  };

  // Fix equal timestamps and give the small document the last UUID. With
  // either strictly weaker or exactly tied scores it misses both raw cuts.
  const ids = Array.from({ length: 121 }, () => randomUUID()).sort();
  const last = ids.at(-1);
  const strong = "Zircon zircon zircon zircon QA-17.";
  const weak = "Zircon must be recorded. " + "Filing notes. ".repeat(40);
  await db.documentChunk.deleteMany({ where: { id: { in: [long.chunk, short.chunk] } } });
  await db.documentChunk.createMany({ data: ids.map((id, i) => {
    const content = id === last ? weak : strong;
    return { projectId, id, documentVersionId: id === last ? short.version : long.version,
      chunkIndex: id === last ? 0 : i, content, lexicalContent: content, tokenCount: 5,
      createdAt: new Date("2026-01-01T00:00:00Z") };
  }) });
  for (const tied of [false, true]) {
    if (tied) await db.documentChunk.update({ where: { id: last }, data: { content: strong, lexicalContent: strong } });
    assert.deepEqual(await search(), { status: "incomplete" });
    assert.deepEqual((await text({ reserveDocumentMatches: false })).ranked, ids.slice(0, 48));
    const expected = { ranked: [...ids.slice(0, 47), last], recent: [] };
    assert.deepEqual(await text(), expected);
    assert.deepEqual(await text({ documentIds: [hidden.id, ...documentIds] }), expected);
    await both(true, true);
    await both(false, false);
    await drainSparseChunkIndex(db, { projectId });
    const all = await search({ reserveDocumentMatches: false, limit: 1000 });
    assert.equal(all.status, "ready");
    assert.deepEqual(all.hits.map(hit => hit.id), ids);
    assert.equal(all.hits[0].score === all.hits.at(-1).score, tied);
    assert.deepEqual((await search({ reserveDocumentMatches: false })).hits, all.hits.slice(0, 100));
    const reserved = { status: "ready", hits: [...all.hits.slice(0, 99), all.hits.at(-1)] };
    assert.deepEqual(await search(), reserved, "retain exact authorized scores and global ordering");
    assert.deepEqual(await search({ documentIds: [hidden.id, short.id, long.id] }), reserved);
    assert.deepEqual((await search({ limit: 1 })).hits, all.hits.slice(0, 1));
    assert.deepEqual((await search({ limit: 2 })).hits, [all.hits[0], all.hits.at(-1)]);
    if (!tied) {
      const keys = await search({ requiredIdentifiers: ["QA-17"] });
      assert.deepEqual(keys.hits.map(hit => hit.id), ids.slice(0, 100));
    }
    await both(true, false);
  }

  const three = [short.id, outside.id, long.id];
  const third = await search({ documentIds: three, limit: 3 });
  assert.deepEqual(new Set(third.hits.map(hit => hit.id)), new Set([ids[0], last, outside.chunk]));
  const more = await text({ documentIds: three });
  assert.equal(more.ranked.length, 48);
  assert(more.ranked.includes(last) && more.ranked.includes(outside.chunk));

  // A previously visible winner can lose access between SQL and hydration.
  // The original document identity and the chunk must both still resolve.
  for (const sparse of [true, false]) {
    let revoked = false;
    service.env.SOCRATES_SPARSE_RETRIEVAL = sparse;
    service.prisma = db.$extends({ query: { documentChunk: { async findMany({ args, query }) {
      const rows = await query(args);
      if (args.select?.section && rows.some(row => row.id === last)) {
        revoked = true;
        await db.document.update({ where: { id: short.id }, data: { visibility: "internal" } });
      }
      return rows;
    } } } });
    await assert.rejects(read(), error => error.code === "source_access_changed");
    assert(revoked);
    await db.document.update({ where: { id: short.id }, data: { visibility: "shared_with_client" } });
    service.prisma = db;
  }
  service.env.SOCRATES_SPARSE_RETRIEVAL = true;

  // Neither a non-matching authorized passage nor the hidden title collision
  // or an unrequested, shared document may fill a genuinely absent side.
  await db.documentChunk.update({ where: { id: last }, data: { content: "Payroll.", lexicalContent: "Payroll." } });
  assert.deepEqual((await text()).ranked, ids.slice(0, 48));
  assert.deepEqual((await read()).map(row => row.id), ids.slice(0, 8));
  await drainSparseChunkIndex(db, { projectId });
  assert.deepEqual((await search({ query: "zircon" })).hits.map(hit => hit.id), ids.slice(0, 100));
  assert.deepEqual(await search({ query: "absentword" }), { status: "ready", hits: [] });
  await db.documentChunk.update({ where: { id: last }, data: { content: strong, lexicalContent: strong } });
  await db.documentVersion.update({ where: { id: short.version }, data: { parseRevision: 2 } });
  assert.equal((await search()).status, "ready", "a stale pending posting must not invalidate current versions");
  assert.deepEqual((await read()).map(row => row.id), ids.slice(0, 8));
  assert.deepEqual((await text()).ranked, ids.slice(0, 48));
  assert.deepEqual((await service.findSocratesV1ExplicitDocumentScope(projectId, question, client))
    .map(doc => doc.id).sort(), [...documentIds].sort());
  t.diagnostic("120:1 skew and ties, exact BM25 scores, ready, pending and legacy reads, grant and revision boundaries");
}
