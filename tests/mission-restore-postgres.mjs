// Opt-in, offline. Isolated Unix-socket PostgreSQL, real migrations, service
// upload, durable queue, parser, pgvector, encrypted archive and physical files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PrismaClient } from '@prisma/client';
import pino from 'pino';
import { buildApp } from '../src/app/build-app.js';
import { AuthService } from '../src/modules/auth/service.js';
import { hashPassword } from '../src/lib/auth/password.js';
import { probeRestore } from '../scripts/desktop/operator-restore-probe.mjs';
import { checkLegacyUpgrade } from './mission-restore-legacy.mjs';
import { checkDocuments, checkDriveRoutes } from './mission-documents-postgres.mjs';
import { AppError } from '../src/app/errors.js';
import { validateRecoveryArchive } from '../src/desktop/recovery-archive.js';
import { PostgresJobDispatcher } from '../src/lib/jobs/postgres.js';
import { encryptBackup, decryptBackup } from '../src/lib/storage/encrypted-backup.js';
import { PrivateLocalStorageDriver } from '../src/lib/storage/private-local.js';
import { TelemetryService } from '../src/lib/observability/telemetry.js';
import { AuditService } from '../src/modules/audit/service.js';
import { DocumentService } from '../src/modules/documents/service.js';
import { ProjectService } from '../src/modules/projects/service.js';
import { syntheticDocuments } from './fixtures/mission-documents.ts';
import { historySql, expectedHistory, compareHistory, sparseSql, compareSparse } from '../scripts/desktop/operator-restore-schema.ts';
import { restoreSnapshotSql, syntheticGuardSql, verifySnapshots } from '../scripts/desktop/operator-restore-check.ts';

const bin = resolve('.desktop/runtime/native/pgsql/bin');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = readFileSync('scripts/desktop/operator-restore-fixture.sql', 'utf8');
const readback = readFileSync('scripts/desktop/operator-restore-readback.sql', 'utf8');
const org = randomUUID(), owner = randomUUID(), project = randomUUID(), revoked = randomUUID(), foreign = randomUUID();
const setup = `
  INSERT INTO organizations(id,name,slug,updated_at) VALUES ('${org}','Synthetic','restore',now()),
    ('${foreign}','Synthetic foreign','foreign',now());
  INSERT INTO users(id,org_id,email,normalized_email,display_name,global_role,workspace_role_default,updated_at)
    SELECT id::uuid,'${org}',email,email,'Synthetic owner','owner','manager',now()
    FROM (VALUES ('${owner}','owner@qualification.invalid'),('${revoked}','former@qualification.invalid')) x(id,email);
  INSERT INTO projects(id,org_id,name,slug,status,created_by,updated_at) VALUES
    ('${project}','${org}','Synthetic renamed drill','drill','active','${owner}',now()),
    ('${foreign}','${foreign}','Synthetic foreign','foreign','active','${owner}',now());
  INSERT INTO project_members(id,project_id,user_id,project_role,is_active,updated_at) VALUES
    (gen_random_uuid(),'${project}','${owner}','manager',true,now()),
    (gen_random_uuid(),'${project}','${revoked}','dev',false,now());`;

const account = { email: 'owner@qualification.invalid', password: randomBytes(24).toString('hex') };
async function documentApp(db, docs) {
  // Real auth routes, JWT/session checks, file stream and logout, with Fastify's
  // in-process transport. No listening socket, credentials or network provider.
  const env = { NODE_ENV: 'test', RUNTIME_PROFILE: 'self-hosted', CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
    APP_BASE_URL: 'http://127.0.0.1:3000', JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(32).toString('hex'), JWT_ACCESS_TTL: '10m', JWT_REFRESH_TTL: '1d',
    RATE_LIMIT_ENABLED: false, RATE_LIMIT_MAX: 100, RATE_LIMIT_WINDOW_MS: 60000, AUTH_RATE_LIMIT_MAX: 20,
    AUTH_RATE_LIMIT_WINDOW_MS: 60000, MAX_FILE_SIZE_BYTES: 100000 };
  return buildApp({ env, logger: pino({ level: 'silent' }), prisma: db, telemetry: new TelemetryService(),
    services: { authService: new AuthService(db, env, new AuditService(db)), documentService: docs } });
}

