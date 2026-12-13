// The supervisor forks one fresh, low-priority process at a time. No database,
// profile or API authority may be provided on the command line.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { createLocalEngine } from '../../src/desktop/engine.ts';
import { hashPassword } from '../../src/lib/auth/password.ts';
import { indexSparseChunkBatch, sparseIndexStatus } from '../../src/lib/retrieval/sparse/ingestion.ts';
import { assessRetrieval, fixtureContentHash, fixtureId, seedSql } from './benchmark-scale-native.mjs';
import { MiB, batches, continuousClients, controls, distribution, extraSql, leaks, repoRoot, round,
  runContinuousReaders, summarizeContinuous, summarizeLane, uploadCards, verifySpace, workload } from './mission-load-model.mjs';

const root = process.cwd();
const info = lstatSync(root);
if (!process.send || !/^\/private\/tmp\/orch-load-[A-Za-z0-9]{6}$/.test(root) ||
    !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('invalid_sandbox');
const dataUrl = role => 'postgresql://' + role + '@localhost/postgres?schema=public&host=' +
  encodeURIComponent(root) + '&connection_limit=10&pool_timeout=20';
const sql = input => execFileSync(fileURLToPath(new URL('.desktop/runtime/native/pgsql/bin/psql', repoRoot)),
  ['-X','-w','-q','-v','ON_ERROR_STOP=1','-U','builder','-h',root,'-d','postgres','-At'],
  { cwd: root, input, timeout: 60000, encoding: 'utf8', stdio: ['pipe','pipe','pipe'] }).trim();
let stage = 'sandbox';
let externalRequests = 0;
globalThis.fetch = async () => { externalRequests++; throw new Error('external_request_forbidden'); };
const requireCheck = (value, name) => { if (!value) { stage = name; throw new Error('check_failed'); } };
const milliseconds = () => round(performance.now());
const rss = () => Math.round(process.memoryUsage().rss / MiB);
const account = index => 'member' + index + '@example.invalid';

function checkpoint(options) {
  const fs = statfsSync(root);
  verifySpace(options, fs.bavail * fs.bsize, 0);
  requireCheck(rss() < 1280, 'memory_guard');
}

async function seed(options, db, engine, secret) {
  stage = 'create_workspace';
  const org = await db.organization.create({ data: { name: 'Shared synthetic load', slug: 'shared-load' } });
  const passwordHash = await hashPassword(secret, 4);
  const actors = [];
  for (let i = 0; i < 4; i++) {
    const email = account(i);
    const roles = { globalRole: 'owner', workspaceRoleDefault: 'manager' };
    const user = await db.user.create({ data: { email, normalizedEmail: email, passwordHash, orgId: org.id,
      displayName: 'Member ' + i, ...roles } });
    const membership = { organizationId: org.id, userId: user.id };
    await db.organizationMembership.upsert({ where: { organizationId_userId: membership },
      create: { ...membership, ...roles }, update: roles });
    actors.push(user.id);
  }
  const { id: projectId } = await engine.context.services.projectService.createProject({
    name: 'Load qualification', orgId: org.id, actorUserId: actors[0]
  });
  await db.projectMember.createMany({ data: actors.slice(1).map(userId => ({
    projectId, userId, projectRole: 'manager', isActive: true, canApproveTruthChanges: true
  })) });
  for (let i = 0; i < 20; i++) if (!await engine.worker.runOnce()) break;
  requireCheck(await db.desktopJob.count({ where: { status: { in: ['queued','running','failed'] } } }) === 0, 'initial_jobs');
  stage = 'seed_controls';
  const start = milliseconds();
  const fixture = controls(options, projectId, actors[0]);
  sql(seedSql(fixture, fixtureId('load-v1-foreign-org')));
  stage = 'seed_batches';
  let batchCount = 0;
  for (const batch of batches(options)) {
    checkpoint(options);
    sql(extraSql(batch, projectId, actors[0]));
    if (++batchCount % 40 === 0) process.send({ progress: { stage, documents: batch.end } });
  }
  sql('ANALYZE documents; ANALYZE document_versions; ANALYZE document_sections; ANALYZE document_chunks; ANALYZE sparse_chunk_index;');
  const seedMs = round(milliseconds() - start);
  stage = 'index';
  const indexStart = milliseconds();
  let processed = 0, batchesIndexed = 0;
  while (batchesIndexed < Math.ceil(options.chunks / 128) + 10) {
    if (batchesIndexed % 10 === 0) checkpoint(options);
    const result = await indexSparseChunkBatch(engine.context.prisma, { projectId, limit: 128 });
    requireCheck(!result.failed, 'index_rejected_record');
    if (!result.processed) break;
    processed += result.processed;
    if (++batchesIndexed % 100 === 0) process.send({ progress: { stage, processed } });
  }
  const indexMs = round(milliseconds() - indexStart);
  sql('ANALYZE sparse_chunk_index; ANALYZE sparse_chunk_terms;');
  const sparse = await sparseIndexStatus(engine.context.prisma, { projectId });
  const documents = await db.document.count({ where: { projectId, archivedAt: null } });
  requireCheck(documents === options.documents && processed === options.chunks && sparse.indexed === options.chunks &&
    sparse.total === sparse.indexed && !sparse.pending && !sparse.failed && !sparse.missing, 'seed_counts');
  return { internal: { projectId, ownerId: actors[0] }, result: { seedMs, indexMs, documents, batchCount,
    batchesIndexed, sparse, controlSetSha256: fixtureContentHash(fixture),
    rssMiB: rss(), databaseBytes: Number(sql("SELECT pg_database_size(current_database())")) } };
}

const client = actor => ({ headers: actor.headers, ...(actor.remoteAddress ? { remoteAddress: actor.remoteAddress } : {}) });
const post = (engine, actor, projectId, question) => engine.app.inject({
  method: 'POST', ...client(actor), url: '/v1/projects/' + projectId + '/socrates/v1/ask',
  payload: { question, selectedSources: ['documents'], maxEvidence: 10, includeHistory: false, includeArtifacts: false }
});

async function request(engine, fixture, members, actor, prompt, wave) {
  const test = fixture.cases[prompt];
  const startedMs = milliseconds();
  const response = await post(engine, members[actor], fixture.projectId, test.question);
  const endedMs = milliseconds();
  const answer = response.json().data;
  const timing = answer?.retrievalSummary?.performance;
  const validTiming = value => Number.isFinite(value) && value >= 0 ? value : null;
  return { test, answer, sample: { actor, wave, scenario: test.name, startedMs, endedMs,
    totalMs: round(endedMs - startedMs), status: response.statusCode,
    retrievalMs: validTiming(timing?.retrievalMs), postWriteRetrievalMs: validTiming(timing?.postWriteRetrievalMs),
    generationMs: validTiming(timing?.generationMs),
    forbiddenContent: leaks(response.body, fixture) } };
}

// Verify after timing. Additional citations must still resolve to a current
// section and version in the same workspace, including any freshly indexed file.
async function auditSamples(db, fixture, members, records) {
  const known = new Set(fixture.chunks.map(row => row.id));
  const extra = [...new Set(records.flatMap(row => row.answer?.citations?.map(c => c.refId) ?? []))]
    .filter(id => !known.has(id));
  const matching = extra.length ? await db.documentChunk.findMany({ where: { id: { in: extra }, projectId: fixture.projectId },
    select: { id: true, content: true, parseRevision: true, documentVersionId: true,
      documentVersion: { select: { projectId: true, parseRevision: true, status: true, documentId: true,
        document: { select: { projectId: true, archivedAt: true, currentVersionId: true } } } } } }) : [];
  for (const chunk of matching) {
    const version = chunk.documentVersion, doc = version.document;
    if (version.projectId === fixture.projectId && doc.projectId === fixture.projectId &&
        doc.currentVersionId === chunk.documentVersionId && chunk.parseRevision === version.parseRevision &&
        !doc.archivedAt && ['partial','ready'].includes(version.status)) {
      fixture.chunks.push({ id: chunk.id, projectid: fixture.projectId, documentid: version.documentId,
        versionid: chunk.documentVersionId, text: chunk.content, allowed: true });
    }
  }
  const stored = await db.socratesMessage.findMany({ where: { id: { in: records.flatMap(r => r.answer?.messageId ? [r.answer.messageId] : []) } },
    select: { id: true, role: true, responseStatus: true, sessionId: true, session: { select: { userId: true, projectId: true } } } });
  const byId = new Map(stored.map(row => [row.id, row]));
  const seen = new Set();
  return records.map(({ test, answer, sample }) => {
    const persisted = byId.get(answer?.messageId);
    const failures = answer ? assessRetrieval(answer, test, fixture).checks.filter(c => !c.passed).map(c => c.name) : ['answer_missing'];
    if (!persisted || persisted.session.userId !== members[sample.actor].id || persisted.session.projectId !== fixture.projectId ||
        persisted.sessionId !== answer.sessionId || persisted.responseStatus !== 'completed' || persisted.role !== 'assistant' ||
        seen.has(answer.messageId)) failures.push('persisted_identity_mismatch');
    seen.add(answer?.messageId);
    if (sample.forbiddenContent) failures.push('forbidden_content');
    if (sample.status !== 200 || sample.retrievalMs === null) failures.push('request_failed');
    return { ...sample, citations: answer?.citations?.length ?? 0, passed: !failures.length, failures };
  });
}

async function ingest(engine, actor, projectId, label) {
  const startedMs = milliseconds();
  const body = Array.from({ length: uploadCards }, (_, i) =>
    'Depot card ' + i + '. ' + label + ' signed delivery ' + (i + 20) + ' needs a matching receipt before customs clearance. Record package weight and verify the original seal.').join('\n\n');
  const uploaded = await engine.app.inject({ method: 'POST', ...client(actor),
    url: '/v1/projects/' + projectId + '/documents/upload',
    payload: { kind: 'reference', title: label === 'Asterwick' ? 'Depot workflow' : label + ' depot workflow', visibility: 'internal', pastedText: body } });
  requireCheck(uploaded.statusCode === 200, 'signed_upload');
  const { documentId, documentVersionId } = uploaded.json().data;
  const db = engine.context.prisma;
  const acceptedMs = milliseconds();
  for (let jobs = 1; jobs <= 24; jobs++) {
    requireCheck(await engine.worker.runOnce(), 'worker_stopped_early');
    const version = await db.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId },
      select: { status: true, parseRevision: true, projectId: true } });
    if (['partial','ready'].includes(version.status)) {
      const sparse = await sparseIndexStatus(db, { projectId, documentVersionId, parseRevision: version.parseRevision });
      requireCheck(version.projectId === projectId && sparse.total > 0 && sparse.indexed === sparse.total &&
        !sparse.pending && !sparse.failed && !sparse.missing, 'upload_unindexed');
      return { documentId, stats: { startedMs, acceptedMs, endedMs: milliseconds(), bytes: Buffer.byteLength(body), jobs,
        chunks: sparse.indexed, versionStatus: version.status } };
    }
  }
  requireCheck(false, 'worker_budget');
}

