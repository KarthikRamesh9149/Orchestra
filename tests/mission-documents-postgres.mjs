// Called by mission-restore-postgres.mjs against its fresh, disposable clone.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ProjectDocumentGenerationService } from '../src/modules/documents/document-generation.service.js';
import { LiveDocService } from '../src/modules/live-doc/service.js';
import { sealLineage, readLineage, authorizeLineage } from '../src/lib/retrieval/lineage.js';

// Pause only after the underlying operation has succeeded. The read has
// materialized its result, but control has not returned to the service yet.
async function duringDelivery(target, method, read, change) {
  const original = target[method];
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  target[method] = async function (...args) {
    const result = await original.apply(this, args);
    waiting.resolve(result);
    await release.promise;
    return result;
  };
  const pending = Promise.resolve().then(read);
  try {
    const early = () => assert.fail('request settled before reaching its delivery barrier');
    const result = await Promise.race([waiting.promise, pending.then(early, early)]);
    await change(result);
  } finally {
    target[method] = original;
    release.resolve();
  }
  return pending;
}

export async function checkDocuments({ client, services, project, owner, revoked }) {
  const { docs, projects, jobs, audit, run } = services;
  const input = await client.document.findFirstOrThrow({ where: { projectId: project } });
  const version = await client.documentVersion.findUniqueOrThrow({ where: { id: input.currentVersionId } });
  const sourceRef = { kind: 'document_version', id: version.id };
  const accepted = await client.decisionRecord.findFirstOrThrow({ where: { projectId: project, status: 'accepted' } });
  const pins = await sealLineage(client, project, owner, [sourceRef]);
  const brain = await client.artifactVersion.create({ data: {
    id: randomUUID(), projectId: project, artifactType: 'product_brain', versionNumber: 1, status: 'accepted',
    createdBy: owner, acceptedAt: new Date(), payloadJson: {
      whatTheProductIs: 'Synthetic export', whoItIsFor: ['Operators'], mainFlows: ['Export'],
      modules: ['Reports'], constraints: ['Retain the owner'], integrations: [], unresolvedAreas: [],
      acceptedDecisions: [], recentAcceptedChanges: [], evidenceRefs: [], __lineage: pins
    }
  } });
  const fallback = { async generateObject(request) { return request.fallback(); } };
  const live = new LiveDocService(client, fallback, projects, audit, undefined);
  const artifact = await live.refreshCurrentArtifact(project, owner);
  assert.ok(readLineage(artifact.payloadJson).some(ref => ref.kind === 'artifact' && ref.id === brain.id && ref.hash));
  assert.ok((await live.getCurrent(project, owner)).sections.some(row => row.id === 'overview'));
  await live.createComment(project, owner, { sectionKey: 'overview', bodyText: 'Synthetic internal note' });
  assert.equal((await live.listComments(project, owner)).length, 1);
  await assert.rejects(live.createComment(project, owner, { sectionKey: 'overview', draftId: randomUUID(), bodyText: 'No draft' }),
    { code: 'source_access_changed' });

  const config = { SOCRATES_GENERATION_TIMEOUT_MS: 1000 };
  const generate = provider => new ProjectDocumentGenerationService(client, config, provider, projects, docs, audit, jobs);
  const request = { kind: 'prd', template: 'basic_mvp', title: 'Synthetic generated requirements',
    contextIds: ['document:' + input.id], prompt: 'Write a specification for synthetic export.',
    tone: 'plain', includeCodingHints: true, rebuildBrain: false };
  const generated = await generate(fallback).generateDocument(project, owner, request);
  await run();
  const derived = await client.documentVersion.findUniqueOrThrow({ where: { id: generated.documentVersionId } });
  const refs = readLineage(derived.lineageJson);
  assert.ok(refs.some(r => r.id === version.id && r.hash === version.checksumSha256 && r.revision === version.parseRevision));
  assert.ok(refs.some(r => r.kind === 'project' && r.hash));
  assert.equal((await docs.listDocuments(project, owner)).meta.totalCount, 2);
  assert.equal((await docs.getDocument(project, generated.documentId, owner)).currentVersion.id, derived.id);
  assert.equal((await live.getCurrent(project, owner)).source.documentId, generated.documentId);
  const section = await client.documentSection.findFirstOrThrow({ where: { documentVersionId: derived.id } });
  await live.createComment(project, owner, { sectionKey: 'doc:' + section.id, bodyText: 'Synthetic draft comment' });
  assert.equal((await live.listComments(project, owner)).length, 2);
  await assert.rejects(docs.getOriginalFile(project, generated.documentId, revoked), e => [403, 404].includes(e.statusCode));

  // Losing an input to the generated version during a successful audit
  // invalidates the already-built projection, even when its own row is intact.
  await assert.rejects(duringDelivery(audit, 'record', () => docs.getViewerPayload(project, generated.documentId, owner),
    () => client.documentVersion.update({ where: { id: version.id }, data: { parseRevision: { increment: 1 } } })),
    { code: 'source_access_changed' });
  await client.documentVersion.update({ where: { id: version.id }, data: { parseRevision: version.parseRevision } });

  // Model response arrives after the source has changed. It must never reach
  // storage, even when the original member can still upload other documents.
  const changing = { async generateObject(req) {
    await client.documentVersion.update({ where: { id: version.id }, data: { parseRevision: { increment: 1 } } });
    return req.fallback();
  } };
  await assert.rejects(generate(changing).generateDocument(project, owner, { ...request, title: 'Changed mid-flight' }),
    { code: 'source_access_changed' });
  assert.equal(await client.document.count({ where: { projectId: project } }), 2);
  const stale = { code: 'source_access_changed' };
  for (const read of [
    () => docs.getDocument(project, generated.documentId, owner),
    () => docs.getOriginalFile(project, generated.documentId, owner),
    () => docs.getViewerPayload(project, generated.documentId, owner),
    () => docs.searchDocument(project, generated.documentId, owner, { q: 'export' }),
    () => docs.getAnchor(project, generated.documentId, section.anchorId, owner),
    () => docs.getAnchorProvenance(project, generated.documentId, section.anchorId, owner),
    () => docs.reprocess(project, generated.documentId, owner),
    () => docs.processDocumentVersion(derived.id, derived.parseRevision),
    () => docs.chunkDocumentVersion(derived.id, derived.parseRevision),
    () => docs.embedDocumentChunks(derived.id, derived.parseRevision),
    () => live.generateDiagram(project, owner, { kind: 'system' }),
    () => live.getSectionHistory(project, 'overview', owner),
    () => live.getSectionProvenance(project, 'overview', owner),
    () => live.createComment(project, owner, { sectionKey: 'doc:' + section.id, bodyText: 'Stale' })
  ]) await assert.rejects(read(), stale);
  assert.equal((await docs.listDocuments(project, owner)).meta.totalCount, 1);
  assert.equal((await live.listComments(project, owner)).length, 0);
  await assert.rejects(live.getCurrent(project, owner), { code: 'live_doc_source_refresh_required' });
  assert.deepEqual(await authorizeLineage(client, project, owner, [[{ kind: 'decision_record', id: accepted.id }]]), [true]);
  assert.equal((await docs.getDocument(project, input.id, owner)).versions.length, 3);

  // Restore the input and isolate missing generated lineage from stale revisions.
  await client.documentVersion.update({ where: { id: version.id }, data: { parseRevision: version.parseRevision } });
  await client.$executeRaw`UPDATE document_versions SET lineage_json=NULL WHERE id=${derived.id}::uuid`;
  await assert.rejects(docs.getOriginalFile(project, generated.documentId, owner), stale);
  assert.equal((await docs.listDocuments(project, owner)).meta.totalCount, 1);
  assert.equal((await live.listComments(project, owner)).length, 1);
}

