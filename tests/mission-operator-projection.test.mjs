import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { assertInterruptedState, assertProjectionState, expectedProjection, exerciseInterruptedProjection, exerciseProjectionRetry } from '../scripts/desktop/operator-projection-drill.mjs';
import { drillFailureCode, inspectProjection, manufacture } from '../scripts/desktop/operator-restore-manufacture.mjs';

test('operator errors preserve the failing stage without returning credentials, SQL or upstream labels', async () => {
  const privateValue = 'a'.repeat(64);
  const fault = Object.assign(new Error(privateValue), { code: 'P2024', meta: { query: privateValue } });
  assert.equal(drillFailureCode(fault, 'claim'), 'interruption_claim_pool_timeout');
  assert.equal(drillFailureCode({ errorCode: 'P1000' }, 'owner'), 'interruption_owner_authentication');
  assert.equal(drillFailureCode({ code: 'ERR_MODULE_NOT_FOUND' }, 'imports'), 'interruption_imports_missing_module');
  assert.equal(drillFailureCode({ code: 'proposal_projection_mismatch' }, 'claim'), 'interruption_claim_projection_mismatch');
  assert.equal(drillFailureCode(new TypeError(privateValue), 'broker'), 'interruption_broker_type');
  assert.equal(drillFailureCode({ code: privateValue, message: privateValue }, 'receipt'), 'interruption_receipt_unknown');
  assert.equal(drillFailureCode(new Error(privateValue), privateValue), 'internal_error');
  assert.equal(drillFailureCode(new Error('unexpected_retained_projection')), 'internal_error');
  await assert.rejects(manufacture({ account: { email: 'not-an-owner' } }), error =>
    drillFailureCode(error) === 'synthetic_owner');
});

const actor = { projectId: randomUUID(), proposalId: randomUUID(), userId: randomUUID() };
const versionId = randomUUID();
const apply = expectedProjection(actor);
const live = expectedProjection(actor, versionId);

test('the disposable target, synthetic owner and pinned runtime are mandatory before any mutation', async () => {
  const nonce = 'a'.repeat(20);
  const options = { target: 'orchestra-operator-queue-' + nonce, nonce, guard: async () => true,
    api: async operation => {
      assert.equal(operation, 'projection-versions');
      return { bullmq: 'other', redis: '7.4.12' };
    }, bullmq: '5.76.6' };
  await assert.rejects(exerciseProjectionRetry({ ...options, target: 'orchestra-operator-source-' + nonce }), /wrong_retry_target/);
  await assert.rejects(exerciseProjectionRetry({ ...options, nonce: 'b'.repeat(20) }), /wrong_retry_target/);
  await assert.rejects(exerciseProjectionRetry({ ...options, guard: async () => false }), /retry_fixture_identity/);
  await assert.rejects(exerciseProjectionRetry(options), /retry_version_drift/);
  await assert.rejects(manufacture({ account: { email: 'owner@other.invalid' }, operation: 'projection-versions' }), /synthetic_owner/);
  assert.throws(() => expectedProjection({ ...actor, proposalId: "' OR true" }), /invalid_projection_identity/);
  assert.throws(() => expectedProjection(actor, ''), /invalid_projection_version/);
  const locked = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(createRequire(import.meta.url)('bullmq/package.json').version, locked.packages['node_modules/bullmq'].version);
});

test('the follow-on must bind the original actor, proposal and exact accepted Brain version', () => {
  assert.equal(apply.key, 'apply-change:' + actor.proposalId);
  assert.deepEqual(apply.payload, { projectId: actor.projectId, proposalId: actor.proposalId });
  assert.equal(live.key, ['live-doc', actor.projectId, versionId, actor.proposalId, 'accepted_change_applied'].join(':'));
  assert.deepEqual(live.payload, { projectId: actor.projectId, proposalId: actor.proposalId,
    actorUserId: actor.userId, reason: 'accepted_change_applied' });
});

