// Passed to Node inside a disposable API container. Synthetic credentials and
// request bodies arrive on stdin. Return only generated IDs or test outcomes.
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

// Only failures constructed in this module can supply a public label. Even
// an all-lowercase upstream exception can contain a password or a nonce.
class DrillFailure extends Error {}

const errorClasses = new Map([
  ['P1000', 'authentication'], ['P1001', 'connection'], ['P1002', 'connection_timeout'],
  ['P1010', 'privilege'], ['P1017', 'disconnected'], ['P2010', 'query'], ['P2021', 'missing_table'],
  ['P2022', 'missing_column'], ['P2024', 'pool_timeout'], ['P2025', 'missing_row'],
  ['P2028', 'transaction'], ['P2034', 'transaction_conflict'], ['P2037', 'connections'],
  ['ENOENT', 'missing_file'], ['EACCES', 'access'], ['ECONNREFUSED', 'refused'],
  ['ETIMEDOUT', 'timeout'], ['ERR_MODULE_NOT_FOUND', 'missing_module'],
  ['job_payload_invalid', 'payload'], ['proposal_projection_mismatch', 'projection_mismatch'],
  ['proposal_projection_retry_unavailable', 'claim_unavailable']
]);
const interruptionStages = new Set(['imports', 'credential', 'client', 'owner', 'proposal', 'receipt',
  'claim', 'claimed_receipt', 'broker', 'removal', 'pending', 'disconnect']);

export function drillFailureCode(error, stage) {
  if (error instanceof DrillFailure) return error.message;
  const category = errorClasses.get(error?.code) ?? errorClasses.get(error?.errorCode) ??
    (error instanceof TypeError ? 'type' : error instanceof SyntaxError ? 'syntax' : 'unknown');
  if (interruptionStages.has(stage)) return 'interruption_' + stage + '_' + category;
  return category === 'unknown' ? 'internal_error' : 'operation_' + category;
}

// This code is evaluated inside the isolated target API container. Return
// counts and identifiers only, never queue payloads, credentials or errors.
export async function inspectProjection(queue, data) {
  const { operation, projection: { name, key, payload } } = data;
  const id = key.replaceAll(':', '|');
  const job = await queue.getJob(id);
  if (!job || job.id !== id || job.name !== name || !isDeepStrictEqual(job.data, payload)) {
    throw new DrillFailure('unexpected_retained_projection');
  }
  const paused = await queue.isPaused();
  const state = await job.getState();
  if (operation === 'projection-interrupt') {
    if (!paused || !['waiting', 'paused'].includes(state) || job.attemptsMade !== 0 ||
        job.attemptsStarted !== 0 || job.opts?.attempts !== 3 || await queue.getActiveCount() !== 0 ||
        !Number.isSafeInteger(job.timestamp) || job.timestamp !== data.timestamp ||
        data.account?.email !== 'owner@qualification.invalid' || !/^[a-f0-9]{20}$/.test(data.nonce) ||
        data.target !== 'orchestra-operator-queue-' + data.nonce ||
        !['apply_accepted_change', 'generate_live_doc'].includes(name) ||
        ![payload.projectId, payload.proposalId, data.actorId, data.receiptId].every(value =>
          typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value))) {
      throw new DrillFailure('unsafe_projection_interruption');
    }
    return interruptProjection(queue, job, data);
  }
  if (operation === 'projection-mismatch') {
    if (state !== 'failed' || !paused) throw new DrillFailure('unsafe_projection_mismatch');
    await job.updateData({ ...payload, syntheticMismatch: true });
    return { changed: true };
  }
  if (operation === 'projection-drained') {
    if (name !== 'generate_live_doc' || state !== 'completed') throw new DrillFailure('drain_receipt_missing');
    const counts = await queue.getJobCounts('active', 'waiting', 'delayed', 'prioritized', 'waiting-children', 'paused');
    return { drained: ['active', 'waiting', 'delayed', 'prioritized', 'waiting-children', 'paused']
      .every(key => counts[key] === 0), paused };
  }
  if (operation === 'projection-claim') {
    if (!paused || !['waiting', 'paused'].includes(state)) throw new DrillFailure('projection_not_queued');
    await queue.resume();
    // The operator holds a FOR UPDATE lock on exactly this job_runs row.
    // The real worker must claim it before the lock can be released.
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
      if (await job.getState() === 'active') {
        const c = await queue.getJobCounts('active', 'waiting', 'delayed', 'prioritized');
        if (!data.drain || (c.active === 1 && !c.waiting && !c.delayed && !c.prioritized)) {
          await queue.pause();
          if (!await queue.isPaused() || await job.getState() !== 'active') throw new DrillFailure('projection_claim_lost');
          return { claimed: true };
        }
      }
      await wait(40);
    }
    throw new DrillFailure('projection_claim_timeout');
  }
  if (operation === 'projection-resume') {
    if (!paused) throw new DrillFailure('projection_queue_not_paused');
    await queue.resume();
    return { resumed: true };
  }
  if (operation === 'projection-repair') {
    if (!paused || state !== 'failed' || payload.syntheticMismatch !== true) throw new DrillFailure('unsafe_projection_repair');
    const { syntheticMismatch: _, ...original } = payload;
    await job.updateData(original);
    return { fixed: true };
  }
  if (operation !== 'projection-state') throw new DrillFailure('unknown_projection_operation');
  return { state, paused, timestamp: job.timestamp, attemptsMade: job.attemptsMade,
    sourceAccessChanged: job.failedReason === 'source_access_changed',
    attemptsStarted: job.attemptsStarted, maxAttempts: job.opts.attempts, retained: job.opts.removeOnFail === 100 };
}