async function exerciseApi(db, storage, snapshot, docs) {
  const app = await documentApp(db, docs);
  try {
    const send = async (url, options) => {
      const { method, headers, body } = options;
      const response = await app.inject({ url: new URL(url).pathname, method, headers, payload: body });
      return new Response(response.rawPayload, { status: response.statusCode });
    };
    const summary = await probeRestore({ account, ...snapshot }, storage, send);
    assert.deepEqual(summary, { objects: snapshot.files.length, downloads: 1, denied: 2 });
    if (snapshot.files.length > 1) {
      const history = snapshot.files.find(row => !row.is_current);
      const corrupt = { getObject: async key => key === history.file_key ? Buffer.from('changed') : storage.getObject(key) };
      await assert.rejects(probeRestore({ account, ...snapshot }, corrupt, send), /SHA-256/);
    }
    const replace = async (url, options) => {
      if (options.headers.authorization && url.endsWith('/file')) return new Response('changed');
      return send(url, options);
    };
    await assert.rejects(probeRestore({ account, ...snapshot }, storage, replace), /SHA-256/);
    await assert.rejects(probeRestore({ account, ...snapshot }, storage, async () => new Response('leaked')), /denial/);
    assert.equal(await db.refreshToken.count({ where: { userId: owner, revokedAt: null } }), 0);
  } finally { await app.close(); }
}

function services(client, storage, mode, Documents = DocumentService) {
  const queue = new PostgresJobDispatcher(client);
  // Isolate the three document handlers from unrelated AI projection work.
  const handlers = { parse_document: 'processDocumentVersion', chunk_document: 'chunkDocumentVersion',
    embed_document_chunks: 'embedDocumentChunks' };
  const jobs = { async enqueue(name, payload, key) {
    if (Object.hasOwn(handlers, name)) await queue.enqueue(name, payload, key);
  } };
  let calls = 0;
  const embeddings = {
    unavailable: mode === 'lexical',
    async embedText() {
      // Deterministic nonzero pgvector values, no provider or network calls.
      if (mode === 'partial' && calls++) throw new AppError(503, 'Synthetic interruption', 'ai_revoked');
      return Array(1536).fill(0.125);
    }
  };
  const audit = new AuditService(client);
  const projects = new ProjectService(client, audit, jobs);
  const docs = new Documents(client, storage, jobs, embeddings, undefined, projects, audit, new TelemetryService(),
    { RUNTIME_PROFILE: 'desktop-local', MVP_BETA_MODE: false });
  return { docs, queue, audit, projects, jobs, async run() {
    for (const [name, method] of Object.entries(handlers)) {
      const job = await queue.claim();
      assert.equal(job?.name, name);
      const result = await docs[method](job.payload.documentVersionId, job.payload.parseRevision);
      assert.equal(result.skipped, false);
      assert.equal(await queue.complete(job), true);
    }
    assert.equal(await queue.claim(), null);
  } };
}