for (const p of [apply, live]) {
  test(p.name + ' validates both retry counters, original Redis timestamp and cumulative SQL attempts', () => {
    const sql = { id: randomUUID(), status: 'failed', started: true, finished: true, error: 'source_access_changed',
      payload: p.payload, attempts: 3, key: p.key, name: p.name };
    const redis = { state: 'failed', timestamp: 123456, attemptsMade: 3, attemptsStarted: 3,
      paused: false, maxAttempts: 3, retained: true };
    const identity = assertProjectionState(p, sql, redis, 'failed', 3);
    for (const change of [{ error: 'handler_failed' }, { error: 'dispatch_failed' }, { attempts: 2 }, { started: false }, { finished: false },
      { payload: { ...p.payload, extra: 'field' } }, { name: 'wrong' }, { key: p.key + ':other' }]) {
      assert.throws(() => assertProjectionState(p, { ...sql, ...change }, redis, 'failed', 3), /projection_ledger/);
    }
    const pending = { ...sql, status: 'pending', started: false, finished: false, error: null };
    const waiting = { ...redis, state: 'waiting', attemptsMade: 0, attemptsStarted: 0, paused: true };
    assert.deepEqual(assertProjectionState(p, pending, waiting, 'pending', 3, identity), identity);
    for (const change of [{ attemptsStarted: 3 }, { attemptsMade: 3 }, { state: 'failed' }, { paused: false },
      { timestamp: 333 }, { retained: false }, { maxAttempts: 1 }]) {
      assert.throws(() => assertProjectionState(p, pending, { ...waiting, ...change }, 'pending', 3, identity));
    }
    const done = { ...sql, status: 'completed', attempts: 4, error: null };
    const completed = { ...redis, state: 'completed', attemptsMade: 1, attemptsStarted: 1 };
    assert.deepEqual(assertProjectionState(p, done, completed, 'completed', 4, identity), identity);
    assert.throws(() => assertProjectionState(p, { ...done, id: randomUUID() }, completed, 'completed', 4, identity), /replaced_projection/);
  });

  test(p.name + ' mutates only a paused retained failure with the exact project and job identity', async () => {
    let paused = false, state = 'failed', updates = 0;
    const job = {
      id: p.key.replaceAll(':', '|'), name: p.name, data: { ...p.payload }, getState: async () => state,
      updateData: async value => { updates++; job.data = value; }
    };
    const queue = { getJob: async () => job, isPaused: async () => paused };
    const change = () => inspectProjection(queue, { operation: 'projection-mismatch', projection: p });
    await assert.rejects(change(), /unsafe_projection_mismatch/);
    paused = true;
    for (state of ['active', 'completed', 'waiting']) await assert.rejects(change(), /unsafe_projection_mismatch/);
    state = 'failed';
    for (const wrong of [{ name: 'other' }, { id: 'foreign' }, { data: { ...p.payload, projectId: randomUUID() } }]) {
      await assert.rejects(inspectProjection({ ...queue, getJob: async () => ({ ...job, ...wrong }) },
        { operation: 'projection-mismatch', projection: p }), /unexpected_retained_projection/);
    }
    assert.equal(updates, 0);
    assert.deepEqual(await change(), { changed: true });
    await assert.rejects(change(), /unexpected_retained_projection/);
    const changed = { ...p, payload: { ...p.payload, syntheticMismatch: true } };
    assert.deepEqual(await inspectProjection(queue, { operation: 'projection-repair', projection: changed }), { fixed: true });
    assert.deepEqual(job.data, p.payload);
    assert.equal(updates, 2);
  });

  test(p.name + ' rejects a queue claim that disappears before the SQL lock is released', async () => {
    let state = 'waiting', paused = true, release = false;
    const job = { id: p.key.replaceAll(':', '|'), name: p.name, data: p.payload, getState: async () => state };
    const queue = {
      getJob: async () => job, isPaused: async () => paused,
      resume: async () => { paused = false; state = 'active'; },
      pause: async () => { paused = true; if (release) state = 'completed'; },
      getJobCounts: async () => ({ active: 1, waiting: 0, delayed: 0, prioritized: 0 })
    };
    const claim = () => inspectProjection(queue, { operation: 'projection-claim', projection: p, drain: true });
    assert.deepEqual(await claim(), { claimed: true });
    assert.equal(paused, true);
    state = 'waiting'; release = true;
    await assert.rejects(claim(), /projection_claim_lost/);
  });
}