// Executed only in the isolated API container. Use its runtime role and
// compiled SQL claim, with no live handler or application-process signals.
// A single process-local callback abandons the Live Doc attempt. Closing
// the two clients lets only this disposable command exit without an ack.
async function interruptProjection(queue, job, data) {
  let stage = 'imports';
  try {
    return await performInterruption(queue, job, data, next => { stage = next; });
  } catch (error) {
    throw new DrillFailure(drillFailureCode(error, stage));
  }
}

async function performInterruption(queue, job, data, mark) {
  const { nonce, actorId, receiptId, projection: { name, key, payload } } = data;
  const { projectId, proposalId } = payload;
  const running = name === 'generate_live_doc';
  if (process.cwd() !== '/app' || queue.name !== 'orchestra-shared-v1-jobs') throw new DrillFailure('wrong_interruption_environment');
  const { runSharedJob } = await import('./dist/src/lib/jobs/queue.js');
  const { PrismaClient } = await import('@prisma/client');
  const { readFile } = await import('node:fs/promises');
  mark('credential');
  const password = (await readFile('/run/secrets/runtime_password', 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(password)) throw new DrillFailure('invalid_interruption_runtime');
  mark('client');
  const prisma = new PrismaClient({ datasources: { db: {
    url: 'postgresql://orchestra_runtime:' + password + '@postgres:5432/orchestra_shared?schema=public'
  } } });
  try {
    mark('owner');
    const [control] = await prisma.$queryRaw`SELECT current_user = 'orchestra_runtime'
      AND count(*) FILTER (WHERE id = ${actorId}::uuid AND normalized_email = 'owner@qualification.invalid'
        AND email = normalized_email AND is_active AND global_role = 'owner') = 1
      AND bool_and(email ~ '^[a-zA-Z0-9._+-]+@qualification[.]invalid$' AND normalized_email = lower(email)) AS safe
      FROM public.users`;
    mark('proposal');
    const trigger = await prisma.specChangeProposal.findFirst({
      where: { id: proposalId, projectId, status: 'accepted', acceptedBy: actorId, acceptedAt: { not: null },
        title: 'Synthetic interrupted approval', project: { status: 'active', name: 'Synthetic interrupted ' + nonce, createdBy: actorId } },
      select: { acceptedBrainVersionId: true }
    });
    mark('receipt');
    const row = await prisma.jobRun.findUnique({ where: { idempotencyKey: key } });
    if (!control?.safe || !trigger || Boolean(trigger.acceptedBrainVersionId) !== running ||
        !row || row.id !== receiptId || row.status !== 'pending' || row.attemptCount !== 0 ||
        row.jobType !== name || row.startedAt || row.finishedAt || row.lastError ||
        !isDeepStrictEqual(row.payloadJson, payload) || !await queue.isPaused()) throw new DrillFailure('unsafe_interruption_receipt');
    const failed = new Error('synthetic_interruption');
    const delivery = { name, id: job.id, data: job.data, attemptsMade: job.attemptsMade, opts: job.opts };
    return await new Promise((resolve, reject) => {
      mark('claim');
      runSharedJob({ prisma }, delivery, async (_data, _refresh, _tx, _document, decision) => {
        mark('claimed_receipt');
        const current = await prisma.jobRun.findUnique({ where: { id: receiptId } });
        mark('broker');
        const present = await queue.getJob(job.id);
        if (!decision || decision.claim.id !== receiptId || decision.claim.attemptCount !== 1 ||
            decision.idempotencyKey !== key || current?.status !== 'running' || current.attemptCount !== 1 ||
            !current.startedAt || current.finishedAt || current.lastError || !await queue.isPaused() ||
            await queue.getActiveCount() !== 0 || !present || present.timestamp !== data.timestamp ||
            present.name !== name || !isDeepStrictEqual(present.data, payload) || present.attemptsMade !== 0 ||
            present.attemptsStarted !== 0 || !['waiting', 'paused'].includes(await present.getState())) {
          throw new DrillFailure('interruption_claim_lost');
        }
        mark('removal');
        await present.remove();
        if (await queue.getJob(job.id)) throw new DrillFailure('interruption_removal_failed');
        mark('pending');
        if (!running) throw failed;
        resolve({ interrupted: 'running', removed: true });
        await new Promise(() => {});
      }).then(() => reject(new DrillFailure('unexpected_interruption_ack')), error => {
        if (error === failed) resolve({ interrupted: 'pending', removed: true });
        else reject(error);
      });
    });
  } finally {
    try { await prisma.$disconnect(); }
    catch (error) { mark('disconnect'); throw error; }
  }
}

export async function manufacture(data) {
  if (data.account?.email !== 'owner@qualification.invalid') throw new DrillFailure('synthetic_owner');
  if (['pause', 'pending', 'resume'].includes(data.operation) || data.operation.startsWith('projection-')) {
    const queue = new Queue('orchestra-shared-v1-jobs', { connection: {
      host: 'redis', port: 6379, maxRetriesPerRequest: 1, connectTimeout: 5000
    } });
    try {
      if (data.operation === 'projection-versions') {
        const info = await (await queue.client).info('server');
        return { bullmq: createRequire(import.meta.url)('bullmq/package.json').version,
          redis: /^redis_version:(\d+\.\d+\.\d+)/m.exec(info)?.[1] };
      }
      if (data.operation.startsWith('projection-')) return await inspectProjection(queue, data);
      if (data.operation === 'pause') {
        await queue.pause();
        for (let i = 0; i < 120 && await queue.getActiveCount(); i++) await new Promise(resolve => setTimeout(resolve, 500));
        if (!await queue.isPaused() || await queue.getActiveCount()) throw new DrillFailure('active_queue');
        return { paused: true };
      }
      const job = await queue.getJob('parse|' + data.documentVersionId + '|1');
      if (!await queue.isPaused() || !job || job.name !== 'parse_document' ||
          job.data?.documentVersionId !== data.documentVersionId || job.data?.parseRevision !== 1 ||
          job.attemptsMade || !['waiting', 'paused'].includes(await job.getState())) throw new DrillFailure('missing_pending_job');
      if (data.operation === 'resume') await queue.resume();
      return { pending: true, resumed: data.operation === 'resume' };
    } finally { await queue.close(); }
  }
  let access;
  const call = async (name, path, body, { raw = false, operationId } = {}) => {
    const response = await fetch('http://127.0.0.1:3000/v1/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', ...(access ? { authorization: 'Bearer ' + access } : {}),
        ...(operationId ? { 'x-idempotency-key': operationId } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) {
      const code = (await response.json().catch(() => null))?.error?.code;
      const mismatch = code === 'proposal_projection_mismatch' || code === 'source_access_changed' ? '_' + code : '';
      throw new DrillFailure(name + '_' + response.status + mismatch);
    }
    if (raw) return response.text();
    return (await response.json()).data;
  };
  const session = await call('login', 'auth/login', { ...data.account, sessionMode: 'bearer' });
  if (session.user.email !== data.account.email || !session.accessToken || !session.refreshToken) throw new DrillFailure('login_identity');
  access = session.accessToken;
  const uploadSource = async projectId => {
    // Reusing a completed operation would only read its receipt. Issue a new
    // operation each time so the second upload must recover the same bytes.
    const operationId = randomUUID();
    const file = await call('upload', 'projects/' + projectId + '/documents/upload', {
      kind: 'prd', title: 'Synthetic projection retry', visibility: 'internal',
      pastedText: '# Release review\n\nA release requires approval from three reviewers. Approvals must be retained for ninety days.'
    }, { operationId });
    if (file.operationId !== operationId || file.status !== 'pending' || file.parseRevision !== 1 ||
        (data.operation === 'retry-upload' ? file.deduplicated !== true || file.documentVersionId === operationId
          : file.documentVersionId !== operationId)) throw new DrillFailure('unexpected_retry_upload');
    return { projectId, userId: session.user.id, documentId: file.documentId, documentVersionId: file.documentVersionId };
  };
  try {
    if (data.operation === 'retry-upload') return await uploadSource(data.projectId);
    if (data.operation === 'create' || data.operation === 'retry-source') {
      const retry = data.operation === 'retry-source';
      const prefix = retry && data.interrupted ? 'Synthetic interrupted ' : retry ? 'Synthetic retry ' : 'Synthetic renamed ';
      const project = await call('project', 'projects', { name: prefix + data.nonce });
      await call('switch', 'me/workspaces/switch', { projectId: project.id });
      if (retry) return await uploadSource(project.id);
      return { projectId: project.id, userId: session.user.id };
    }
    if (data.operation === 'retry-propose') {
      const proposal = await call('proposal', 'projects/' + data.projectId + '/change-proposals', {
        proposalType: 'decision_change', title: data.interrupted ? 'Synthetic interrupted approval' : 'Synthetic retained approval',
        summary: 'Always require three reviewers.',
        newUnderstanding: { text: 'A release requires approval from three reviewers.' },
        affectedDocumentSectionIds: [data.sectionId], affectedBrainNodeIds: [data.nodeId],
        communicationMessageIds: [], externalEvidenceRefs: ['synthetic-source:' + data.documentVersionId]
      });
      return { proposalId: proposal.id };
    }
    if (data.operation === 'retry-approve') {
      const route = 'projects/' + data.projectId + '/change-proposals/' + data.proposalId;
      const snapshot = await call('review', route);
      if (!/^[a-f0-9]{64}$/.test(snapshot.reviewDigest)) throw new DrillFailure('review_digest_missing');
      try {
        const row = await call('approve', route + '/accept', { reviewedDigest: snapshot.reviewDigest });
        return { approved: row.status === 'accepted' && row.id === data.proposalId };
      } catch (error) {
        if (data.expectMismatch && error instanceof DrillFailure && error.message === 'approve_409_proposal_projection_mismatch') return { rejected: true };
        throw error;
      }
    }
    const route = 'projects/' + data.projectId + '/documents/';
    if (data.operation === 'upload') {
      const file = await call('upload', route + 'upload', {
        kind: 'reference', title: data.title, pastedText: data.text, visibility: 'internal'
      });
      return { documentId: file.documentId, documentVersionId: file.documentVersionId };
    }
    if (data.operation === 'download') {
      const body = await call('download', route + data.documentId + '/file', undefined, { raw: true });
      if (body !== data.text) throw new DrillFailure('incorrect_download');
      return { exact: true };
    }
    throw new DrillFailure('unknown_operation');
  } finally {
    await call('logout', 'auth/logout', { refreshToken: session.refreshToken });
  }
}
