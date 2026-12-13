// Run only after the pending-queue restore in the operator's disposable target.
// No credentials, remote endpoints or production queue names are accepted.
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const guid = s => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const check = (value, code) => { if (!value) throw Error(code); };

export function expectedProjection({ projectId, userId, proposalId }, versionId) {
  check([projectId, userId, proposalId].every(guid), 'invalid_projection_identity');
  if (versionId === undefined) return {
    name: 'apply_accepted_change', key: 'apply-change:' + proposalId, payload: { projectId, proposalId }
  };
  check(guid(versionId), 'invalid_projection_version');
  return {
    name: 'generate_live_doc', key: `live-doc:${projectId}:${versionId}:${proposalId}:accepted_change_applied`,
    payload: { projectId, actorUserId: userId, proposalId, reason: 'accepted_change_applied' }
  };
}

function assertRedisState(redis, status) {
  const waiting = status === 'pending';
  const round = status === 'failed' ? redis.maxAttempts : waiting ? 0 : 1;
  check(redis.retained && redis.maxAttempts === 3 && redis.attemptsMade === round &&
    redis.attemptsStarted === round && Number.isSafeInteger(redis.timestamp) &&
    (waiting ? redis.paused && ['waiting', 'paused'].includes(redis.state) : redis.state === status),
  'projection_redis_status');
}

export function assertProjectionState(projection, sql, redis, status, attempts, previous) {
  const waiting = status === 'pending';
  check(guid(sql?.id) && sql.key === projection.key && sql.name === projection.name &&
    isDeepStrictEqual(sql.payload, projection.payload), 'projection_ledger_identity');
  check(sql.status === status && sql.attempts === attempts && sql.started === !waiting && sql.finished === !waiting &&
    sql.error === (status === 'failed' ? 'source_access_changed' : null), 'projection_ledger_status');
  assertRedisState(redis, status);
  if (previous) check(previous.id === sql.id && previous.timestamp === redis.timestamp, 'replaced_projection');
  return { id: sql.id, timestamp: redis.timestamp };
}

async function until(read, code) {
  const end = Date.now() + 60_000;
  do {
    const value = await read();
    if (value) return value;
    await wait(350);
  } while (Date.now() < end);
  throw Error(code);
}