test('a retry is rejected only by the expected HTTP conflict, and ends its synthetic session', async t => {
  let status = 409, code = 'proposal_projection_mismatch';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const path = new URL(url);
    assert.equal(path.origin, 'http://127.0.0.1:3000');
    calls.push(path.pathname.split('/').at(-1));
    const data = path.pathname.endsWith('/login') ? { user: { email: 'owner@qualification.invalid' },
      accessToken: 'synthetic', refreshToken: 'synthetic' } : { reviewDigest: 'a'.repeat(64) };
    if (path.pathname.endsWith('/accept')) {
      assert.deepEqual(JSON.parse(request.body), { reviewedDigest: data.reviewDigest });
      if (code instanceof Error) throw code;
      return Response.json({ error: { code } }, { status });
    }
    return Response.json({ data });
  });
  const request = () => manufacture({ account: { email: 'owner@qualification.invalid' },
    operation: 'retry-approve', ...actor, expectMismatch: true });
  assert.deepEqual(await request(), { rejected: true });
  status = 403;
  await assert.rejects(request(), /approve_403/);
  status = 409; code = 'source_access_changed';
  await assert.rejects(request(), /approve_409_source_access_changed/);
  code = 'private_source_768';
  await assert.rejects(request(), error => drillFailureCode(error) === 'approve_409');
  code = new Error('approve_409_proposal_projection_mismatch');
  await assert.rejects(request(), error => error === code && drillFailureCode(error) === 'internal_error');
  assert.equal(calls.filter(c => c === 'logout').length, 5);
});

test('the retry upload creates a graph node linked to its actual parsed PRD section without a provider', async t => {
  const { tsImport } = await import('tsx/esm/api');
  const { parseTextDocument } = await tsImport('../src/lib/parsers/text.ts', import.meta.url);
  const { BrainService } = await tsImport('../src/modules/brain/service.ts', import.meta.url);
  const email = 'owner@qualification.invalid';
  const projectId = randomUUID(), documentId = randomUUID(), userId = randomUUID();
  const uploads = [];
  let deduplicated = true;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'http://127.0.0.1:3000');
    const operationId = request.headers['x-idempotency-key'];
    if (!pathname.endsWith('/documents/upload')) assert.equal(operationId, undefined);
    if (pathname === '/v1/auth/login') return Response.json({ data: {
      user: { email, id: userId }, accessToken: 'synthetic', refreshToken: 'synthetic'
    } });
    if (pathname === '/v1/projects') return Response.json({ data: { id: projectId } });
    if (pathname === '/v1/projects/' + projectId + '/documents/upload') {
      assert.match(operationId, /^[a-f0-9-]{36}$/);
      uploads.push({ operationId, body: request.body });
      return Response.json({ data: { documentId, documentVersionId: uploads[0].operationId,
        operationId, status: 'pending', parseRevision: 1, deduplicated: uploads.length > 1 && deduplicated } });
    }
    assert.ok(['/v1/me/workspaces/switch', '/v1/auth/logout'].includes(pathname));
    return Response.json({ data: {} });
  });
  const source = await manufacture({ account: { email }, operation: 'retry-source', nonce: 'a'.repeat(20) });
  const retry = () => manufacture({ account: { email }, operation: 'retry-upload', projectId });
  assert.deepEqual(await retry(), source);
  assert.equal(uploads.length, 2);
  assert.notEqual(uploads[0].operationId, uploads[1].operationId);
  assert.equal(uploads[0].body, uploads[1].body);
  deduplicated = false;
  await assert.rejects(retry(), /unexpected_retry_upload/);
  const { documentVersionId } = source;
  const upload = JSON.parse(uploads[0].body);
  assert.equal(upload.kind, 'prd');
  const brain = Object.create(BrainService.prototype);
  const sectionId = randomUUID();
  function nodesFor(text) {
    const { sections } = parseTextDocument(text);
    assert.equal(sections.length, 1);
    const source = brain.buildSourcePackageFallback([{
      id: documentVersionId, document: { id: documentId, title: upload.title, kind: upload.kind },
      sections: [{ id: sectionId, anchorText: sections[0].title, normalizedText: sections[0].text }]
    }]);
    return brain.buildBrainGraphFallback(brain.buildClarifiedBriefFallback(source)).nodes;
  }
  assert.deepEqual(nodesFor('# Release review\n\nA release requires approval from three reviewers. Retain approvals for ninety days.'), []);
  assert.ok(nodesFor(upload.pastedText).some(node => node.linkedSectionIds.includes(sectionId)),
    'synthetic retry source must create a node linked to its section before proposal review');
});

