import { Prisma } from '@prisma/client';
import { legacyApprovalPin, remapRevisionReceipt, reviewedReplacement, revisionRef, validRevisionBody }
  from '../lib/retrieval/revision-identity.js';
import { lineageDigest, proposalDigest } from '../lib/retrieval/lineage-digest.js';
import { readBrainLineage, readLineage, type LineageRef } from '../lib/retrieval/lineage.js';
import { requireProjectedChange } from '../modules/brain/projection.js';
import { proposalEvidenceText } from '../modules/changes/approval-wording.js';
import type { TransferModel } from './project-transfer.js';

type Row = Record<string, unknown>;
type Records = Record<string, Row[]>;
type Scope = { projectId: string; orgId: string };
type Remap = { targetProjectId: string; targetOrgId: string; identityMap: Record<string, string> };
type Entry = { name: TransferModel; row: Row };
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const models = new Map(Prisma.dmmf.datamodel.models.map(model => [model.name, model]));
const kinds = new Map<string, TransferModel>([
  ['document_version', 'DocumentVersion'], ['document_section', 'DocumentSection'], ['document_passage', 'DocumentSection'],
  ['document_chunk', 'DocumentChunk'], ['artifact', 'ArtifactVersion'], ['brain_node', 'BrainNode'],
  ['change_proposal', 'SpecChangeProposal'], ['decision_record', 'DecisionRecord'], ['revision', 'LiveDocSectionRevision']
]);
const embedded = new Map<string, TransferModel>([
  ['documentId', 'Document'], ['sourceDocumentId', 'Document'], ['documentVersionId', 'DocumentVersion'],
  ['sourceDocumentVersionId', 'DocumentVersion'], ['sectionId', 'DocumentSection'], ['documentSectionId', 'DocumentSection'],
  ['linkedSectionIds', 'DocumentSection'], ['linkedDocumentSectionIds', 'DocumentSection'],
  ['affectedDocumentSectionIds', 'DocumentSection'], ['documentSectionIds', 'DocumentSection'],
  ['chunkId', 'DocumentChunk'], ['documentChunkId', 'DocumentChunk'], ['brainNodeId', 'BrainNode'],
  ['linkedBrainNodeIds', 'BrainNode'], ['affectedBrainNodeIds', 'BrainNode'], ['brainNodeIds', 'BrainNode'],
  ['generatedFromProductBrainId', 'ArtifactVersion'], ['generatedFromArtifactVersionId', 'ArtifactVersion'],
  ['artifactVersionId', 'ArtifactVersion'], ['proposalId', 'SpecChangeProposal'], ['changeProposalId', 'SpecChangeProposal'],
  ['decisionId', 'DecisionRecord'], ['decisionRecordId', 'DecisionRecord'], ['revisionId', 'LiveDocSectionRevision']
]);
const identities = new Set(['userId', 'actorUserId', 'authorUserId', 'createdBy', 'uploadedBy', 'acceptedBy', 'setByUserId']);
const directLabels = new Set([null, 'manual', 'upload', 'Upload', 'Uploaded PRD', 'Uploaded SRS']);
const approved = (row: Row) => (row.status === 'accepted' || row.status === 'superseded') && !!row.acceptedAt && !!row.acceptedBy;
const byId = (a: Row, b: Row) => String(a.id).localeCompare(String(b.id));

function indexBy(rows: Row[], field: string) {
  const index = new Map<unknown, Row[]>();
  for (const row of rows) {
    const group = index.get(row[field]) ?? [];
    group.push(row);
    index.set(row[field], group);
  }
  for (const group of index.values()) group.sort(byId);
  return index;
}