export async function checkDriveRoutes({ client, worker, app, org, project, owner, account }) {
  const other = await client.document.findFirstOrThrow({ where: { projectId: project } });
  const retained = { desktop: true, desktopRetained: true };
  const connection = await client.projectDriveConnection.create({ data: {
    orgId: org, projectId: project, connectedByUserId: owner, provider: 'google_drive',
    accessMode: 'selected_files', status: 'disconnected', metadataJson: retained
  } });
  const driveFileId = 'selected-drive-source';
  const root = await client.projectDriveSyncRoot.create({ data: {
    orgId: org, projectId: project, connectionId: connection.id, rootType: 'selected_file',
    googleFileId: driveFileId, name: 'Synthetic selection', selected: true, mimeTypeAllowlist: ['text/plain']
  } });
  const buffer = Buffer.from('Retained test source. The only review interval is 717 days.');
  const data = {
    orgId: org, projectId: project, connectionId: connection.id, driveFileId, metadataJson: { desktop: true },
    name: 'retained-source-name', mimeType: 'text/plain', indexStatus: 'indexed'
  };
  const row = await worker.docs.uploadFile({
    projectId: project, actorUserId: owner, sourceDocumentId: randomUUID(), operationId: randomUUID(),
    sourceLabel: 'google_drive', title: 'Retained test source', kind: 'reference', visibility: 'internal',
    fileName: 'import.txt', contentType: 'text/plain', buffer,
    bindSource: async (tx, revision) => {
      await tx.projectDriveFile.create({ data: { ...data, documentId: revision.documentId, documentVersionId: revision.documentVersionId } });
    }
  });
  data.documentId = row.documentId;
  data.documentVersionId = row.documentVersionId;
  const file = await client.projectDriveFile.findUniqueOrThrow({ where: { projectId_driveFileId: { projectId: project, driveFileId } } });
  await worker.run();
  const section = await client.documentSection.findFirstOrThrow({ where: { documentVersionId: row.documentVersionId } });
  const session = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { ...account, sessionMode: 'bearer' } });
  assert.equal(session.statusCode, 200);
  const { accessToken, refreshToken } = session.json().data;
  const headers = { authorization: 'Bearer ' + accessToken };
  const base = '/v1/projects/' + project + '/documents';
  const doc = base + '/' + row.documentId;
  const paths = [doc, doc + '/view', doc + '/file', doc + '/anchors/' + section.anchorId,
    doc + '/anchors/' + section.anchorId + '/provenance', doc + '/search?q=review',
    base + '/uploads/' + row.documentVersionId];
  const setFile = changes => client.projectDriveFile.update({ where: { id: file.id }, data: changes });
  const refs = [[{ kind: 'document_version', id: row.documentVersionId }]];
  const verify = async (permitted, reason) => {
    const list = await app.inject({ method: 'GET', url: base, headers });
    assert.equal(list.statusCode, 200, reason + ' list');
    assert.equal(list.json().data.some(item => item.id === row.documentId), permitted, reason + ' visibility');
    assert.equal(list.json().meta.totalCount, permitted ? 2 : 1, reason + ' count');
    assert.deepEqual(await authorizeLineage(client, project, owner, refs), [permitted], reason + ' derived evidence');
    for (const url of paths) {
      const response = await app.inject({ method: 'GET', url, headers });
      if (permitted) {
        assert.equal(response.statusCode, 200, reason + ' ' + url);
        if (url === doc) assert.equal(response.json().data.sourceProvider, 'google_drive');
        if (url.endsWith('/file')) assert.deepEqual(response.rawPayload, buffer);
      } else {
        assert.ok([403, 404, 409].includes(response.statusCode), reason + ' ' + url + ' returned ' + response.statusCode);
        assert.doesNotMatch(response.body, /retained-source-name|Retained test source|717 days/);
      }
    }
  };
  try {
    await verify(true, 'explicit retention after disconnect');
    const denied = response => {
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().error.code, 'source_access_changed');
      assert.doesNotMatch(response.body, /retained-source-name|Retained test source|717 days/);
    };
    let original;
    denied(await duringDelivery(worker.docs.storage, 'getObjectStream',
      () => app.inject({ method: 'GET', url: doc + '/file', headers }), async file => {
        original = file.stream;
        await setFile({ metadataJson: { desktop: true, desktopWithdrawn: true } });
      }));
    assert.equal(original.destroyed, true);
    assert.equal(original.readableDidRead, false);
    await setFile({ metadataJson: { desktop: true } });

    // Sign out a second real session while its own search audit is pending.
    const otherSession = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { ...account, sessionMode: 'bearer' } });
    assert.equal(otherSession.statusCode, 200);
    const otherTokens = otherSession.json().data;
    const otherHeaders = { authorization: 'Bearer ' + otherTokens.accessToken };
    const phrase = 'synthetic board succession';
    denied(await duringDelivery(worker.audit, 'record',
      () => app.inject({ method: 'GET', url: doc + '/search?q=' + encodeURIComponent(phrase), headers: otherHeaders }),
      async () => {
        const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: otherHeaders,
          payload: { refreshToken: otherTokens.refreshToken } });
        assert.equal(logout.statusCode, 200);
      }));
    const auditRows = await client.auditEvent.findMany({ where: { projectId: project, eventType: 'search_document' } });
    assert.ok(auditRows.some(event => event.payloadJson.versionId === row.documentVersionId && event.payloadJson.resultCount === 0));
    assert.ok(!JSON.stringify(auditRows).includes(phrase));

    await setFile({ metadataJson: { desktop: true, desktopWithdrawn: true } });
    await verify(false, 'withdrawn');
    await assert.rejects(worker.docs.reprocess(project, row.documentId, owner), { code: 'source_access_changed' });
    await setFile({ metadataJson: { desktop: true } });
    await client.projectDriveSyncRoot.update({ where: { id: root.id }, data: { selected: false } });
    await verify(false, 'deselected');
    await client.projectDriveSyncRoot.update({ where: { id: root.id }, data: { selected: true } });
    await client.projectDriveConnection.update({ where: { id: connection.id }, data: { metadataJson: { desktop: true } } });
    await verify(false, 'no retention on disconnected account');
    await client.projectDriveConnection.update({ where: { id: connection.id }, data: { metadataJson: retained } });
    await setFile({ trashed: true });
    await verify(false, 'trashed');
    await setFile({ trashed: false, documentId: other.id });
    await verify(false, 'wrong document');
    await setFile({ documentId: row.documentId });
    const duplicate = await client.projectDriveFile.create({ data: {
      ...data, driveFileId: 'withdrawn-source', metadataJson: { desktop: true, desktopWithdrawn: true }
    } });
    await verify(false, 'conflicting bindings');
    await client.projectDriveFile.delete({ where: { id: duplicate.id } });
    await verify(true, 'restored unambiguous retained file');
    await client.projectDriveFile.delete({ where: { id: file.id } });
    await verify(false, 'missing binding');
  } finally {
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers, payload: { refreshToken } });
    assert.equal(logout.statusCode, 200);
  }
}