test('pre-claim denial keeps SQL untouched and requires the same reset delivery before proposal review', async () => {
  const nonce = 'a'.repeat(20);
  const source = { projectId: actor.projectId, userId: actor.userId, documentId: randomUUID(), documentVersionId: versionId };
  const payload = { documentVersionId: versionId, parseRevision: 1 };
  const jobs = { parse: 'parse_document', chunk: 'chunk_document', embed: 'embed_document_chunks' };
  const parseId = randomUUID();
  const atProposal = new Error('reached proposal review');
  async function run(fault = {}) {
    let paused = false, hidden = false, phase = 'initial';
    const completed = [];
    const api = async (operation, data) => {
      if (operation === 'projection-versions') return { bullmq: '5.76.6', redis: '7.4.12' };
      if (operation === 'pause') { paused = true; return { paused }; }
      if (operation === 'retry-source') { assert.ok(paused); return source; }
      if (operation === 'retry-upload') {
        assert.deepEqual(data, { projectId: source.projectId });
        assert.ok(paused && !hidden && phase === 'failed');
        phase = 'reset';
        return { ...source, ...fault.upload };
      }
      if (operation === 'retry-propose') {
        assert.deepEqual(completed, Object.keys(jobs));
        throw atProposal;
      }
      const stage = data.projection.key.split(':')[0];
      assert.deepEqual(data.projection, { name: jobs[stage], key: stage + ':' + versionId + ':1', payload });
      if (operation === 'projection-resume') {
        assert.ok(paused && stage === 'parse');
        assert.ok(hidden ? phase === 'initial' : phase === 'reset');
        paused = false;
        phase = hidden ? 'failed' : 'completed';
        return { resumed: true };
      }
      assert.equal(operation, 'projection-state');
      const attempts = phase === 'failed' ? 3 : phase === 'completed' ? 1 : 0;
      return { state: attempts ? phase : 'waiting', paused, maxAttempts: 3, timestamp: 12345, retained: true,
        sourceAccessChanged: phase === 'failed', attemptsStarted: attempts, attemptsMade: attempts, ...fault[phase] };
    };
    const sql = async query => {
      if (query.startsWith('UPDATE documents')) {
        assert.ok(paused && query.includes(source.documentId) && query.includes(versionId) && query.includes(nonce));
        hidden = !query.includes('SET archived_at=NULL');
        return source.documentId;
      }
      if (query.startsWith('SELECT s.id')) {
        assert.ok(!hidden && phase === 'completed');
        return randomUUID() + '|' + randomUUID();
      }
      const [, key, stage] = /idempotency_key='((parse|chunk|embed):[^']+)'/.exec(query);
      const done = phase === 'completed';
      if (done) completed.push(stage);
      return JSON.stringify({ id: stage === 'parse' ? parseId : randomUUID(), key, name: jobs[stage], payload,
        status: done ? 'completed' : 'pending', started: done, finished: done, attempts: done ? 1 : 0,
        error: null, ...(phase === 'failed' && fault.claim), ...(done && fault.final) });
    };
    await exerciseProjectionRetry({ target: 'orchestra-operator-queue-' + nonce, nonce, guard: async () => true,
      bullmq: '5.76.6', sql, api, note: () => {} });
  }
  await assert.rejects(run(), error => error === atProposal);
  await assert.rejects(run({ failed: { sourceAccessChanged: false } }), /unexpected_preclaim_failure/);
  await assert.rejects(run({ failed: { attemptsMade: 2 } }), /projection_redis_status/);
  await assert.rejects(run({ claim: { attempts: 1 } }), /unexpected_preclaim_failure/);
  await assert.rejects(run({ upload: { documentVersionId: randomUUID() } }), /retry_upload_replaced_source/);
  await assert.rejects(run({ reset: { timestamp: 99999 } }), /replaced_projection/);
  await assert.rejects(run({ reset: { attemptsStarted: 3 } }), /projection_redis_status/);
  await assert.rejects(run({ reset: { attemptsMade: 3 } }), /projection_redis_status/);
  await assert.rejects(run({ final: { attempts: 2 } }), /projection_ledger_status/);
});