function checkApprovalLinks(records: Records, byRecord: Map<string, Entry>, links: Map<unknown, Row[]>, projectId: string) {
  for (const proposal of records.SpecChangeProposal ?? []) {
    // A pending or failed publication has no acknowledgement. Seeing the
    // approval in a later Brain does not tell us which job (if any) succeeded.
    const id = proposal.acceptedBrainVersionId;
    if (id === null) continue;
    const version = typeof id === 'string' ? byRecord.get(id) : undefined;
    const decision = typeof proposal.decisionRecordId === 'string' ? byRecord.get(proposal.decisionRecordId) : undefined;
    if (proposal.projectId !== projectId || version?.name !== 'ArtifactVersion' ||
        version.row.projectId !== projectId || version.row.artifactType !== 'product_brain' ||
        !version.row.acceptedAt || (version.row.status !== 'accepted' && version.row.status !== 'superseded') ||
        (proposal.decisionRecordId != null && (decision?.name !== 'DecisionRecord' ||
          decision.row.projectId !== projectId || !approved(decision.row)))) {
      throw new Error('Project transfer: invalid approval to Product Brain link');
    }
    // The projected proposal can refer to an independently approved decision
    // with a different author, date and statement. Preserve both identities.
    requireProjectedChange(version.row.payloadJson, {
      ...proposal, links: links.get(proposal.id) ?? [], decisionRecord: decision?.row ?? null
    } as unknown as Parameters<typeof requireProjectedChange>[1]);
  }
}

// A publication can also display approvals other than the one that triggered
// it. Validate each displayed title and body against its own typed pin. Other
// proposal pins can be transitive evidence with no displayed change.
function validBrainClaims(payload: Row, byRecord: Map<string, Entry>, links: Map<unknown, Row[]>) {
  if (!readBrainLineage(payload)) return false;
  if (Array.isArray(payload.recentAcceptedChanges)) for (const item of payload.recentAcceptedChanges) {
    const entry = byRecord.get(item.proposalId);
    if (entry?.name !== 'SpecChangeProposal' || entry.row.status !== 'accepted' || entry.row.title !== item.title) return false;
    const proposal = { ...entry.row, links: links.get(entry.row.id) ?? [] };
    if (proposalEvidenceText(proposal as unknown as Parameters<typeof proposalEvidenceText>[0]) !== item.summary) return false;
  }
  if (Array.isArray(payload.acceptedDecisions)) for (const item of payload.acceptedDecisions) {
    const entry = byRecord.get(item.decisionId);
    if (entry?.name !== 'DecisionRecord' || entry.row.status !== 'accepted' ||
        entry.row.title !== item.title || entry.row.statement !== item.statement) return false;
  }
  return true;
}

// The portable graph is smaller than the live graph. In particular a connector,
// conversation, context entry or research run cannot be recreated by copying its ID.
export function portableProjectRows(records: Records, source: Scope, options: { withheld?: Set<string> } = {}) {
  return inspectRows(records, source, { withheld: options.withheld });
}