async function drainPublication(options, db, engine) {
  const startedMs = milliseconds(), queueSamples = [];
  let jobs = 0;
  for (; jobs < 48; jobs++) {
    checkpoint(options);
    if (options.continuousUpload) {
      const queue = await db.desktopJob.aggregate({ where: { status: 'queued' },
        _count: { _all: true }, _min: { createdAt: true } });
      queueSamples.push({ atMs: milliseconds(), queued: queue._count._all,
        oldestQueuedAgeMs: queue._min.createdAt ? Math.max(0, Date.now() - queue._min.createdAt.getTime()) : null });
    }
    if (!await engine.worker.runOnce()) break;
  }
  return { startedMs, endedMs: milliseconds(), jobs, queueSamples };
}

async function verifyPublication(options, db, engine, fixture, actor, drain) {
  const projectId = fixture.projectId;
  const { startedMs: start, jobs } = drain ?? await drainPublication(options, db, engine);
  const stages = ['source_package','clarified_brief','brain_graph','product_brain','live_doc'];
  const active = await db.document.findMany({ where: { projectId, archivedAt: null }, select: { currentVersionId: true } });
  const current = new Set(active.map(row => row.currentVersionId));
  const rows = await db.artifactVersion.findMany({ where: { projectId, status: 'accepted', artifactType: { in: stages } },
    select: { artifactType: true, id: true, payloadJson: true } });
  const published = new Map(rows.map(row => [row.artifactType,row]));
  const exactVersions = rows.length === stages.length && published.size === stages.length &&
    current.size === options.documents + 3 && !current.has(null) && rows.every(row => {
      const refs = row.payloadJson?.__lineage?.refs;
      if (!Array.isArray(refs)) return false;
      const ids = refs.filter(pin => pin.kind === 'document_version').map(pin => pin.id);
      return ids.length === current.size && new Set(ids).size === current.size && ids.every(id => current.has(id));
    });
  const brainId = published.get('product_brain')?.id;
  const liveId = published.get('live_doc')?.id;
  const linked = !!brainId && !!liveId && published.get('live_doc').payloadJson.generatedFromProductBrainId === brainId;
  const read = path => engine.app.inject({ method: 'GET', ...client(actor),
    url: '/v1/projects/' + projectId + '/' + path + '/current' });
  const brain = await read('brain');
  const live = await read('live-doc');
  const peerReads = linked && brain.statusCode === 200 && live.statusCode === 200 &&
    brain.json().data?.currentBrain?.artifactId === brainId && live.json().data?.version?.artifactVersionId === liveId;
  const safe = !leaks(brain.body, fixture) && !leaks(live.body, fixture);
  return { jobs, elapsedMs: round(milliseconds() - start), currentDocuments: current.size,
    ...(drain ? { drain, verifiedPeerMs: exactVersions && peerReads && safe ? milliseconds() : null } : {}),
    stages: published.size, exactVersions, linked, peerReads, safe };
}