test('interrupted approval drills require a separate disposable target and pinned stack', async () => {
  const nonce = 'b'.repeat(20);
  const options = { target: 'orchestra-operator-queue-' + nonce, nonce, guard: async () => true, bullmq: '5.76.6',
    api: async operation => {
      assert.equal(operation, 'projection-versions');
      return { bullmq: '5.76.6', redis: 'other' };
    } };
  await assert.rejects(exerciseInterruptedProjection({ ...options, target: 'orchestra-operator-source-' + nonce }),
    /wrong_interruption_target/);
  await assert.rejects(exerciseInterruptedProjection({ ...options, guard: async () => false }), /interruption_fixture_identity/);
  await assert.rejects(exerciseInterruptedProjection(options), /interruption_version_drift/);
});

for (const p of [apply, live]) {
  test(p.name + ' interrupted handoff must preserve SQL identity and replace the broker within budget', async () => {
    const pending = p === apply ? 'pending' : 'running';
    const original = { id: randomUUID(), createdAt: 'original' };
    const waiting = { ...original, name: p.name, key: p.key, payload: p.payload, status: pending,
      attempts: 1, started: true, finished: false, error: 'decision_redelivered' };
    const queued = { retained: true, timestamp: 200, state: 'waiting', paused: true, attemptsMade: 0,
      attemptsStarted: 0, maxAttempts: 2 };
    const check = (row, broker) => assertInterruptedState(p, original, row, broker, pending, 100);
    check(waiting, queued);
    for (const change of [{ id: randomUUID() }, { createdAt: 'changed' }, { attempts: 0 }, { finished: true },
      { error: null }, { status: 'failed' }, { started: false }, { payload: { ...p.payload, actor: randomUUID() } }]) {
      assert.throws(() => check({ ...waiting, ...change }, queued), /interrupted_ledger_mismatch/);
    }
    for (const change of [{ attemptsMade: 1 }, { attemptsStarted: 1 }, { maxAttempts: 3 }, { state: 'active' },
      { timestamp: 100 }, { timestamp: 99 }, { paused: false }]) {
      assert.throws(() => check(waiting, { ...queued, ...change }), /interrupted_broker_mismatch/);
    }
    const completed = { ...waiting, status: 'completed', finished: true, error: null, attempts: 2 };
    const settled = { ...queued, state: 'completed', attemptsMade: 1, attemptsStarted: 1 };
    assertInterruptedState(p, original, completed, settled, 'completed', 200);
    assert.throws(() => assertInterruptedState(p, original, completed, settled, 'completed', 100), /interrupted_broker_mismatch/);
    assert.throws(() => assertInterruptedState(p, original, { ...completed, attempts: 3 }, settled, 'completed', 200),
      /interrupted_ledger_mismatch/);
  });

  test(p.name + ' interruption refuses unrelated, active, attempted or replaced work before any removal', async () => {
    const nonce = 'c'.repeat(20);
    const data = { target: 'orchestra-operator-queue-' + nonce, nonce, account: { email: 'owner@qualification.invalid' },
      actorId: actor.userId, operation: 'projection-interrupt', projection: p, receiptId: randomUUID(), timestamp: 100 };
    let removals = 0;
    const job = { id: p.key.replaceAll(':', '|'), name: p.name, data: p.payload, getState: async () => 'waiting',
      attemptsMade: 0, attemptsStarted: 0, opts: { attempts: 3 }, timestamp: 100, remove: async () => { removals++; } };
    const queue = { getJob: async () => job, isPaused: async () => true, getActiveCount: async () => 0 };
    for (const change of [{ target: 'orchestra-operator-source-' + nonce }, { nonce: 'd'.repeat(20) }, { account: null },
      { receiptId: null }, { timestamp: 200 }, { actorId: 'unverified' }]) {
      await assert.rejects(inspectProjection(queue, { ...data, ...change }), /unsafe_projection_interruption/);
    }
    for (const change of [{ attemptsMade: 1 }, { attemptsStarted: 1 }, { opts: { attempts: 1 } },
      { getState: async () => 'active' }, { getState: async () => 'failed' }]) {
      await assert.rejects(inspectProjection({ ...queue, getJob: async () => ({ ...job, ...change }) }, data),
        /unsafe_projection_interruption/);
    }
    await assert.rejects(inspectProjection({ ...queue, isPaused: async () => false }, data), /unsafe_projection_interruption/);
    await assert.rejects(inspectProjection({ ...queue, getActiveCount: async () => 1 }, data), /unsafe_projection_interruption/);
    assert.equal(removals, 0);
  });
}

