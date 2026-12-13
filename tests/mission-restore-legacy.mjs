// This is called only with a new Unix-socket PostgreSQL cluster. Apply the
// historical migration prefix before writing any data or taking a real dump.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DocumentService } from '../src/modules/documents/service.js';
import { assertReadableVersion } from '../src/modules/documents/access.js';
import { jobKeys } from '../src/lib/jobs/keys.js';
import { JobNames } from '../src/lib/jobs/types.js';
import { chunkText } from '../src/lib/retrieval/chunking.js';
import { drainSparseChunkIndex } from '../src/lib/retrieval/sparse/ingestion.js';
import { hashPassword } from '../src/lib/auth/password.js';
import { verifySnapshots } from '../scripts/desktop/operator-restore-check.js';
import {
  historySql, compactMigration, expectedHistory, compareHistory, sparseSql, compareSparse, verifyCompactBackfill
} from '../scripts/desktop/operator-restore-schema.js';

const title = 'Synthetic shared acceptance';
const record = revision => revision + ' PR-241 Ω returns records. Owner owner owner, invoice-12.';

// Freeze the V1 tokenizer output for this fixture independently of the V2
// backfill. Each record has 13 tokens, including both whole identifiers and
// their components. Title terms count twice in frequencies but once in length.
function legacyPosting(content) {
  const lines = content.split('\n');
  const n = lines.length;
  const first = lines[0] === record('first');
  assert.ok(lines.every(line => line === record(first ? 'first' : 'revised')));
  return { length: n * 13 + 3, terms: {
    synth: 2, share: 2, accep: 2, [first ? 'first' : 'revis']: n,
    '=pr-241': n, pr: n, '241': n, 'ω': n, retur: n, recor: n,
    owner: 3 * n, '=invoice-12': n, invoi: n, '12': n
  } };
}

// Keep the upload, parser, job ledger, queue and lexical completion paths.
// Only this synthetic chunk stage writes the retired relational V1 postings.
class LegacyDocumentService extends DocumentService {
  async chunkDocumentVersion(documentVersionId, parseRevision) {
    const payload = { documentVersionId, parseRevision };
    const version = await this.prisma.documentVersion.findUniqueOrThrow({
      where: { id: documentVersionId, parseRevision, document: { currentVersionId: documentVersionId, archivedAt: null } },
      include: { document: true, sections: { where: { parseRevision }, orderBy: { orderIndex: 'asc' } } }
    });
    const { projectId, document } = version;
    assert.equal(document.projectId, projectId);
    assert.equal(document.title, title);
    await assertReadableVersion(this.prisma, projectId, null, version);
    await this.startJob(JobNames.chunkDocument, jobKeys.chunkDocument(documentVersionId, parseRevision), payload);
    await this.publishDocumentStage(version, payload, null, [JobNames.chunkDocument, jobKeys.chunkDocument],
      [JobNames.embedDocumentChunks, jobKeys.embedDocumentChunks], async db => {
        let chunkIndex = 0;
        for (const section of version.sections) {
          const { headingPath, pageNumber, anchorId } = section;
          const chunks = chunkText({ content: section.normalizedText, documentTitle: title, kind: document.kind, headingPath, pageNumber });
          for (const chunk of chunks) {
            const { content, contextualContent, tokenCount, charStart, charEnd } = chunk;
            const { id } = await db.documentChunk.create({ data: {
              ...payload, projectId, sectionId: section.id, chunkIndex: chunkIndex++, pageNumber,
              content, contextualContent, lexicalContent: contextualContent, tokenCount,
              metadataJson: { headingPath, anchorId, sectionChunkIndex: chunk.chunkIndex, charStart, charEnd }
            } });
            const { length, terms } = legacyPosting(content);
            const inserted = await db.$executeRaw`
              WITH published AS (
                UPDATE sparse_chunk_index SET format=1, token_length=${length}::integer
                WHERE chunk_id=${id}::uuid AND format=0 RETURNING project_id, chunk_id
              )
              INSERT INTO sparse_chunk_terms(project_id,term,chunk_id,frequency)
              SELECT project_id, term.key, chunk_id, term.value::integer FROM published
              CROSS JOIN jsonb_each_text(${JSON.stringify(terms)}::jsonb) term`;
            assert.equal(inserted, Object.keys(terms).length);
          }
        }
        assert.ok(chunkIndex > 1);
      });
    return { skipped: false };
  }
}