// Remapping is private. Every caller first validates the complete original
// graph, before changing any actor, project, draft link or dependent pin.
function inspectRows(records: Records, source: Scope, options: {
  withheld?: Set<string>; remap?: Remap;
}) {
  const byRecord = new Map<string, Entry>();
  const dependents = new Map<string, Set<string>>();
  const blocked = new Set(options.withheld);
  const mappings = options.remap;
  const actors = new Map<string, Set<string>>();
  const manifests = new Map<string, LineageRef[]>();
  const proposalLinks = indexBy(records.SpecChangeLink ?? [], 'specChangeProposalId');
  const nodeLinks = indexBy(records.BrainSectionLink ?? [], 'brainNodeId');
  for (const [name, rows] of Object.entries(records)) for (const row of rows) {
    if (byRecord.has(String(row.id))) throw new Error('Project transfer: duplicate record');
    byRecord.set(String(row.id), { name: name as TransferModel, row });
  }

  for (const [id, { name, row }] of byRecord) {
    const deny = () => { blocked.add(id); };
    const depend = (value: unknown, type: string | undefined): Row | undefined => {
      const entry = typeof value === 'string' ? byRecord.get(value) : undefined;
      if (!entry || entry.name !== type) { deny(); return; }
      const next = dependents.get(String(value)) ?? new Set<string>();
      next.add(id);
      dependents.set(String(value), next);
      return entry.row;
    };
    const actor = (value: unknown) => {
      if (typeof value !== 'string' || (mappings && !mappings.identityMap[value])) { deny(); return; }
      const set = actors.get(id) ?? new Set<string>();
      set.add(value);
      actors.set(id, set);
      return mappings ? mappings.identityMap[value] : value;
    };
    const sectionKey = (value: unknown) => {
      if (typeof value === 'string' && value.startsWith('doc:')) depend(value.slice(4), 'DocumentSection');
    };
    const model = models.get(name)!;
    if (row.projectId !== source.projectId || ('orgId' in row && row.orgId !== source.orgId)) deny();
    for (const field of model.fields) if (field.kind === 'object') for (const key of field.relationFromFields ?? []) {
      if (row[key] == null || field.type === 'Project' || field.type === 'Organization') continue;
      // A sealed revision owns its evidence. The nullable draft link only
      // identifies its row and section, checked below. The current draft
      // may have acquired unrelated, non-portable sources in a later edit.
      if (options.withheld && name === 'LiveDocSectionRevision' && key === 'draftId' &&
          object(row.lineageJson) && '__revision' in row.lineageJson) continue;
      // Version ancestry has additional type, order and evidence checks below.
      if (name === 'ArtifactVersion' && key === 'parentVersionId') continue;
      if (field.type === 'User') { const value = actor(row[key]); if (mappings) row[key] = value; }
      else depend(row[key], field.type);
    }
    if (mappings) {
      row.projectId = mappings.targetProjectId;
      if ('orgId' in row) row.orgId = mappings.targetOrgId;
    }
    for (const key of ['sourceDocumentId', 'sourceDocumentVersionId', 'documentSectionId'])
      if (row[key] != null) depend(row[key], embedded.get(key));
    if (name === 'Document') {
      if (row.archivedAt !== null || depend(row.currentVersionId, 'DocumentVersion')?.documentId !== id) deny();
    }
    if (name === 'DocumentVersion') {
      // Generated documents require a project name/description fingerprint.
      // The destination retains its own project metadata, so it cannot inherit it.
      if (!directLabels.has(row.sourceLabel as string | null) ||
          !['ready', 'partial'].includes(String(row.status)) || Number(row.parseRevision)<1) deny();
    }
    if (name === 'ProjectLiveDocSource') {
      const versionId = row.documentVersionId ?? byRecord.get(String(row.documentId))?.row.currentVersionId;
      const version = depend(versionId, 'DocumentVersion');
      if ((version?.sourceLabel === 'generated_by_socrates') !== String(row.sourceKind).startsWith('generated_')) deny();
    }
    if (name === 'ArtifactVersion' && row.parentVersionId) {
      const parent = byRecord.get(String(row.parentVersionId));
      if (parent?.name !== 'ArtifactVersion' || (!mappings && parent.row.projectId !== source.projectId) ||
          parent.row.artifactType !== row.artifactType || Number(parent.row.versionNumber) >= Number(row.versionNumber)) deny();
      // A Live Doc refresh compiles the current Product Brain. Its previous
      // publication is chronology, not an input. A named citation or actual
      // manifest dependency still adds its own mandatory edge below.
      const brain = object(row.payloadJson) && Array.isArray(row.payloadJson.sections) &&
        typeof row.payloadJson.generatedFromProductBrainId === 'string' && byRecord.get(row.payloadJson.generatedFromProductBrainId);
      const independent = options.withheld && row.artifactType === 'live_doc' && row.status === 'accepted' &&
        parent?.row.status === 'superseded' && brain && brain.name === 'ArtifactVersion' &&
        brain.row.artifactType === 'product_brain' && brain.row.status === 'accepted';
      if (!independent) depend(row.parentVersionId, 'ArtifactVersion');
    }
    if (name === 'DecisionRecord' && !approved(row)) deny();
    if (name === 'SpecChangeProposal') {
      if (row.sourceMessageCount !== 0 || (row.status === 'accepted' && !approved(row))) deny();
      const links = proposalLinks.get(id) ?? [];
      for (const link of links) depend(link.id, 'SpecChangeLink');
      if (!links.length || row.lineageJson == null) deny();
      const external = row.externalEvidenceRefsJson ?? [];
      if (!Array.isArray(external)) deny();
      else external.forEach((value, index) => {
        if (typeof value !== 'string') return deny();
        if (value.startsWith('document_section:')) depend(value.slice('document_section:'.length), 'DocumentSection');
        else if (value.startsWith('live_doc:' + source.projectId + ':')) {
          const key = value.slice(('live_doc:' + source.projectId + ':').length);
          if (!key) deny();
          sectionKey(key);
          if (mappings) external[index] = 'live_doc:' + mappings.targetProjectId + ':' + key;
        } else deny();
      });
    }
    if (name === 'SpecChangeLink') depend(row.linkRefId, kinds.get(String(row.linkType)));
    if (name === 'BrainNode') for (const link of nodeLinks.get(id) ?? []) depend(link.id, 'BrainSectionLink');
    if (name === 'LiveDocSectionDraft' || name === 'LiveDocSectionRevision') {
      sectionKey(row.sectionKey);
      if (!row.artifactVersionId && !row.sourceDocumentId && !row.sourceDocumentVersionId && !row.documentSectionId) deny();
      // An independent legacy draft remains portable. Its current contents
      // cannot establish what an earlier revision actually said.
      if (row.lineageJson == null && (name === 'LiveDocSectionRevision' ||
          !String(row.sectionKey).startsWith('doc:') || row.linkedProposalId)) deny();
      if (name === 'LiveDocSectionRevision' && String(row.eventType).startsWith('proposal_') && !row.proposalId) deny();
    }
    if (name === 'LiveDocComment') {
      sectionKey(row.sectionKey);
      // The draft is mutable. It does not vouch for the inputs that were
      // visible to the comment's author when the text was written.
      if (!row.authorUserId || row.lineageJson == null) deny();
    }
    if ((name === 'LiveDocComment' || name === 'LiveDocSectionRevision') && row.draftId) {
      const parent = byRecord.get(String(row.draftId));
      if (parent?.name !== 'LiveDocSectionDraft' || parent.row.sectionKey !== row.sectionKey ||
          (options.withheld && parent.row.projectId !== source.projectId)) deny();
    }
    const payload = object(row.payloadJson) ? row.payloadJson : undefined;
    if (name === 'ArtifactVersion' && row.artifactType === 'product_brain' && payload &&
        !validBrainClaims(payload, byRecord, proposalLinks)) deny();
    const wrapper = name === 'ArtifactVersion' ? payload : row.lineageJson;
    if (wrapper != null || name === 'ArtifactVersion' ||
        (name === 'DocumentVersion' && row.sourceLabel === 'generated_by_socrates')) {
      const manifest = object(wrapper) ? wrapper.__lineage : undefined;
      if (name !== 'ArtifactVersion' && object(wrapper) && Object.keys(wrapper).some(key =>
          key !== '__lineage' && !(name === 'LiveDocSectionRevision' && key === '__revision'))) deny();
      const refs = readLineage(wrapper);
      if (!refs?.length || !object(manifest) || Object.keys(manifest).some(key => !['v', 'refs'].includes(key))) deny();
      else {
        const seen = new Set<string>();
        for (const ref of refs) {
          // The section binding and the exact original passage can share
          // a UUID. Both typed pins are mandatory for a passage witness.
          const key = ref.kind + ':' + ref.id;
          if (seen.has(key) || Object.keys(ref).some(key => !['id', 'kind', 'revision', 'hash'].includes(key))) deny();
          seen.add(key);
          depend(ref.id, kinds.get(ref.kind));
        }
        manifests.set(id, refs);
      }
    }

    // Citations are display data, never a substitute for a full manifest. Check
    // both even if a malformed archive supplies a superficially valid manifest.
    const pinned = new Set(manifests.get(id)?.map(ref => ref.id));
    if (manifests.has(id) && ['LiveDocSectionDraft','LiveDocComment','LiveDocSectionRevision'].includes(name)) {
      const key = String(row.sectionKey);
      if (key.startsWith('doc:')) {
        const sectionId = key.slice(4);
        const section = depend(sectionId, 'DocumentSection');
        const version = section && depend(section.documentVersionId, 'DocumentVersion');
        if (!section || !version || !pinned.has(sectionId) || !pinned.has(String(section.documentVersionId))) deny();
        if (name !== 'LiveDocComment' && (row.documentSectionId !== sectionId ||
            row.sourceDocumentVersionId !== section?.documentVersionId || row.sourceDocumentId !== version?.documentId ||
            row.anchorId !== section?.anchorId)) deny();
      } else {
        // A generated section label can recur in unrelated versions.
        const bound = manifests.get(id)!.some(ref => {
          if (ref.kind !== 'artifact' || name !== 'LiveDocComment' && ref.id !== row.artifactVersionId) return false;
          const artifact = byRecord.get(ref.id)?.row;
          const payload = artifact?.payloadJson;
          return artifact?.artifactType === 'live_doc' && object(payload) && Array.isArray(payload.sections) &&
            payload.sections.some(section => object(section) && section.sectionKey === key);
        });
        if (!bound) deny();
      }
      for (const field of ['artifactVersionId','sourceDocumentVersionId','documentSectionId'])
        if (row[field] != null && !pinned.has(String(row[field]))) deny();
    }
    const cite = (target: unknown, type: TransferModel | undefined) => {
      const linked = depend(target, type);
      if (!linked || !manifests.has(id)) return;
      const authorityId = type === 'Document' ? linked.currentVersionId : target;
      // A section displayed as a citation may be covered by the full pinned
      // version, provided its parser revision still belongs to those bytes.
      if (pinned.has(String(authorityId))) return;
      if ((type === 'DocumentSection' || type === 'DocumentChunk') && pinned.has(String(linked.documentVersionId)) &&
          byRecord.get(String(linked.documentVersionId))?.row.parseRevision === linked.parseRevision) return;
      deny();
    };
    if (name === 'ArtifactVersion' && row.sourceRefsJson != null && !Array.isArray(row.sourceRefsJson)) deny();
    const visit = (value: unknown, container: string, depth: number) => {
      if (depth > 32) return deny();
      if (Array.isArray(value)) { for (const item of value) visit(item, container, depth + 1); return; }
      if (!object(value)) {
        if (value != null && ['sourceRefsJson', 'sourceRefs', 'evidenceRefs', 'citations'].includes(container)) deny();
        return;
      }
      const refType = value.refType ?? value.sourceType ?? value.type;
      const refId = value.refId ?? (refType ? value.id : undefined);
      if (refId != null) cite(refId, kinds.get(String(refType)));
      if (value.refType && !refId) deny();
      if (['sourceRefsJson', 'sourceRefs', 'evidenceRefs', 'citations'].includes(container) &&
          !refId && !value.documentVersionId && !value.sectionId && !value.documentSectionId) deny();
      const section = value.sectionId ?? value.documentSectionId ?? (refType === 'document_section' ? refId : null);
      const sectionVersion = section && byRecord.get(String(section))?.row.documentVersionId;
      const version = value.documentVersionId ?? value.sourceDocumentVersionId ?? sectionVersion;
      const doc = value.documentId ?? value.sourceDocumentId;
      if (section && version !== sectionVersion) deny();
      if (doc && version && byRecord.get(String(version))?.row.documentId !== doc) deny();
      for (const [key, child] of Object.entries(value)) {
        if (child == null) continue;
        if (key === '__lineage') { if (value !== payload || name !== 'ArtifactVersion') deny(); continue; }
        if (key === 'projectId' || key === 'orgId' || key === 'organizationId') {
          const project = key === 'projectId';
          if (child !== (project ? source.projectId : source.orgId)) deny();
          if (mappings) value[key] = project ? mappings.targetProjectId : mappings.targetOrgId;
        } else if (identities.has(key)) { const mapped = actor(child); if (mappings) value[key] = mapped; }
        else if (embedded.has(key)) {
          if (key.endsWith('Ids') && !Array.isArray(child)) deny();
          for (const target of Array.isArray(child) ? child : [child]) cite(target, embedded.get(key));
        } else if (key === 'sectionKey' || key === 'liveDocSectionKey') sectionKey(child);
        else if (key !== 'anchorId' && key !== 'refId' && /(?:Id|Ids|_id|_ids)$/.test(key)) deny();
        else visit(child, key, depth + 1);
      }
    };
    for (const field of model.fields) if (field.type === 'Json' && !['lineageJson', 'externalEvidenceRefsJson'].includes(field.name))
      visit(row[field.name], field.name, 0);
  }

  // Match the server's exact witness projections. Check incoming pins before
  // any mapping. Recompute only on the private, already validated import copy.
  const pins = new Map<string, { hash?: string; revision?: number }>();
  const legacyPins = new Map<string, NonNullable<ReturnType<typeof legacyApprovalPin>> & { witnesses: Set<string> }>();
  const visitState = new Map<string, 'active' | 'done'>();
  const verify = (id: string, depth: number): boolean => {
    if (blocked.has(id) || !byRecord.has(id)) return false;
    if (depth >= 40 || visitState.get(id) === 'active') { blocked.add(id); return false; }
    if (visitState.get(id) === 'done') return true;
    visitState.set(id, 'active');
    const { row, name } = byRecord.get(id)!;
    const refs = manifests.get(id) ?? [];
    const included = new Set(refs.map(ref => ref.id));
    const types = new Set(refs.map(ref => ref.kind + ':' + ref.id));
    const requirePin = (target: unknown) => {
      if (target != null && (typeof target !== 'string' || !included.has(target))) blocked.add(id);
    };
    if (name === 'SpecChangeProposal' && manifests.has(id))
      for (const link of proposalLinks.get(id) ?? []) requirePin(link.linkRefId);
    for (const ref of refs) {
      if (!verify(ref.id, depth + 1)) { blocked.add(id); break; }
      const entry = byRecord.get(ref.id)!;
      const parent = entry.row;
      let expected = pins.get(ref.id);
      if (ref.kind === 'document_passage') {
        if (!expected || !types.has('document_section:' + ref.id)) { blocked.add(id); break; }
        const { id: sectionId, documentVersionId, parseRevision, anchorId, normalizedText } = parent;
        expected = { revision: expected.revision,
          hash: lineageDigest({ id: sectionId, documentVersionId, parseRevision, anchorId, normalizedText }) };
      }
      if (!expected || ref.revision !== expected.revision) { blocked.add(id); break; }
      if (mappings && expected.hash !== undefined) ref.hash = expected.hash;
      else if (ref.hash !== expected.hash && (!ref.hash || ref.hash !== legacyPins.get(ref.id)?.hash)) {
        blocked.add(id); break;
      }
      // sealLineage pins the complete ancestor set. Dropping one ancestor
      // must not turn a stale generated result into a transferable one.
      // A v3 refresh revision points at one immutable publication. The
      // section and typed ID were checked above. verify() checked the full
      // manifest recursively and the exact artifact digest before this edge.
      // The receipt below must still cover the complete revision body.
      const published = name === 'LiveDocSectionRevision' && row.eventType === 'published_refresh' &&
        refs.length === 1 && ref.kind === 'artifact' && ref.id === row.artifactVersionId &&
        entry.name === 'ArtifactVersion' && parent.artifactType === 'live_doc' && parent.status === 'accepted' &&
        (manifests.get(ref.id)?.length ?? 0) > 0 && object(row.lineageJson) &&
        typeof row.lineageJson.__revision === 'string' && /^v3:[a-f0-9]{64}$/.test(row.lineageJson.__revision);
      if (!published) for (const ancestor of manifests.get(ref.id) ?? [])
        if (!types.has(ancestor.kind + ':' + ancestor.id)) blocked.add(id);
      switch (entry.name) {
        case 'DocumentSection': case 'DocumentChunk': requirePin(parent.documentVersionId); break;
        case 'DocumentVersion':
          if (byRecord.get(String(parent.documentId))?.row.currentVersionId !== ref.id) blocked.add(id);
          break;
        case 'BrainNode':
          requirePin(parent.artifactVersionId);
          for (const link of nodeLinks.get(ref.id) ?? []) requirePin(link.documentSectionId);
          break;
        case 'SpecChangeProposal':
          for (const link of proposalLinks.get(ref.id) ?? []) requirePin(link.linkRefId);
          break;
        case 'ArtifactVersion': case 'DecisionRecord':
          if (parent.status !== 'accepted') blocked.add(id);
          break;
        case 'LiveDocSectionRevision': {
          // Historical text is bound to the revision, never the latest
          // draft's proposal or sources. Its proposal is a separate parent.
          requirePin(parent.artifactVersionId);
          requirePin(parent.sourceDocumentVersionId);
          requirePin(parent.documentSectionId);
          requirePin(parent.proposalId);
          break;
        }
      }
    }
    // Both old and remapped pins on a receipt-free approval require a
    // proposal witness in the same manifest. Check after all sibling pins
    // have been verified and, on a validated private copy, remapped.
    if (!blocked.has(id)) for (const ref of refs) {
      const legacy = legacyPins.get(ref.id);
      if (!legacy) continue;
      if (!refs.some(pin => pin.kind === 'change_proposal' && pin.id === legacy.proposalId &&
          pin.hash && pin.hash === pins.get(pin.id)?.hash)) {
        blocked.add(id); break;
      }
      legacy.witnesses.add(id);
    }
    switch (name) {
      case 'DocumentVersion': pins.set(id, { hash: String(row.checksumSha256), revision: Number(row.parseRevision) }); break;
      case 'DocumentSection': case 'DocumentChunk':
        if (byRecord.get(String(row.documentVersionId))?.row.parseRevision === row.parseRevision)
          pins.set(id, { hash: String(row.documentVersionId), revision: Number(row.parseRevision) });
        break;
      case 'ArtifactVersion': pins.set(id, { hash: lineageDigest(row.payloadJson) }); break;
      case 'DecisionRecord': {
        const { acceptedBy, acceptedAt, status, statement, title } = row;
        pins.set(id, { hash: lineageDigest({ id, acceptedBy, acceptedAt, status, statement, title }) });
        break;
      }
      case 'SpecChangeProposal': {
        const links = (proposalLinks.get(id) ?? []).map(({ linkType, linkRefId, relationship, projectId }) =>
          ({ linkType, linkRefId, relationship, projectId }));
        pins.set(id, { hash: proposalDigest(row, links) });
        break;
      }
      case 'BrainNode': {
        const { artifactVersionId, title, summary, status } = row;
        const sectionLinks = (nodeLinks.get(id) ?? []).map(({ projectId, artifactVersionId, documentSectionId }) =>
          ({ projectId, artifactVersionId, documentSectionId }));
        pins.set(id, { hash: lineageDigest({ id, artifactVersionId, title, summary, status, sectionLinks }) });
        break;
      }
      case 'LiveDocSectionRevision': {
        // At this point all of the revision's input pins have been checked
        // (or mapped, bottom-up, after source verification). Never issue a
        // receipt for a legacy row which did not originally carry one.
        if (mappings && object(row.lineageJson) && '__revision' in row.lineageJson) {
          row.lineageJson = remapRevisionReceipt(row as unknown as Prisma.LiveDocSectionRevisionUncheckedCreateInput);
        }
        const owner = row.draftId == null ? null : byRecord.get(String(row.draftId))?.row;
        const change = row.proposalId == null ? null : byRecord.get(String(row.proposalId))?.row;
        const revision = {
          ...row,
          draft: owner ? { projectId: owner.projectId, sectionKey: owner.sectionKey } : null,
          proposal: change ? { ...change, links: proposalLinks.get(change.id) ?? [] } : null
        } as unknown as Parameters<typeof legacyApprovalPin>[0];
        const legacy = legacyApprovalPin(revision);
        if (legacy) legacyPins.set(id, { ...legacy, witnesses: new Set() });
        else if (!(revision.eventType === 'proposal_accepted' ? reviewedReplacement(revision) : validRevisionBody(revision))) {
          blocked.add(id); break;
        }
        pins.set(id, { hash: revisionRef(revision).hash });
        break;
      }
    }
    visitState.set(id, 'done');
    return !blocked.has(id);
  };
  for (const id of manifests.keys()) verify(id, 0);
  // The acknowledgement is deliberately outside the proposal digest. Check
  // it after all input pins have been verified or remapped, before filtering
  // can turn a broken acknowledgement into a successful partial export.
  checkApprovalLinks(records, byRecord, proposalLinks, mappings?.targetProjectId ?? source.projectId);
  // Withhold a receipt-free row unless some surviving consumer carries
  // both original pins. A denied witness can disappear during propagation.
  for (const [id, legacy] of legacyPins) if (!legacy.witnesses.size) blocked.add(id);
  // Set iteration includes newly added entries without recursive stack growth.
  for (const id of blocked) {
    for (const child of dependents.get(id) ?? []) blocked.add(child);
    for (const ref of manifests.get(id) ?? []) {
      const legacy = legacyPins.get(ref.id);
      if (legacy?.witnesses.delete(id) && !legacy.witnesses.size) blocked.add(ref.id);
    }
  }
  const portable: Records = {};
  const withheld: Record<string, number> = {};
  const actorIds = new Set<string>();
  for (const [name, rows] of Object.entries(records)) {
    portable[name] = rows.filter(row => !blocked.has(String(row.id)));
    const count = rows.length - portable[name].length;
    if (count) withheld[name] = count;
    for (const row of portable[name]) for (const actorId of actors.get(String(row.id)) ?? []) actorIds.add(actorId);
  }
  if (options.withheld) {
    for (const artifact of portable.ArtifactVersion ?? []) {
      // Only an independently verified current Live Doc can survive an
      // unavailable predecessor. Its digest covers payloadJson, unchanged.
      if (artifact.parentVersionId && blocked.has(String(artifact.parentVersionId))) artifact.parentVersionId = null;
    }
    // Only the exporter can detach an unavailable draft, and only after
    // checking the original revision fingerprints and independent evidence.
    // The revision body receipt and its typed digest cover draftId. Reuse
    // the normal remap to update every transitive consumer without granting
    // any missing input or accepting a dangling pointer in an import.
    let detached = false;
    for (const revision of portable.LiveDocSectionRevision ?? []) {
      if (revision.draftId && blocked.has(String(revision.draftId))) {
        revision.draftId = null;
        detached = true;
      }
    }
    if (detached) {
      const remap = { targetProjectId: source.projectId, targetOrgId: source.orgId,
        identityMap: Object.fromEntries([...actorIds].map(id => [id, id])) };
      // The original rows and consumer hashes passed verify() above.
      requireComplete(inspectRows(portable, source, { remap }), actorIds);
      requireComplete(inspectRows(portable, source, {}), actorIds);
    }
  }
  return { records: portable, withheld, actorIds };
}

export function assertPortableRows(records: Records, source: Scope, actorIds: Set<string>, remap?: Remap) {
  requireComplete(inspectRows(records, source, {}), actorIds);
  if (remap) requireComplete(inspectRows(records, source, { remap }), actorIds);
}

function requireComplete(checked: { withheld: Record<string, number>; actorIds: Set<string> }, actorIds: Set<string>) {
  const first = Object.keys(checked.withheld)[0];
  if (first) throw new Error('Project transfer: missing, stale or non-portable lineage in ' + first);
  for (const actor of checked.actorIds) if (!actorIds.has(actor)) throw new Error('Project transfer: missing embedded actor');
}