test('an isolated interruption needs proof that both replacement attempts completed and all queued work drained', async () => {
  const nonce = 'd'.repeat(20);
  const target = 'orchestra-operator-queue-' + nonce;
  const source = { projectId: actor.projectId, userId: actor.userId, documentId: randomUUID(), documentVersionId: randomUUID() };
  const stamp = { decision: randomUUID(), audit: randomUUID(), revision: randomUUID(), at: 'fixed',
    decisionCount: 1, auditCount: 1, revisionCount: 1 };
  const phases = [];
  const rows = [apply, live].map(p => ({ id: randomUUID(), key: p.key, name: p.name, payload: p.payload,
    status: 'pending', attempts: 0, createdAt: 'fixed', started: false, finished: false, error: null }));
  const current = p => rows.find(row => row.key === p.key);
  let approvals = 0, paused = true;
  const api = async (operation, data = {}) => {
    if (operation === 'projection-versions') return { bullmq: '5.76.6', redis: '7.4.12' };
    if (operation === 'pause') { paused = true; return { paused }; }
    if (operation === 'retry-source') { assert.equal(data.interrupted, true); return source; }
    if (operation === 'retry-propose') { assert.equal(data.interrupted, true); return { proposalId: actor.proposalId }; }
    if (operation === 'retry-approve') { approvals++; return { approved: true }; }
    const p = data.projection;
    if (p.name === 'parse_document') {
      assert.equal(operation, 'projection-resume');
      assert.equal(p.payload.documentVersionId, source.documentVersionId);
      paused = false;
      return { resumed: true };
    }
    const row = current(p);
    if (operation === 'projection-state') {
      const done = row.status === 'completed';
      return { retained: true, maxAttempts: row.attempts ? 2 : 3, attemptsMade: done ? 1 : 0, attemptsStarted: done ? 1 : 0,
        state: done ? 'completed' : 'waiting', paused, timestamp: row.attempts ? 200 : 100 };
    }
    if (operation === 'projection-interrupt') {
      assert.equal(data.receiptId, row.id);
      assert.ok(paused && data.timestamp === 100 && data.target === target && data.actorId === actor.userId);
      const interrupted = p.name === apply.name ? 'pending' : 'running';
      phases.push(interrupted);
      Object.assign(row, { status: interrupted, attempts: 1, started: true, error: interrupted === 'running' ? null : 'handler_failed' });
      return { interrupted, removed: true };
    }
    if (operation === 'projection-drained') return { drained: rows.every(r => r.status === 'completed'), paused };
    assert.equal(operation, p.name === apply.name ? 'projection-claim' : 'projection-resume');
    assert.equal(row.error, 'decision_redelivered');
    Object.assign(row, { status: 'completed', attempts: 2, finished: true, error: null });
    paused = p.name === apply.name;
    return { resumed: !paused, claimed: paused };
  };
  const sql = async query => {
    if (query.startsWith('SELECT s.id')) return randomUUID() + '|' + randomUUID();
    if (query.startsWith('SELECT accepted_brain_version_id')) return versionId;
    if (query.includes("'decisionCount'")) return JSON.stringify(stamp);
    if (query.includes("'unsettled'")) return JSON.stringify({ brain: 2, live: 2, linked: 1, jobs: 2, unsettled: 0 });
    const row = rows.find(r => query.includes(r.key));
    assert.ok(row);
    if (query.startsWith('UPDATE job_runs')) {
      assert.ok(paused && query.includes(nonce) && query.includes(row.id) && query.includes("interval '10 minutes'"));
      row.error = 'decision_redelivered';
      return row.id;
    }
    return JSON.stringify(row);
  };
  const result = await exerciseInterruptedProjection({ nonce, target, guard: async () => true, api, sql,
    lockPending: async (key, run) => { assert.equal(key, apply.key); await run(); }, note() {}, bullmq: '5.76.6' });
  assert.deepEqual(phases, ['pending', 'running']);
  assert.equal(approvals, 2);
  assert.equal(result.parent.sqlAttempts, 2);
  assert.equal(result.child.brokerAttemptsAvailable, 2);
  assert.equal(result.drained, true);
});