test('encrypted backup and recovery preserve every indexing mode and interrupted jobs', async t => {
  const root = mkdtempSync('/tmp/orchestra-restore-');
  const data = join(root, 'db');
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', HOME: root };
  const invoke = (name, args, input) => execFileSync(join(bin, name), args, {
    env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, input
  });
  const dbArgs = ['-h', root, '-U', 'builder'];
  const sql = (db, query) => invoke('psql', [...dbArgs, '-d', db, '-XqAt', '-v', 'ON_ERROR_STOP=1'], query).toString().trim();
  const snapshot = db => JSON.parse(sql(db, restoreSnapshotSql));
  const url = db => 'postgresql://builder@localhost/' + db + '?connection_limit=1&host=' + encodeURIComponent(root);
  const clients = [];
  const connect = db => {
    const client = new PrismaClient({ datasources: { db: { url: url(db) } } });
    clients.push(client);
    return client;
  };
  const store = label => {
    const path = join(root, label);
    mkdirSync(path, { mode: 0o700 });
    return new PrivateLocalStorageDriver(path);
  };
  let started = false;
  try {
    invoke('initdb', ['-D', data, '-U', 'builder', '--no-locale', '-E', 'UTF8', '--auth-host=reject', '--auth-local=trust']);
    appendFileSync(join(data, 'postgresql.conf'), "\nlisten_addresses = ''\nunix_socket_directories = '" + root + "'\nunix_socket_permissions = 0700\n");
    invoke('pg_ctl', ['-D', data, '-l', join(root, 'server.log'), '-w', 'start']);
    started = true;
    sql('postgres', 'CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;' +
      'CREATE SCHEMA extensions; ALTER DATABASE postgres SET search_path TO public,extensions;');
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...env, CHECKPOINT_DISABLE: '1', DATABASE_URL: url('postgres') }, timeout: 120_000
    });
    const source = connect('postgres'), storage = store('source');
    sql('postgres', setup);
    await source.user.update({ where: { id: owner }, data: { passwordHash: await hashPassword(account.password, 4) } });
    assert.equal(sql('postgres', syntheticGuardSql), 't');
    t.diagnostic('Applied migrations=' + sql('postgres', 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL'));
    const originals = new Map();
    async function upload(mode, title = 'Synthetic shared acceptance') {
      const body = Buffer.from((mode + ' synthetic Ω export retains owner and punctuation.\r\n').repeat(180));
      const worker = services(source, storage, mode);
      const row = await worker.docs.uploadFile({ actorUserId: owner, projectId: project, title, kind: 'reference',
        visibility: 'internal', fileName: 'source.txt', contentType: 'text/plain', buffer: body });
      originals.set(row.documentVersionId, body);
      return { ...worker, row, body };
    }
    async function clone(db, from = 'postgres', fileStore = storage, sourceBodies = originals) {
      const dump = invoke('pg_dump', [...dbArgs, '-Fc', '-d', from]);
      const files = [];
      for (const file of snapshot(from).files) {
        const bytes = await fileStore.getObject(file.file_key);
        assert.deepEqual(bytes, sourceBodies.get(file.id));
        files.push({ key: 'files/' + file.file_key, body: bytes.toString('base64'), hash: hash(bytes) });
      }
      const payload = { version: 1, serverId: randomUUID(), configurationHash: hash('synthetic'),
        image: 'sha256:' + hash('fixture'), createdAt: new Date().toISOString(), files, keys: [],
        dump: dump.toString('base64'), dumpHash: hash(dump) };
      const password = randomBytes(32).toString('hex');
      const archive = encryptBackup(Buffer.from(JSON.stringify(payload)), password);
      const corrupt = Buffer.from(archive);
      corrupt[corrupt.length - 1] ^= 1;
      assert.throws(() => decryptBackup(corrupt, password));
      const recovered = validateRecoveryArchive(JSON.parse(decryptBackup(archive, password).toString()));
      sql('postgres', 'CREATE DATABASE ' + db);
      sql('postgres', 'ALTER DATABASE ' + db + ' SET search_path TO public,extensions');
      invoke('pg_restore', [...dbArgs, '-d', db, '--single-transaction', '--exit-on-error'], Buffer.from(recovered.dump, 'base64'));
      const restored = store(db);
      for (const file of recovered.files) {
        const key = file.key.slice('files/'.length);
        await restored.putObject({ key, body: Buffer.from(file.body, 'base64'), contentType: 'text/plain' });
        assert.deepEqual(await restored.getObject(key), await fileStore.getObject(key));
      }
      return { client: connect(db), restored };
    }

    for (const mode of ['embedded', 'lexical', 'partial']) {
      await t.test(mode + ' files, history and grants survive dump and restore', async () => {
        const { run, row, body } = await upload(mode);
        await run();
        sql('postgres', fixture);
        const before = snapshot('postgres');
        sql('postgres', fixture);
        assert.deepEqual(snapshot('postgres'), before, 'seeding twice must be idempotent');
        const expected = sql('postgres', readback);
        assert.match(expected, /^PASS accepted=1 superseded=1 proposal=1 receipt=1 sha256=[0-9a-f]{64}$/);
        const { client, restored } = await clone(mode);
        assert.equal(sql(mode, readback), expected);
        const after = snapshot(mode);
        const result = verifySnapshots(before, after, mode);
        const history = compareHistory(JSON.parse(sql('postgres', historySql)), JSON.parse(sql(mode, historySql)), await expectedHistory());
        assert.ok(history.sparse && history.compact && !history.missing.length);
        const sparse = compareSparse(JSON.parse(sql('postgres', sparseSql(2))), JSON.parse(sql(mode, sparseSql(2))), result.chunks, 2);
        assert.equal(sparse.indexed, result.chunks);
        const spans = await client.documentChunk.findMany({
          where: { documentVersionId: row.documentVersionId }, include: { section: true }
        });
        assert.ok(spans.length);
        for (const span of spans) {
          const { charStart, charEnd } = span.metadataJson;
          assert.ok(Number.isInteger(charStart) && charStart >= 0 && charEnd > charStart);
          assert.equal(span.section.normalizedText.slice(charStart, charEnd), span.content);
          assert.ok(span.contextualContent.endsWith(span.content));
        }
        assert.equal(result.documents, 1);
        assert.equal(after.files.length, originals.size);
        assert.deepEqual(after.forbidden_projects, [foreign]);
        const { docs } = services(client, restored, mode);
        await exerciseApi(source, storage, before, services(source, storage, mode).docs);
        await exerciseApi(client, restored, before, docs);
        const file = await docs.getOriginalFile(project, row.documentId, owner);
        const chunks = [];
        for await (const chunk of file.stream) chunks.push(chunk);
        assert.deepEqual(Buffer.concat(chunks), body);
        await assert.rejects(docs.getOriginalFile(project, row.documentId, revoked), e => [403, 404].includes(e.statusCode));
        await assert.rejects(docs.getOriginalFile(foreign, row.documentId, owner), e => [403, 404].includes(e.statusCode));
        if (mode !== 'embedded') assert.throws(() => verifySnapshots(before, after, 'embedded'), /Expected embedded/);
        t.diagnostic(mode + ' vectors=' + result.vectors + '/' + result.chunks + ', original files=' + originals.size);
      });
    }

    await t.test('tampering with grants, jobs, decisions, versions, sections and vectors fails closed', () => {
      const before = snapshot('postgres');
      const changes = [
        ['project_members', "UPDATE project_members SET is_active=true WHERE NOT is_active"],
        ['organization_memberships', "UPDATE organization_memberships SET is_active=false"],
        ['decision_records', "UPDATE decision_records SET statement='changed' WHERE status='superseded'"],
        ['decision_receipts', "UPDATE decision_receipts SET content_hash=repeat('1',64)"],
        ['spec_change_proposals', "UPDATE spec_change_proposals SET summary='changed'"],
        ['job_runs', "UPDATE job_runs SET status='failed' WHERE job_type='embed_document_chunks'"],
        ['document_sections', "UPDATE document_sections SET normalized_text='changed'"],
        ['document_chunks', "UPDATE document_chunks SET embedding=NULL WHERE embedding IS NOT NULL"],
        ['document_versions', "UPDATE document_versions SET checksum_sha256=repeat('0',64) WHERE id IN (SELECT current_version_id FROM documents)"],
        ['documents', "UPDATE documents SET current_version_id=(SELECT id FROM document_versions ORDER BY created_at LIMIT 1)"]
      ];
      for (const [name, change] of changes) {
        const query = restoreSnapshotSql.replace('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'BEGIN; ' + change + ';')
          .replace('COMMIT;', 'ROLLBACK;');
        const after = JSON.parse(sql('partial', query));
        assert.throws(() => verifySnapshots(before, after, 'partial'), new RegExp(name));
      }
      const original = JSON.parse(sql('postgres', sparseSql(2)));
      const pending = JSON.parse(sql('partial', 'BEGIN; UPDATE sparse_chunk_index SET format=0,token_length=NULL;' + sparseSql(2) + ';ROLLBACK;'));
      assert.equal(compareSparse(pending, pending, original.indexed, 2).pending, original.indexed);
      assert.throws(() => compareSparse(original, pending, original.indexed, 2), /differ/);
      const missing = JSON.parse(sql('partial', 'BEGIN; DELETE FROM sparse_chunk_index;' + sparseSql(2) + ';ROLLBACK;'));
      assert.throws(() => compareSparse(missing, missing, original.indexed, 2), /corrupt/);
      assert.deepEqual(snapshot('partial'), before);
    });

    await t.test('compact frequencies, empty maps, unsupported rows and retired postings are independently verified', () => {
      const original = JSON.parse(sql('partial', sparseSql(2)));
      const simulated = changes => JSON.parse(sql('partial', 'BEGIN; ' + changes + ';' + sparseSql(2) + ';ROLLBACK;'));
      const rejectIdentical = row => assert.throws(() => compareSparse(row, row, original.indexed, 2), /corrupt/);
      // Test the verifier independently of the database CHECKs. These
      // deliberately malformed rows exist only until the test transaction rolls back.
      const forge = value => simulated('ALTER TABLE sparse_chunk_index DROP CONSTRAINT sparse_chunk_compact; ' +
        'UPDATE sparse_chunk_index SET frequencies=' + value);
      for (const value of [
        null, [], {}, 1, { term: 0 }, { term: -1 }, { term: 1.5 }, { term: '1' },
        { term: true }, { term: 2147483648 }, { term: [1] }, { term: null }, { term: { count: 1 } }, { '': 3 }
      ]) rejectIdentical(forge("'" + JSON.stringify(value) + "'::jsonb"));
      rejectIdentical(forge('NULL'));
      rejectIdentical(simulated('ALTER TABLE sparse_chunk_terms DROP CONSTRAINT sparse_v1_retired; ' +
        "INSERT INTO sparse_chunk_terms SELECT project_id,'leftover',chunk_id,1 FROM sparse_chunk_index LIMIT 1"));
      rejectIdentical(simulated("UPDATE sparse_chunk_index SET project_id='" + foreign + "'"));
      const unsupported = simulated('UPDATE sparse_chunk_index SET format=-1, token_length=NULL');
      assert.equal(compareSparse(unsupported, unsupported, original.indexed, 2).unsupported, original.indexed);
      const empty = simulated("UPDATE sparse_chunk_index SET frequencies='{}'::jsonb, token_length=0");
      assert.equal(compareSparse(empty, empty, original.indexed, 2).indexed, original.indexed);
      for (const op of ['=', '<>']) {
        const altered = simulated("UPDATE sparse_chunk_index i SET frequencies=frequencies || jsonb_build_object('changed',3) " +
          "FROM document_versions v JOIN documents d ON d.id=v.document_id " +
          "WHERE i.document_version_id=v.id AND d.current_version_id " + op + " v.id");
        assert.equal(altered.invalid, 0, 'well-formed changes must be caught by physical digest comparison');
        assert.notEqual(altered.hash, original.hash);
        assert.equal(altered.currentHash === original.currentHash, op === '<>');
        assert.throws(() => compareSparse(original, altered, original.indexed, 2), /differ/);
      }
      assert.deepEqual(JSON.parse(sql('partial', sparseSql(2))), original);
    });

    await t.test('a real V1 dump survives a separate compact upgrade and bounded current-version backfill', async () => {
      await checkLegacyUpgrade({ t, env, sql, connect, store, url, setup, owner, account,
        fixture, project, readback, services, snapshot, clone, exerciseApi });
    });

    await t.test('generated files, Live Doc and comments recheck historical input grants', async () => {
      const { client, restored } = await clone('lineage');
      await checkDocuments({ client, services: services(client, restored, 'lexical'), project, owner, revoked });
    });

    await t.test('retained Drive imports stay readable until withdrawal, deselection, conflict or loss of binding', async () => {
      const { client, restored } = await clone('retained');
      const worker = services(client, restored, 'lexical');
      const app = await documentApp(client, worker.docs);
      try {
        await checkDriveRoutes({ client, worker, app, org, project, owner, account });
      } finally { await app.close(); }
    });

    await t.test('document ingestion retains physical page numbers and safe parser diagnostics', async () => {
      const { client, restored } = await clone('ingestion');
      const worker = services(client, restored, 'lexical');
      const { pages, columns, xlsx, csv, docx } = await syntheticDocuments();
      const ingest = async (name, buffer, contentType) => {
        const row = await worker.docs.uploadFile({ actorUserId: owner, projectId: project, title: name,
          kind: 'reference', visibility: 'internal', fileName: name, contentType, buffer });
        await worker.run();
        const summary = await worker.docs.getDocument(project, row.documentId, owner);
        const sections = await client.documentSection.findMany({
          where: { documentVersionId: row.documentVersionId }, orderBy: { orderIndex: 'asc' }, include: { chunks: true }
        });
        assert.ok(sections.length > 0);
        for (const section of sections) {
          assert.ok(section.chunks.length);
          for (const chunk of section.chunks) {
            const { charStart, charEnd } = chunk.metadataJson;
            assert.equal(chunk.content, section.normalizedText.slice(charStart, charEnd));
            assert.equal(chunk.pageNumber, section.pageNumber);
          }
        }
        return { summary, sections, row };
      };
      const mixed = await ingest('mixed.pdf', pages, 'application/pdf');
      assert.deepEqual(mixed.sections.map(s => s.pageNumber), [1, 3]);
      assert.equal(mixed.summary.currentVersion.parseConfidence, null);
      assert.deepEqual(mixed.summary.currentVersion.parseWarning, {
        code: 'document_pdf_pages_without_text', pagesWithoutText: [2, 4]
      });
      await client.documentVersion.update({ where: { id: mixed.row.documentVersionId },
        data: { parseWarningJson: { code: 'document_pdf_pages_without_text', pagesWithoutText: ['private path'], extra: 'invalid' } } });
      assert.equal((await worker.docs.getDocument(project, mixed.row.documentId, owner)).currentVersion.parseWarning, undefined);
      const prose = await ingest('columns.pdf', columns, 'application/pdf');
      assert.deepEqual(prose.sections.map(s => s.metadataJson.column || 0), [0, 1, 2]);
      const sheet = await ingest('records.xlsx', xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.deepEqual(sheet.sections[1].metadataJson.sourceRows, [9, 14]);
      const records = await ingest('rows.csv', csv, 'text/csv');
      assert.deepEqual(records.sections[1].metadataJson.sourceRows, [2, 4]);
      const specification = await ingest('spec.docx', docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      assert.deepEqual(specification.sections[1].headingPath, ['Procurement', 'Coverage']);
    });

    await t.test('interrupted parse is fenced and explicitly retried on the recovered queue', async () => {
      const worker = await upload('lexical', 'Interrupted synthetic upload');
      const abandoned = await worker.queue.claim();
      assert.equal(abandoned.name, 'parse_document');
      const { client, restored } = await clone('interrupted');
      const recovered = services(client, restored, 'lexical');
      await client.$executeRaw`UPDATE desktop_jobs SET lease_until=now()-interval '1 second' WHERE id=${abandoned.id}::uuid`;
      assert.equal(await recovered.queue.claim(), null);
      assert.equal(await recovered.queue.complete(abandoned), false);
      assert.equal(await recovered.queue.retryFailed(abandoned.id), true);
      assert.equal(await recovered.queue.retryFailed(abandoned.id), false);
      await client.$executeRaw`UPDATE desktop_jobs SET available_at=now() WHERE id=${abandoned.id}::uuid`;
      await recovered.run();
      assert.equal(await recovered.queue.complete(abandoned), false);
      const row = snapshot('interrupted').files.find(file => file.id === worker.row.documentVersionId);
      assert.equal(row.completed_jobs, 3);
      assert.equal(row.status, 'partial');
      assert.equal(row.vectors, 0);
      assert.equal(row.valid_index, true);
      assert.equal(sql('interrupted', readback), sql('postgres', readback));
    });
  } finally {
    await Promise.allSettled(clients.map(client => client.$disconnect()));
    if (started) invoke('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(root, { force: true, recursive: true });
  }
});