export async function exerciseProjectionRetry({ target, nonce, sql, api, guard, lockPending, note, bullmq }) {
  check(/^[a-f0-9]{20}$/.test(nonce) && target === 'orchestra-operator-queue-' + nonce, 'wrong_retry_target');
  check(await guard(), 'retry_fixture_identity');
  const versions = await api('projection-versions');
  check(versions.bullmq === bullmq && versions.redis === '7.4.12', 'retry_version_drift');
  const pause = async () => check((await api('pause')).paused, 'retry_not_paused');
  const resume = async p => check((await api('projection-resume', { projection: p })).resumed, 'resume_failed');
  await pause();
  const source = await api('retry-source');
  const { projectId, userId, documentId, documentVersionId } = source;
  check([projectId, userId, documentId, documentVersionId].every(guid), 'invalid_retry_source');
  const document = `d.id='${documentId}' AND d.project_id='${projectId}' AND d.uploaded_by='${userId}'
    AND d.title='Synthetic projection retry' AND d.current_version_id='${documentVersionId}'
    AND EXISTS (SELECT 1 FROM projects p JOIN users u ON p.created_by=u.id
      WHERE p.id=d.project_id AND p.created_by=d.uploaded_by AND p.name='Synthetic retry ${nonce}'
        AND u.email='owner@qualification.invalid' AND u.is_active AND u.global_role='owner')`;
  const visibility = async hidden => {
    // Preserve the original revision. Only this synthetic source can change,
    // and only the exact archive marker we wrote may be cleared.
    const marker = "'2026-01-01T00:00:00Z'::timestamptz";
    const updated = await sql(`UPDATE documents d SET archived_at=${hidden ? marker : 'NULL'}
      WHERE ${document} AND d.archived_at ${hidden ? 'IS NULL' : '= ' + marker} RETURNING d.id`);
    check(updated === documentId, 'retry_visibility_failed');
  };
  const ledger = async p => JSON.parse(await sql(`SELECT json_build_object(
    'id',id, 'key',idempotency_key, 'name',job_type, 'status',status, 'attempts',attempt_count,
    'createdAt',created_at, 'startedAt',started_at, 'finishedAt',finished_at,
    'started',started_at IS NOT NULL, 'finished',finished_at IS NOT NULL, 'error',last_error, 'payload',payload_json)
    FROM job_runs WHERE idempotency_key='${p.key}'`) || 'null');
  const redis = p => api('projection-state', { projection: p });
  const status = async (p, state, attempts, previous) => {
    const q = await until(async () => {
      const result = await redis(p);
      return (state === 'pending' || result.state === state) ? result : null;
    }, 'projection_' + state + '_timeout');
    return assertProjectionState(p, await ledger(p), q, state, attempts, previous);
  };

  // The parse handler checks access before taking a SQL attempt. Exhaust
  // delivery with only this PRD withdrawn, then retry through the upload API.
  const payload = { documentVersionId, parseRevision: 1 };
  const parse = { name: 'parse_document', key: `parse:${documentVersionId}:1`, payload };
  const unclaimed = await ledger(parse);
  const original = assertProjectionState(parse, unclaimed, await redis(parse), 'pending', 0);
  await visibility(true);
  await resume(parse);
  await until(async () => (await redis(parse)).state === 'failed', 'parse_failure_timeout');
  await pause();
  const refused = await redis(parse);
  assertRedisState(refused, 'failed');
  check(refused.paused && refused.sourceAccessChanged && refused.timestamp === original.timestamp &&
    isDeepStrictEqual(await ledger(parse), unclaimed), 'unexpected_preclaim_failure');
  await visibility(false);
  check(isDeepStrictEqual(await api('retry-upload', { projectId }), source), 'retry_upload_replaced_source');
  const reset = await redis(parse);
  assertProjectionState(parse, await ledger(parse), reset, 'pending', 0, original);
  await resume(parse);

  const evidence = await until(async () => {
    const ids = await sql(`SELECT s.id||'|'||b.id FROM documents d
      JOIN document_versions v ON v.document_id=d.id AND v.id=d.current_version_id AND v.status='partial'
        AND v.project_id=d.project_id AND v.uploaded_by=d.uploaded_by AND v.parse_revision=1
      JOIN document_sections s ON s.document_version_id=v.id AND s.parse_revision=v.parse_revision
      JOIN artifact_versions a ON a.project_id=d.project_id AND a.artifact_type='brain_graph' AND a.status='accepted'
      JOIN brain_nodes b ON b.artifact_version_id=a.id AND b.project_id=d.project_id
      WHERE ${document} AND d.archived_at IS NULL
        AND EXISTS(SELECT 1 FROM artifact_versions l WHERE l.project_id=d.project_id
          AND l.artifact_type='live_doc' AND l.status='accepted')
      ORDER BY a.version_number DESC,s.id,b.id LIMIT 1`);
    if (!ids) return;
    const [sectionId, nodeId] = ids.split('|');
    check(guid(sectionId) && guid(nodeId), 'invalid_projection_evidence');
    return { sectionId, nodeId };
  }, 'retry_evidence_timeout');
  await status(parse, 'completed', 1, original);
  await status({ name: 'chunk_document', key: `chunk:${documentVersionId}:1`, payload }, 'completed', 1);
  await status({ name: 'embed_document_chunks', key: `embed:${documentVersionId}:1`, payload }, 'completed', 1);
  const documentRetry = { failedDeliveries: refused.attemptsMade, sqlAttemptsBeforeRetry: unclaimed.attempts,
    resetAttemptsMade: reset.attemptsMade, resetAttemptsStarted: reset.attemptsStarted,
    completedStages: 3, sqlAttemptsPerStage: 1 };
  note('PASS retained parse failed before SQL claim, three denied deliveries, fresh upload reset both Redis counters ' +
    'on the same job and parse, chunk and embed each completed once');
  const { proposalId } = await api('retry-propose', { ...source, ...evidence });
  const identity = { projectId, proposalId, userId };
  const apply = expectedProjection(identity);
  const approve = async (expectMismatch = false) => {
    const result = await api('retry-approve', { ...identity, expectMismatch });
    check(expectMismatch ? result.rejected : result.approved, expectMismatch ? 'mismatch_accepted' : 'approval_failed');
  };
  const claim = async (p, drain) => lockPending(p.key, async () => {
    check((await api('projection-claim', { projection: p, drain })).claimed, 'claim_missing');
    if (drain) await visibility(true);
  });
  const approval = async () => JSON.parse(await sql(`SELECT json_build_object(
    'decision',p.decision_record_id,'accepted',p.accepted_at,'actor',p.accepted_by,
    'matching',d.status='accepted' AND d.accepted_at=p.accepted_at AND d.accepted_by=p.accepted_by,
    'decisions',(SELECT count(*) FROM decision_records WHERE project_id=p.project_id),
    'auditId',(SELECT id FROM audit_events WHERE project_id=p.project_id AND entity_id=p.id::text
      AND actor_user_id=p.accepted_by AND event_type='change_proposal_accepted' LIMIT 1),
    'revisionId',(SELECT id FROM live_doc_section_revisions WHERE project_id=p.project_id
      AND proposal_id=p.id AND event_type='proposal_accepted' LIMIT 1),
    'audits',(SELECT count(*) FROM audit_events WHERE project_id=p.project_id AND entity_id=p.id::text
      AND actor_user_id=p.accepted_by AND event_type='change_proposal_accepted'),
    'revisions',(SELECT count(*) FROM live_doc_section_revisions WHERE project_id=p.project_id
      AND proposal_id=p.id AND event_type='proposal_accepted'))
    FROM spec_change_proposals p JOIN decision_records d ON d.id=p.decision_record_id AND d.project_id=p.project_id
    WHERE p.id='${proposalId}' AND p.project_id='${projectId}' AND p.status='accepted'`) || 'null');
  const version = () => sql(`SELECT accepted_brain_version_id FROM spec_change_proposals
    WHERE id='${proposalId}' AND project_id='${projectId}' AND status='accepted'`);
  const retry = async (p, first) => {
    await status(p, 'failed', 3, first);
    await pause();
    await visibility(false);
    const before = await ledger(p);
    check((await api('projection-mismatch', { projection: p })).changed, 'retry_mismatch_setup');
    const changed = { ...p, payload: { ...p.payload, syntheticMismatch: true } };
    try {
      await approve(true);
      const retained = await redis(changed);
      check(retained.state === 'failed' && retained.attemptsMade === 3 &&
        retained.timestamp === first.timestamp && isDeepStrictEqual(await ledger(p), before), 'mutated_failed_projection');
    } finally {
      check((await api('projection-repair', { projection: changed })).fixed, 'retry_mismatch_cleanup');
    }
    await approve();
    await status(p, 'pending', 3, first);
  };
  await pause();
  await approve();
  const stamp = await approval();
  check(guid(stamp?.decision) && guid(stamp.auditId) && guid(stamp.revisionId) &&
    stamp.actor === userId && stamp.accepted && stamp.matching && stamp.decisions === 1 &&
    stamp.audits === 1 && stamp.revisions === 1, 'invalid_initial_approval');
  const first = await status(apply, 'pending', 0);
  await visibility(true);
  await resume(apply);
  await retry(apply, first);
  check(!await version(), 'failed_application_published');
  await claim(apply, false);
  await status(apply, 'completed', 4, first);
  const pinned = await version();
  const live = expectedProjection(identity, pinned);
  note('PASS retained apply retry with real BullMQ ' + versions.bullmq + ' and Redis ' + versions.redis +
    ', mismatch denied, three failed attempts and one completed retry');

  // Other queued work drains while the real Live Doc job waits on its own
  // ledger row. Only then withdraw the test PRD and let its handler run.
  const follow = await status(live, 'pending', 0);
  await claim(live, true);
  await resume(live);
  await retry(live, follow);
  await resume(live);
  await status(live, 'completed', 4, follow);
  await pause();
  const snapshot = async () => {
    const effects = await sql(`SELECT json_build_object(
      'versions',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}'),
      'brain',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}'
        AND id='${pinned}' AND artifact_type='product_brain' AND status='accepted'),
      'live',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}' AND artifact_type='live_doc'
        AND status='accepted' AND payload_json->>'generatedFromProductBrainId'='${pinned}'
        AND payload_json->'__lineage'->'refs' @> '[{"kind":"artifact","id":"${pinned}"}]'::jsonb),
      'projections',(SELECT count(*) FROM job_runs WHERE payload_json->>'proposalId'='${proposalId}'
        AND job_type IN ('apply_accepted_change','generate_live_doc')))`);
    const counts = JSON.parse(effects);
    check(counts.brain === 1 && counts.live === 1 && counts.projections === 2 &&
      (await version()) === pinned && isDeepStrictEqual(await approval(), stamp), 'duplicate_or_wrong_projection');
    await status(apply, 'completed', 4, first);
    await status(live, 'completed', 4, follow);
    return { counts, apply: await ledger(apply), live: await ledger(live) };
  };
  const beforeReplay = await snapshot();
  await approve();
  check(isDeepStrictEqual(beforeReplay, await snapshot()), 'completed_projection_replayed');
  note('PASS retained Live Doc retry, mismatch denied, three failed attempts and one completed retry');
  note('PASS replay preserved the original approval, audit, revision and pinned Brain and Live Doc');
  return { ...versions, documentRetry, failedAttemptsPerJob: 3, successfulRetries: 2, mismatchesDenied: 2, approvalCount: 1 };
}