export async function checkLegacyUpgrade({ t, env, sql, connect, store, url, setup, owner, account,
  fixture, project, readback, services, snapshot, clone, exerciseApi }) {
  const root = mkdtempSync(join(env.HOME, 'restore-v1-'));
  const history = db => JSON.parse(sql(db, historySql));
  const sparse = (db, format) => JSON.parse(sql(db, sparseSql(format)));
  const deploy = (db, schema) => execFileSync(process.execPath,
    ['node_modules/prisma/build/index.js', 'migrate', 'deploy', '--schema', schema],
    { env: { ...env, CHECKPOINT_DISABLE: '1', DATABASE_URL: url(db) }, timeout: 120_000 });
  try {
    const expected = await expectedHistory();
    assert.equal(expected[91].name, compactMigration);
    mkdirSync(join(root, 'migrations'));
    cpSync('prisma/schema.prisma', join(root, 'schema.prisma'));
    for (const { name } of expected.slice(0, 91)) {
      cpSync(join('prisma/migrations', name), join(root, 'migrations', name), { recursive: true });
    }
    sql('postgres', 'CREATE DATABASE legacy');
    sql('postgres', 'ALTER DATABASE legacy SET search_path TO public,extensions');
    sql('legacy', 'CREATE SCHEMA extensions');
    deploy('legacy', join(root, 'schema.prisma'));
    const legacyHistory = history('legacy');
    const shape = compareHistory(legacyHistory, legacyHistory, expected);
    assert.equal(shape.applied, 91);
    assert.equal(shape.sparse, true);
    assert.equal(shape.compact, false);
    assert.equal(shape.missing[0], compactMigration);

    const client = connect('legacy'), storage = store('legacyfiles');
    sql('legacy', setup);
    await client.user.update({ where: { id: owner }, data: { passwordHash: await hashPassword(account.password, 4) } });
    const originals = new Map();
    const legacy = services(client, storage, 'lexical', LegacyDocumentService);
    for (const revision of ['first', 'revised']) {
      const buffer = Buffer.from((record(revision) + '\n').repeat(180));
      const row = await legacy.docs.uploadFile({ actorUserId: owner, projectId: project, title,
        kind: 'reference', visibility: 'internal', fileName: 'legacy.txt', contentType: 'text/plain', buffer });
      originals.set(row.documentVersionId, buffer);
      await legacy.run();
    }
    sql('legacy', fixture);
    const receipt = sql('legacy', readback);
    const original = snapshot('legacy');
    const before = sparse('legacy', 1);
    const tables = Number(sql('legacy', 'SELECT count(*) FROM sparse_chunk_terms WHERE frequency > 1'));
    assert.ok(tables > 0, 'fixture must preserve repeated terms and their exact frequencies');
    assert.equal(original.files.length, 2, 'fixture must exercise an immutable historical version');
    assert.equal(new Set(original.files.map(file => file.document_id)).size, 1);
    assert.ok(original.files.every(file => file.valid_index && file.completed_jobs === 3 && file.chunks > 1));
    const { client: target, restored } = await clone('legacycopy', 'legacy', storage, originals);
    assert.deepEqual(compareHistory(legacyHistory, history('legacycopy'), expected), shape);
    const { chunks } = verifySnapshots(original, snapshot('legacycopy'), 'lexical');
    assert.equal(compareSparse(before, sparse('legacycopy', 1), chunks, 1).indexed, chunks);
    assert.equal(sql('legacycopy', readback), receipt);
    await exerciseApi(target, restored, original, services(target, restored, 'lexical', LegacyDocumentService).docs);

    // A wrong posting for an old or a current revision must fail even if the
    // token lengths and total number of index and term rows are unchanged.
    for (const current of ['=', '<>']) {
      const changed = JSON.parse(sql('legacycopy', `BEGIN;
        UPDATE sparse_chunk_terms t SET frequency=frequency+1
        FROM document_chunks c JOIN document_versions v ON v.id=c.document_version_id
        JOIN documents d ON d.id=v.document_id
        WHERE t.chunk_id=c.id AND d.current_version_id ${current} v.id;
        ${sparseSql(1)}; ROLLBACK;`));
      assert.throws(() => compareSparse(before, changed, chunks, 1), /differ/);
    }

    // Only the isolated restored DB receives the real forward migration.
    deploy('legacycopy', resolve('prisma/schema.prisma'));
    const upgradedHistory = history('legacycopy');
    assert.throws(() => compareHistory(legacyHistory, upgradedHistory, expected), /diverged/);
    const upgraded = compareHistory(history('postgres'), upgradedHistory, expected);
    assert.equal(upgraded.compact, true);
    assert.deepEqual(upgraded.missing, []);
    assert.equal(sql('legacycopy', 'SELECT count(*) FROM sparse_chunk_terms'), '0');
    const waiting = sparse('legacycopy', 2);
    assert.equal(compareSparse(waiting, waiting, chunks, 2).pending, chunks);
    assert.equal(waiting.indexed, 0);
    assert.throws(() => verifyCompactBackfill(before, waiting, chunks), /preserve/);

    const current = original.files.find(file => file.is_current);
    const drained = await drainSparseChunkIndex(target, {
      projectId: project, documentVersionId: current.id, parseRevision: current.parse_revision
    });
    assert.equal(drained.processed, chunks);
    const after = sparse('legacycopy', 2);
    verifyCompactBackfill(before, after, chunks);
    assert.throws(() => compareSparse(before, after, chunks, 2), /differ/);
    assert.equal(sql('legacycopy', readback), receipt);
    verifySnapshots(original, snapshot('legacycopy'), 'lexical');
    await exerciseApi(target, restored, original, services(target, restored, 'lexical').docs);
    const altered = JSON.parse(sql('legacycopy', `BEGIN;
      UPDATE sparse_chunk_index SET frequencies=frequencies || '{"changed":3}'::jsonb WHERE format=2;
      ${sparseSql(2)}; ROLLBACK;`));
    assert.throws(() => verifyCompactBackfill(before, altered, chunks), /preserve/);
    assert.deepEqual(history('legacy'), legacyHistory);
    assert.deepEqual(sparse('legacy', 1), before);
    t.diagnostic('Verified original and restored V1 at ' + shape.applied + ' migrations, then upgraded only the copy to ' +
      upgraded.applied + '. Exact current frequency maps and token lengths matched for ' + chunks + ' chunks.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