async function measure(options, db, engine, secret, phase, identity) {
  stage = 'authenticate';
  const { projectId, ownerId } = identity;
  const fixture = controls(options, projectId, ownerId);
  const actors = [];
  for (let i = 0; i < 4; i++) {
    const email = account(i);
    const address = options.continuousUpload ? { remoteAddress: continuousClients[i] } : {};
    const { id } = await db.user.findFirstOrThrow({ where: { email } });
    const { accessToken } = await engine.context.services.authService.login({ email, password: secret, sessionMode: 'bearer' });
    actors.push({ id, ...address, headers: { 'x-orchestra-local-token': engine.localToken, authorization: 'Bearer ' + accessToken } });
  }
  requireCheck(actors[0].id === ownerId && new Set(actors.map(actor => actor.id)).size === 4, 'distinct_users');
  stage = 'cold';
  const width = phase === 'serial' ? 1 : 4;
  const cold = await Promise.all(Array.from({length: width}, (_, actor) => request(engine, fixture, actors, actor, 0, -1)));
  const rssColdMiB = rss();
  stage = 'warm';
  const raw = [], memoryAfterWaves = [];
  const labels = options.sustainedUpload || options.continuousUpload ? ['Asterwick','Elmstead','Kestrelmere'] : ['Asterwick'];
  const runUploads = async () => {
    const uploads = [];
    if (phase === 'ingestion') {
      for (const label of labels) uploads.push(await ingest(engine, actors[0], projectId, label));
      requireCheck(new Set(uploads.map(u => u.documentId)).size === labels.length, 'distinct_uploads');
    }
    return uploads;
  };
  const recordMemory = wave => {
    const memory = process.memoryUsage();
    memoryAfterWaves.push({ wave, heapUsedMiB: round(memory.heapUsed / MiB), rssMiB: round(memory.rss / MiB) });
  };
  const runWaves = async () => {
    for (const [wave, entries] of workload(phase, options.samples).entries()) {
      checkpoint(options);
      raw.push(...await Promise.all(entries.map(({actor,prompt}) => request(engine,fixture,actors,actor,prompt,wave))));
      recordMemory(wave);
    }
  };
  let uploads, drain, stoppedBy, publication = null;
  if (options.continuousUpload && phase === 'ingestion') {
    let completed = 0;
    const stream = await runContinuousReaders(async () => {
      const uploads = await runUploads();
      stage = 'publication';
      return { uploads, drain: await drainPublication(options, db, engine) };
    }, async (actor, prompt, wave) => {
      checkpoint(options);
      const record = await request(engine, fixture, actors, actor, prompt, wave);
      if (++completed % width === 0) recordMemory(completed / width - 1);
      return record;
    });
    ({ uploads, drain } = stream.result);
    stoppedBy = stream.stoppedBy;
    raw.push(...stream.samples);
  } else {
    [uploads] = await Promise.all([runUploads(), runWaves()]);
  }
  const windows = uploads.map(upload => upload.stats);
  const sum = key => windows.reduce((total, item) => total + item[key], 0);
  const ingestion = windows.length > 1 ? { startedMs: windows[0].startedMs, endedMs: windows.at(-1).endedMs,
    bytes: sum('bytes'), chunks: sum('chunks'), jobs: sum('jobs'), windows } : windows[0] ?? null;
  const rssWarmMiB = rss();
  if (drain) publication = await verifyPublication(options, db, engine, fixture, actors[1], drain);
  stage = 'controls';
  const quality = [];
  for (let i = 0; i < fixture.cases.length; i++) quality.push(await request(engine, fixture, actors, i % width, i, -2));
  for (const [index, upload] of uploads.entries()) {
    const label = labels[index];
    const prompt = fixture.cases.push({ name: 'second_member_reads_new_upload' + (index ? '_' + index : ''),
      question: 'What is required for ' + label + ' signed delivery?', expected: [], tokens: [label],
      expectedDocumentIds: [upload.documentId], minimumCitedChunksPerExpectedDocument: 1 }) - 1;
    quality.push(await request(engine, fixture, actors, 1, prompt, -2));
  }
  const denial = await post(engine, actors[0], fixture.foreignProjectId, fixture.cases[7].question);
  const missing = await post(engine, { remoteAddress: actors[0].remoteAddress, headers: { 'x-orchestra-local-token': engine.localToken } }, projectId, fixture.cases[0].question);
  const noLocal = await post(engine, { remoteAddress: actors[0].remoteAddress, headers: { authorization: actors[0].headers.authorization } }, projectId, fixture.cases[0].question);
  const session = cold[0].answer?.sessionId;
  const peer = session ? await engine.app.inject({ method: 'GET', ...client(actors[1]),
    url: '/v1/projects/' + projectId + '/socrates/sessions/' + session + '/messages' }) : null;
  // The original signed token remains valid. The changed membership must
  // independently block retrieval, even for a manager who just read the file.
  const membership = active => db.projectMember.update({ where: { projectId_userId: { projectId, userId: actors[3].id } },
    data: { isActive: active } });
  await membership(false);
  let removed;
  try { removed = await post(engine, actors[3], projectId, fixture.cases[0].question); }
  finally { await membership(true); }
  const boundaries = { foreignProjectDenied: denial.statusCode === 403 && !leaks(denial.body, fixture),
    loginRequired: missing.statusCode === 401 && !leaks(missing.body, fixture),
    localAuthorityRequired: noLocal.statusCode === 401 && !leaks(noLocal.body, fixture),
    removedUserDenied: removed.statusCode === 403 && !leaks(removed.body, fixture) && !removed.body.includes('NIMBUS_CURRENT_47'),
    peerSessionDenied: !!peer && [403,404].includes(peer.statusCode) && !/NIMBUS_CURRENT_47|__lineage/.test(peer.body) };
  stage = 'publication';
  if (options.sustainedUpload && ingestion) publication = await verifyPublication(options, db, engine, fixture, actors[1]);
  stage = 'verify';
  const audited = await auditSamples(db, fixture, actors, [...cold,...raw,...quality]);
  const coldRows = audited.slice(0, width);
  const samples = audited.slice(width, width + raw.length);
  const controlsChecked = audited.slice(width + raw.length);
  const summary = summarizeLane(samples, ingestion);
  if (drain) summary.continuous = summarizeContinuous(samples, windows, publication, stoppedBy);
  const providerRequests = Number(sql("SELECT COALESCE((SELECT jsonb_array_length(data->'timestamps') FROM desktop_limit_state WHERE key='request:desktop:external-ai'),0)"));
  const sparse = await sparseIndexStatus(engine.context.prisma, { projectId });
  const failedJobs = await db.desktopJob.count({ where: { status: 'failed' } });
  const pendingJobs = await db.desktopJob.count({ where: { status: { in: ['queued','running'] } } });
  const activeDocuments = await db.document.count({ where: { projectId, archivedAt: null } });
  const checks = {
    ...(publication ? { publicationVerified: publication.exactVersions && publication.linked &&
      publication.peerReads && publication.safe && pendingJobs === 0 } : {}),
    ...boundaries, allAnswersValid: audited.every(r => r.passed),
    noRestrictedContent: audited.every(r => !r.forbiddenContent && !r.failures.some(name => [
      'all_citations_current_same_project', 'all_open_targets_current_same_project', 'obsolete_archive_tenant_ids_absent',
      'obsolete_archive_tenant_sentinels_absent', 'persisted_identity_mismatch', 'answer_missing'
    ].includes(name))),
    noExternalCalls: externalRequests === 0 && providerRequests === 0,
    noFailedJobs: failedJobs === 0, activeDocuments: activeDocuments === options.documents + uploads.length,
    allCurrentIndexed: sparse.total === options.chunks + (ingestion?.chunks ?? 0) && sparse.indexed === sparse.total,
    measuredOverlap: !ingestion || summary.duringIngestion.attempts > 0
  };
  return { result: { phase, width, checks, passed: Object.values(checks).every(Boolean),
    ...(publication ? { publication } : {}), cold: distribution(coldRows), ...summary, ingestion, coldRows, samples, controls: controlsChecked, sparse,
    externalRequests, providerRequests, failedJobs, pendingJobs, activeDocuments, rssColdMiB, rssWarmMiB, memoryAfterWaves } };
}

process.once('message', async ({ phase, options, secret, identity }) => {
  let engine, db, result;
  try {
    requireCheck(sql('SHOW data_directory') === join(root, 'pg') && sql('SHOW listen_addresses') === '', 'cluster_scope');
    stage = 'offline_engine';
    db = new PrismaClient({ datasourceUrl: dataUrl('builder') });
    engine = await createLocalEngine({ databaseUrl: dataUrl('load_runtime'), installationRoot: join(root,'engine') });
    requireCheck(!engine.semanticSearchAvailable && engine.context.env.SOCRATES_SPARSE_RETRIEVAL, 'offline_sparse');
    result = phase === 'seed' ? await seed(options,db,engine,secret) : await measure(options,db,engine,secret,phase,identity);
    requireCheck(externalRequests === 0, 'unexpected_fetch');
  } catch {
    result = { failure: stage };
  } finally {
    try { await engine?.close(); await db?.$disconnect(); } catch { result = { failure: 'engine_shutdown' }; }
  }
  result.maxWorkerRssMiB = round(process.resourceUsage().maxRSS / 1024);
  process.send(result, () => process.disconnect());
});