// A replacement uses a new Redis timestamp but the same SQL receipt. One
// original claim leaves exactly two attempts in the configured budget.
export function assertInterruptedState(projection, before, row, broker, phase, timestamp) {
  const done = phase === 'completed';
  check(['pending', 'running', 'completed'].includes(phase) && guid(before.id) && row.id === before.id &&
    row.name === projection.name && row.key === projection.key && row.status === phase &&
    isDeepStrictEqual(row.payload, projection.payload) && row.createdAt === before.createdAt &&
    row.attempts === (done ? 2 : 1) && row.started && row.finished === done &&
    row.error === (done ? null : 'decision_redelivered'), 'interrupted_ledger_mismatch');
  check(broker.retained && Number.isSafeInteger(broker.timestamp) && broker.maxAttempts === 2 &&
    broker.attemptsMade === (done ? 1 : 0) && broker.attemptsStarted === (done ? 1 : 0) &&
    (done ? broker.state === 'completed' && broker.timestamp === timestamp :
      ['waiting', 'paused'].includes(broker.state) && broker.paused && broker.timestamp > timestamp),
  'interrupted_broker_mismatch');
}

// Isolate these interruptions in a separate project, after both archives,
// the original readback, all retained retry checks and the completed replay.
export async function exerciseInterruptedProjection({ target, nonce, sql, api, guard, lockPending, note, bullmq }) {
  check(/^[a-f0-9]{20}$/.test(nonce) && target === 'orchestra-operator-queue-' + nonce, 'wrong_interruption_target');
  check(await guard(), 'interruption_fixture_identity');
  const versions = await api('projection-versions');
  check(versions.bullmq === bullmq && versions.redis === '7.4.12', 'interruption_version_drift');
  const pause = async () => check((await api('pause')).paused, 'interruption_not_paused');
  const state = projection => api('projection-state', { projection });
  const resume = async projection => check((await api('projection-resume', { projection })).resumed, 'resume_failed');
  await pause();
  const source = await api('retry-source', { interrupted: true });
  const { projectId, userId, documentId, documentVersionId } = source;
  check([projectId, userId, documentId, documentVersionId].every(guid), 'invalid_interruption_source');
  await resume({ name: 'parse_document', key: `parse:${documentVersionId}:1`, payload: { documentVersionId, parseRevision: 1 } });
  const project = `p.id='${projectId}' AND p.name='Synthetic interrupted ${nonce}' AND p.created_by='${userId}'
    AND p.status='active' AND EXISTS(SELECT 1 FROM users u WHERE u.id=p.created_by
      AND u.email='owner@qualification.invalid' AND u.normalized_email=u.email AND u.is_active AND u.global_role='owner')`;
  const evidence = await until(async () => {
    const ids = await sql(`SELECT s.id||'|'||b.id FROM projects p JOIN documents d ON d.project_id=p.id
      JOIN document_versions v ON v.id=d.current_version_id AND v.document_id=d.id AND v.project_id=p.id
      JOIN document_sections s ON s.document_version_id=v.id AND s.parse_revision=v.parse_revision
      JOIN artifact_versions a ON a.project_id=p.id AND a.artifact_type='brain_graph' AND a.status='accepted'
      JOIN brain_nodes b ON b.artifact_version_id=a.id AND b.project_id=p.id
      WHERE ${project} AND d.id='${documentId}' AND d.uploaded_by=p.created_by AND d.archived_at IS NULL
        AND v.id='${documentVersionId}' AND v.status='partial' AND v.parse_revision=1
        AND EXISTS(SELECT 1 FROM artifact_versions l WHERE l.project_id=p.id
          AND l.artifact_type='live_doc' AND l.status='accepted')
      ORDER BY s.id,b.id LIMIT 1`);
    if (!ids) return;
    const [sectionId, nodeId] = ids.split('|');
    check(guid(sectionId) && guid(nodeId), 'invalid_interruption_evidence');
    return { sectionId, nodeId };
  }, 'interruption_evidence_timeout');
  await pause();
  const { proposalId } = await api('retry-propose', { ...source, ...evidence, interrupted: true });
  const identity = { projectId, proposalId, userId };
  const apply = expectedProjection(identity);
  const approve = async () => check((await api('retry-approve', identity)).approved, 'interruption_approval_failed');
  const ledger = async projection => JSON.parse(await sql(`SELECT json_build_object(
    'id',id, 'key',idempotency_key, 'name',job_type, 'status',status, 'attempts',attempt_count, 'createdAt',created_at,
    'started',started_at IS NOT NULL, 'finished',finished_at IS NOT NULL, 'error',last_error, 'payload',payload_json)
    FROM job_runs WHERE idempotency_key='${projection.key}'`) || 'null');
  const history = async () => JSON.parse(await sql(`SELECT json_build_object(
    'decision',d.id,'at',d.accepted_at,'audit',a.id,'revision',r.id,
    'decisionCount',(SELECT count(*) FROM decision_records WHERE project_id=p.id),
    'auditCount',(SELECT count(*) FROM audit_events WHERE project_id=p.id
      AND entity_id=s.id::text AND event_type='change_proposal_accepted'),
    'revisionCount',(SELECT count(*) FROM live_doc_section_revisions WHERE project_id=p.id
      AND proposal_id=s.id AND event_type='proposal_accepted'))
    FROM projects p JOIN spec_change_proposals s ON s.project_id=p.id AND s.id='${proposalId}'
    JOIN decision_records d ON d.id=s.decision_record_id AND d.project_id=p.id AND d.status='accepted'
      AND d.accepted_at=s.accepted_at AND d.accepted_by=p.created_by
    JOIN audit_events a ON a.project_id=p.id AND a.entity_id=s.id::text AND a.actor_user_id=p.created_by
      AND a.event_type='change_proposal_accepted'
    JOIN live_doc_section_revisions r ON r.project_id=p.id AND r.proposal_id=s.id AND r.event_type='proposal_accepted'
    WHERE ${project} AND s.accepted_by=p.created_by AND s.status='accepted' AND s.title='Synthetic interrupted approval'`)
    || 'null');
  await approve();
  const stamp = await history();
  check(stamp && [stamp.decision, stamp.audit, stamp.revision].every(guid) && stamp.at &&
    stamp.decisionCount === 1 && stamp.auditCount === 1 && stamp.revisionCount === 1, 'invalid_interruption_approval');

  const lose = async (projection, phase) => {
    await pause();
    const original = await ledger(projection);
    const first = assertProjectionState(projection, original, await state(projection), 'pending', 0);
    check(await guard(), 'interruption_fixture_identity');
    const loss = await api('projection-interrupt', {
      projection, target, actorId: userId, receiptId: first.id, timestamp: first.timestamp
    });
    check(loss.interrupted === phase && loss.removed === true, 'interruption_missing');
    const interrupted = await ledger(projection);
    check(interrupted?.id === first.id && interrupted.started && !interrupted.finished &&
      interrupted.status === phase && interrupted.attempts === 1 && interrupted.error === (phase === 'pending' ? 'handler_failed' : null) &&
      isDeepStrictEqual(interrupted.payload, projection.payload), 'interruption_status_missing');
    // Accelerate only the age of the exact claimed fixture. The production
    // poll interval, status, error, attempt count and retry limits stay intact.
    const aged = await sql(`UPDATE job_runs j SET started_at=j.started_at - interval '10 minutes'
      FROM projects p, spec_change_proposals s WHERE ${project} AND s.project_id=p.id AND s.id='${proposalId}'
        AND s.title='Synthetic interrupted approval' AND s.accepted_by=p.created_by AND s.status='accepted'
        AND j.id='${first.id}' AND j.job_type='${projection.name}' AND j.idempotency_key='${projection.key}'
        AND j.payload_json='${JSON.stringify(projection.payload)}'::jsonb AND j.attempt_count=1
        AND j.status='${phase}' AND j.started_at IS NOT NULL AND j.finished_at IS NULL
        AND j.last_error ${phase === 'pending' ? "= 'handler_failed'" : 'IS NULL'} RETURNING j.id`);
    check(aged === first.id, 'interruption_age_failed');
    const start = Date.now();
    const replacement = await until(async () => {
      const row = await ledger(projection);
      return row?.error === 'decision_redelivered' ? row : null;
    }, 'interruption_recovery_timeout');
    const elapsedMs = Date.now() - start;
    const reissued = await state(projection);
    assertInterruptedState(projection, original, replacement, reissued, phase, first.timestamp);
    if (phase === 'pending') {
      // Hold the replacement's SQL claim until BullMQ has started it and
      // paused again. Its new child must remain waiting for the next case.
      await lockPending(projection.key, async () => {
        check((await api('projection-claim', { projection, drain: false })).claimed, 'interruption_claim_missing');
      });
    } else await resume(projection);
    const completed = await until(async () => {
      const result = await state(projection);
      return result.state === 'completed' ? result : null;
    }, 'interruption_completion_timeout');
    assertInterruptedState(projection, original, await ledger(projection), completed, 'completed', reissued.timestamp);
    check(isDeepStrictEqual(await history(), stamp), 'interruption_changed_history');
    note('PASS real ' + projection.name + ' SQL claim left ' + phase + ', paused broker entry removed, one reissue in ' +
      elapsedMs + ' ms with two remaining deliveries, second SQL attempt completed');
    return { statusAfterLoss: phase, modeledAgeSeconds: 600, elapsedMs, sqlAttempts: 2, brokerAttemptsAvailable: 2,
      brokerAttemptsUsed: 1, sameSqlReceipt: true, replacedBrokerEntry: true };
  };
  const parent = await lose(apply, 'pending');
  const pinned = await sql(`SELECT accepted_brain_version_id FROM spec_change_proposals
    WHERE id='${proposalId}' AND project_id='${projectId}' AND status='accepted'`);
  const live = expectedProjection(identity, pinned);
  const child = await lose(live, 'running');
  const drained = async () => (await api('projection-drained', { projection: live })).drained;
  await until(drained, 'interruption_queue_not_drained');
  await pause();
  const snapshot = async () => {
    const effects = await sql(`SELECT json_build_object(
      'brain',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}' AND artifact_type='product_brain'),
      'live',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}' AND artifact_type='live_doc'),
      'linked',(SELECT count(*) FROM artifact_versions WHERE project_id='${projectId}' AND artifact_type='live_doc'
        AND status='accepted' AND payload_json->>'generatedFromProductBrainId'='${pinned}'
        AND payload_json->'__lineage'->'refs' @> '[{"kind":"artifact","id":"${pinned}"}]'::jsonb),
      'jobs',(SELECT count(*) FROM job_runs WHERE payload_json->>'proposalId'='${proposalId}'
        AND job_type IN ('apply_accepted_change','generate_live_doc') AND status='completed' AND attempt_count=2),
      'unsettled',(SELECT count(*) FROM job_runs WHERE payload_json->>'projectId'='${projectId}' AND status<>'completed'))`);
    const counts = JSON.parse(effects);
    check(counts.brain === 2 && counts.live === 2 && counts.linked === 1 && counts.jobs === 2 && !counts.unsettled &&
      isDeepStrictEqual(await history(), stamp), 'interruption_wrong_effects');
    return { counts, apply: await ledger(apply), live: await ledger(live) };
  };
  const before = await snapshot();
  await approve();
  check(isDeepStrictEqual(await snapshot(), before) && await drained(), 'interruption_replayed');
  note('PASS separate interrupted project preserved its decision, acceptance audit, approval revision and linked publications through replay, no queued work');
  return { ...versions, parent, child, ...before.counts, decisionCount: 1, drained: true };
}
