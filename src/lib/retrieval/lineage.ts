import { legacyApprovalPin, reviewedReplacement, revisionIdentity, revisionRef, validRevisionBody } from "./revision-identity.js";
import { parseDashboardEvidence } from "./dashboard-evidence.js";
import { proposalEvidenceText } from "../../modules/changes/approval-wording.js";
import { observedFileText } from "../../modules/agent-files/projection.js";
import { coversAgentSources, safePackDiagnostics } from "./agent-lineage.js";
import { calendarBinding, readCalendarBinding } from "./calendar-binding.js";
import { lineageDigest as digest, responsibilityDigest, responsibilityIdentity, proposalIdentity,
  proposalDigest, runIdentity, reviewIdentity, findingIdentity, selectedDigest } from "./lineage-digest.js";
import type { Prisma } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { currentAuthenticatedRequest } from "../auth/request-context.js";
import { effectiveProjectGrants, matchingGrant } from "../../modules/projects/membership-authority.js";
import { fileSetStatusParents, fileSetStatusSelect } from "./agent-status.js";
import { authorizeDocumentEvidence, hasRecordedApproval, driveConnectionSelect, canReadDriveFile, canReadCommunicationMessage,
  readableCommunicationSelect, readableCommunicationWhere } from "./source-access.js";

import { claimsApproval, packReviewBinding, provenRunApprovals } from "../../modules/agent-context/run-approval.js";

type Db = Prisma.TransactionClient;
export type LineageRef = { kind: string; id: string; hash?: string; revision?: number; answerWording?: string };
export type Lineage = { v: 1; refs: LineageRef[] };
const decisionLinkIdentity = {
  id: true, orgId: true, projectId: true, decisionId: true, targetType: true, targetRef: true,
  relationshipType: true, confidence: true, evidenceIdsJson: true, metadataJson: true,
  citationsJson: true, openTargetsJson: true, limitationsJson: true, createdByUserId: true,
  createdAt: true, updatedAt: true, archivedAt: true
} as const satisfies Prisma.FdeDecisionEngineeringLinkSelect;
export function decisionLinkRef(row: {id: string}): LineageRef {
  return { kind: "fde_link", id: row.id, hash: selectedDigest(row, decisionLinkIdentity) };
}
type Group = readonly LineageRef[] | null;
type Node = { parents: Group; unprovenReview?: boolean; hash?: string; revision?: number; historicalOnly?: boolean; legacy?: ReturnType<typeof legacyApprovalPin>;
  reviewBinding?: () => string;
  projection?: { title: string; body: string };
  fileText?: ReturnType<typeof observedFileText>;
  approval?: { body: string | null; summary: string; formerPrompt: boolean } };
// Only a server-verified, recorded approval can carry its original graph
// through a later publication. The marker is never parsed from stored JSON.
const approvedInputs = new WeakSet<readonly LineageRef[]>();
// A quality review consumes more than the ordinary status projection, including
// the run's full output. Compare the observation on this edge even when another
// reader has already authorized the same parent in this graph walk.
const reviewObservations = new WeakMap<LineageRef, unknown>();
export function observedReviewInput(ref: LineageRef, binding: unknown): LineageRef {
  const edge = { ...ref };
  reviewObservations.set(edge, binding);
  return edge;
}
type Witness = { status?: string; acceptedBy?: string | null; acceptedAt?: Date | null; sourceMessageCount: number; links: readonly {
  linkType: string; linkRefId: string; projectId?: string
}[]; externalEvidenceRefsJson?: unknown; newUnderstandingJson?: unknown; impactSummaryJson?: unknown;
  decisionRecordId?: string | null; decisionRecord?: unknown; lineageJson?: unknown };
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const key = ({ kind, id }: LineageRef) => kind + ":" + id;
const limit = 8192;
// A 10k source package needs room for every version. Only fully pinned
// document leaves can use the additional space. All permission checks,
// ordinary graph limits and the traversal depth still apply.
const manifestLimit = 2 * limit;
const documentPage = 512;
// The source, brief, graph, Brain, Live Doc and its revision add six
// distinct edges to the longest publication path.
const publicationReserve = 6;
export function checkSourcePackageSize(count: number) {
  if (count > manifestLimit - publicationReserve) {
    throw new AppError(409, "The source set exceeds the publication limit. The prior package was retained.", "source_package_capacity");
  }
}
const pinnedDocument = (ref: LineageRef) => ref.kind === "document_version" &&
  ref.revision !== undefined && typeof ref.hash === "string" && /^[0-9a-f]{64}$/i.test(ref.hash);
const valid = (value: unknown): value is LineageRef => record(value) &&
  typeof value.kind === "string" && /^[a-z_]{1,40}$/.test(value.kind) &&
  typeof value.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value.id) &&
  (value.hash === undefined || (typeof value.hash === "string" && value.hash.length > 0 && value.hash.length <= 256)) &&
  (value.answerWording === undefined || (value.kind === "change_proposal" &&
    typeof value.answerWording === "string" && /^[a-f0-9]{64}$/.test(value.answerWording))) &&
  (value.revision === undefined || (typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0));

export function withoutLineage<T>(payload: T): T {
  if (!record(payload) || !("__lineage" in payload)) return payload;
  const { __lineage: _private, ...visible } = payload;
  return visible as T;
}

export function readLineage(payload: unknown): LineageRef[] | null {
  if (!record(payload) || !record(payload.__lineage)) return null;
  const { v, refs } = payload.__lineage;
  if (v !== 1 || !Array.isArray(refs) || refs.length > manifestLimit || !refs.every(valid)) return null;
  if (refs.length > limit && refs.filter(ref => !pinnedDocument(ref)).length > limit) return null;
  return refs;
}

// A Brain can have the right source digest and still have displayed a
// proposal's description instead of its reviewed text. Keep comparisons
// local to this exact edge. Never persist a trusted flag on a source or
// accept one from JSON. Existing lineage loads supply the authoritative text.
const projectedText = new WeakMap<LineageRef, { title: string; body: string }>();
export function readBrainLineage(payload: unknown): LineageRef[] | null {
  const pins = readLineage(payload);
  if (!pins || !record(payload)) return null;
  const visible = new Map<string, { title: string; body: string }>();
  for (const [field, kind, identity, text] of [
    ["recentAcceptedChanges", "change_proposal", "proposalId", "summary"],
    ["acceptedDecisions", "decision_record", "decisionId", "statement"]
  ] as const) {
    const rows = payload[field];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.length > limit) return null;
    for (const row of rows) {
      if (!record(row) || typeof row[identity] !== "string" ||
          typeof row.title !== "string" || typeof row[text] !== "string") return null;
      const name = kind + ":" + row[identity];
      if (visible.has(name)) return null;
      visible.set(name, { title: row.title, body: row[text] });
    }
  }
  if (!visible.size) return pins;
  const inputs: LineageRef[] = [];
  for (const pin of pins) {
    const value = visible.get(key(pin));
    if (!value) { inputs.push(pin); continue; }
    if (!pin.hash) return null;
    const edge = { ...pin };
    projectedText.set(edge, value);
    visible.delete(key(pin));
    inputs.push(edge);
  }
  return visible.size ? null : inputs;
}

// A proposal pin covers both its summary and structured text. It cannot
// establish which of those the assistant actually received. Bind that
// projection separately. A null body denotes a dependency only, such as a
// Live Doc revision's proposal, whose wording was not itself consumed.
const answerWording = (pin: LineageRef, body: string | null) =>
  digest(["answer-approval-v1", pin.id, pin.hash, body]);
export function bindAnswerWording(seal: Lineage, sources: readonly { id: string; body: string }[] = []): Lineage {
  const bodies = new Map<string, string>();
  for (const { id, body } of sources) {
    const text = body.trim();
    if (!text || bodies.has(id) && bodies.get(id) !== text) throw unavailableEvidence();
    bodies.set(id, text);
  }
  const refs = seal.refs.map(pin => {
    if (pin.kind !== "change_proposal") return pin;
    if (!pin.hash) throw unavailableEvidence();
    const body = bodies.get(pin.id) ?? null;
    bodies.delete(pin.id);
    return { ...pin, answerWording: answerWording(pin, body) };
  });
  if (bodies.size) throw unavailableEvidence();
  return { ...seal, refs };
}

// Legacy V1 synthesis recorded the exact guarded prompt excerpt. A fallback
// excerpt, artifact or citation label does not establish approved wording.
// Keep the evidence local to this answer, even in a mixed history batch.
const legacyAnswerExcerpt = new WeakMap<LineageRef, string | null>();
export function readAnswerLineage(payload: unknown) {
  const refs = readLineage(payload);
  if (!refs || !record(payload) || !refs.some(r => r.kind === "change_proposal" && !r.answerWording)) return refs;
  const meta = payload.modelMetadata;
  const citations = record(meta) && meta.guidanceVersion === 1 && meta.degraded === false &&
    typeof meta.provider === "string" && meta.provider && meta.provider !== "deterministic" &&
    payload.artifact === null && Array.isArray(payload.citations) && payload.citations.length <= 10
    ? payload.citations : [];
  return refs.map(pin => {
    if (pin.kind !== "change_proposal" || pin.answerWording) return pin;
    const matches = citations.filter(c => record(c) && c.sourceType === "change_proposal" && c.id === pin.id);
    const citation = matches.length === 1 ? matches[0] : null;
    const edge = { ...pin };
    legacyAnswerExcerpt.set(edge, citation?.refId === pin.id && typeof citation.excerpt === "string" ? citation.excerpt : null);
    return edge;
  });
}

// Readers and derived artifacts must agree even on malformed legacy entries.
// A mutable foreign key is insufficient to recover the report originally copied.
export function contextLineage(row: { source: string; deepResearchRunId?: string | null; lineageJson?: unknown }) {
  if (row.lineageJson == null && !row.deepResearchRunId && ["manual", "imported"].includes(row.source)) return [];
  const refs = readLineage(row.lineageJson);
  if (!refs?.length) return null;
  if (row.source === "socrates" && !refs.some(r => r.kind === "socrates_message" && r.hash)) return null;
  if (row.deepResearchRunId && !refs.some(r => r.kind === "research" && r.id === row.deepResearchRunId && r.hash)) return null;
  return refs;
}

// This is the identity of the exact record included by a proposal reader.
// A promoted decision keeps the narrower independent decision_record identity.
const nestedDecision = {
  id: true, projectId: true, title: true, statement: true, status: true, sourceSummary: true,
  acceptedBy: true, acceptedAt: true, createdAt: true, updatedAt: true
} as const satisfies Prisma.DecisionRecordSelect;

export function proposalLineage(projectId: string, p: Witness): LineageRef[] | null {
  const inputs = proposalInputs(projectId, p);
  if (!inputs) return null;
  if (p.decisionRecord != null && (!record(p.decisionRecord) ||
      p.decisionRecord.id !== p.decisionRecordId || p.decisionRecord.projectId !== projectId)) return null;
  if (p.decisionRecordId) inputs.push({
    kind: "proposal_decision", id: p.decisionRecordId,
    ...(record(p.decisionRecord) ? { hash: selectedDigest(p.decisionRecord, nestedDecision) } : {})
  });
  if (hasRecordedApproval(p) && readLineage(p.lineageJson)?.length) approvedInputs.add(inputs);
  return inputs;
}

// Origins of a shared candidate must supply their own evidence independently.
// Following their mutable decisionRecordId here would make a self-cycle.
function proposalInputs(projectId: string, p: Witness): LineageRef[] | null {
  const messages = new Set<string>();
  const refs: LineageRef[] = [];
  for (const link of p.links) {
    if ((link.projectId !== undefined && link.projectId !== projectId) ||
        !["message", "thread", "document_section", "brain_node"].includes(link.linkType)) return null;
    if (link.linkType === "message") messages.add(link.linkRefId);
    refs.push({ kind: link.linkType, id: link.linkRefId });
  }
  // An opaque external identifier is a claim, never an access grant.
  if (messages.size !== p.sourceMessageCount) return null;
  const origin = record(p.newUnderstandingJson) ? p.newUnderstandingJson : null;
  const watchtower = origin?.source === "pm_watchtower_suggestion";
  const inbox = origin?.source === "truth_inbox";
  const maintenance = origin?.source === "truth_inbox_connector_check";
  const liveDoc = (record(p.impactSummaryJson) && p.impactSummaryJson.changeSource === "live_doc_edit") ||
    (Array.isArray(p.externalEvidenceRefsJson) &&
      p.externalEvidenceRefsJson.some(ref => typeof ref === "string" && ref.startsWith("live_doc:")));
  const thread = refs.some(ref => ref.kind === "thread");
  // Historical generated text could use more than its displayed links. Current
  // source membership cannot reconstruct the original input set or message body.
  if (p.lineageJson == null) return watchtower || inbox || maintenance || liveDoc || messages.size || thread ? null : refs;
  const pinned = readLineage(p.lineageJson);
  if (!pinned || (watchtower || liveDoc) && !pinned.length ||
      refs.some(r => !pinned.some(pin => key(pin) === key(r) && (r.kind !== "message" || pin.hash)))) return null;
  if (thread && !pinned.some(pin => (pin.kind === "message_insight" || pin.kind === "thread_insight") && pin.hash)) return null;
  if (maintenance && !pinned.some(pin => pin.kind === "project" && pin.id === projectId && pin.hash)) return null;
  if (inbox) {
    const target = typeof origin.itemId === "string" && /^(fde|agent_drift):([a-zA-Z0-9_-]{1,128})$/.exec(origin.itemId);
    if (!target || !pinned.some(pin => pin.hash && pin.id === target[2] &&
        pin.kind === (target[1] === "fde" ? "fde_finding" : "agent_review"))) return null;
  }
  return [...refs, ...pinned];
}

export function diagramLineage(row: {
  source: string; lineageJson: unknown; linkedArtifactVersionId: string | null;
  linkedDocumentSectionIdsJson: unknown; linkedBrainNodeIdsJson: unknown; linkedContextEntryIdsJson: unknown
}): LineageRef[] | null {
  const pinned = readLineage(row.lineageJson);
  if (row.lineageJson != null && !pinned || row.source === "socrates_generated" && !pinned?.length) return null;
  const deps: LineageRef[] = [...(pinned ?? [])];
  if (row.linkedArtifactVersionId) deps.push({ kind: "artifact", id: row.linkedArtifactVersionId });
  for (const [kind, values] of [["document_section", row.linkedDocumentSectionIdsJson], ["brain_node", row.linkedBrainNodeIdsJson],
    ["project_context", row.linkedContextEntryIdsJson]] as const) {
    if (!Array.isArray(values) || values.some(id => typeof id !== "string")) return null;
    for (const id of values) deps.push({ kind, id });
  }
  return deps;
}

// Resolve the subject separately from the reader. Assigned roles can outlive
// a workspace downgrade, and a paused project has no current approvers.
export async function currentTeamMembers(db: Db, projectId: string, filter?: { ids: string[]; orgId: string }) {
  const members = await db.projectMember.findMany({
    where: { projectId, isActive: true, ...(filter && { id: { in: filter.ids } }) },
    select: { id: true, userId: true, isActive: true, projectRole: true, roleInProject: true,
      user: { select: { displayName: true } } },
    orderBy: { joinedAt: "asc" }
  });
  if (!members.length) return [];
  const grants = await effectiveProjectGrants(db, projectId);
  return members.flatMap(member => {
    const grant = matchingGrant(member, grants);
    if (!grant || (filter && grant.orgId !== filter.orgId)) return [];
    return [{ ...member, canApproveTruthChanges: grant.canApproveTruthChanges }];
  });
}

// Use the same identity for a retrieved team excerpt and its later authorization.
// The grant can change without changing the member's role, name or timestamp.
export function memberEvidenceDigest(row: {
  id: string; projectRole: string; roleInProject: string | null; canApproveTruthChanges: boolean;
  user: { displayName: string };
}) {
  const { id, projectRole, roleInProject, canApproveTruthChanges } = row;
  return digest({ id, projectRole, roleInProject, canApproveTruthChanges, user: { displayName: row.user.displayName } });
}

export function unavailableEvidence() {
  return new AppError(409, "The source material or your permissions changed. Refresh and try again.", "source_access_changed");
}

export async function assertProposalLineage(db: Db, projectId: string, actorUserId: string, proposal: Witness) {
  const [permitted] = await authorizeLineage(db, projectId, actorUserId, [proposalLineage(projectId, proposal)]);
  if (!permitted) throw unavailableEvidence();
}

async function scopeFor(db: Db, projectId: string, actorUserId: string | null, sharedDocumentRead: boolean) {
  if (actorUserId === null) {
    const project = await db.project.findUnique({ where: { id: projectId, status: { not: "archived" } }, select: { orgId: true } });
    return project && { projectId, actorUserId, orgId: project.orgId, client: false };
  }
  const auth = currentAuthenticatedRequest();
  if (auth && (auth.userId !== actorUserId ||
      (auth.accessExpiresAt !== undefined && auth.accessExpiresAt * 1000 <= Date.now()))) return null;
  const member = await db.projectMember.findFirst({
    where: { projectId, userId: actorUserId, isActive: true, user: { isActive: true },
      project: { orgId: auth?.orgId, status: { not: "archived" },
        organization: { memberships: { some: {
        id: auth?.organizationMembershipId, userId: actorUserId, isActive: true,
        workspaceRoleDefault: { not: "client" }
      } } } } },
    select: { projectRole: true, project: { select: { orgId: true } } }
  });
  if (!member || (auth && member.projectRole === "client" && !sharedDocumentRead)) return null;
  if (auth?.sessionId && !(await db.refreshToken.findFirst({ where: {
    sessionId: auth.sessionId, userId: actorUserId, orgId: member.project.orgId, revokedAt: null,
    reuseDetectedAt: null, replacedAt: null, expiresAt: { gt: new Date() }
  }, select: { id: true } }))) return null;
  return { projectId, actorUserId, orgId: member.project.orgId, client: member.projectRole === "client" };
}
type ShareScope = { orgId: string; allowedDocumentIds: readonly string[] };
type Scope = NonNullable<Awaited<ReturnType<typeof scopeFor>>> & {
  sourcePackageInput?: boolean;
  share?: ShareScope;
  allowedMessageProviders?: ReadonlySet<string>;
};

// Look up a layer by type, never once per reference. No access result survives a request.
async function load(db: Db, scope: Scope, kind: string, ids: string[], nodes: Map<string, Node>) {
  const { projectId, actorUserId, orgId, client, share } = scope;
  // Token readers have no internal identity. A grant on the immediate
  // document never extends to a private dependency or a different document.
  if (share && !["document_version", "document_identity", "document_section", "document_chunk",
      "document_passage", "artifact", "brain_node", "project"].includes(kind)) return;
  const where = { projectId, id: { in: ids } };
  const add = (id: string, parents: Group = [], hash?: string, revision?: number) =>
    nodes.set(key({ kind, id }), { parents, hash, revision });
  const refs = (type: string, id?: string | null) => id ? [{ kind: type, id }] : [];
  if (kind === "document_passage") {
    const rows = await db.documentSection.findMany({ where,
      select: { id: true, documentVersionId: true, parseRevision: true, anchorId: true, normalizedText: true } });
    for (const row of rows) add(row.id, [{ kind: "document_section", id: row.id,
      hash: row.documentVersionId, revision: row.parseRevision }], digest(row), row.parseRevision);
    return;
  }
  if (kind === "document_section" || kind === "document_chunk") {
    const select = { id: true, documentVersionId: true, parseRevision: true };
    const rows = kind === "document_section" ? await db.documentSection.findMany({ where, select })
      : await db.documentChunk.findMany({ where, select });
    for (const row of rows) add(row.id, [{ kind: "document_version", id: row.documentVersionId,
      revision: row.parseRevision }], row.documentVersionId, row.parseRevision);
    return;
  }
  if (kind === "document_identity") {
    const rows = await db.document.findMany({
      where: { ...where, archivedAt: null, ...(client ? { visibility: "shared_with_client" as const } : {}),
        ...(share?.allowedDocumentIds.length ? { AND: { id: { in: [...share.allowedDocumentIds] } } } : {}) },
      select: { id: true, title: true, currentVersionId: true }
    });
    for (const row of rows) if (row.currentVersionId && ids.includes(row.id))
      add(row.id, refs("document_version", row.currentVersionId), digest(row));
    return;
  }
  if (kind === "document_version") {
    if (!share && await directVersionPage(db, scope, ids, nodes)) return;
    const rows = await db.documentVersion.findMany({
      where: { ...where, status: { in: ["ready", "partial"] }, document: {
        projectId, archivedAt: null, ...(client ? { visibility: "shared_with_client" as const } : {}),
        ...(share?.allowedDocumentIds.length ? { id: { in: [...share.allowedDocumentIds] } } : {})
      } },
      select: { id: true, ...(share ? { documentId: true } : {}), checksumSha256: true, sourceLabel: true, lineageJson: true, parseRevision: true,
        document: { select: { currentVersionId: true } } }
    });
    const current = rows.filter(row => row.document.currentVersionId === row.id)
      .map(row => ({ documentVersionId: row.id, documentVersion: row }));
    for (const { documentVersion: row } of await authorizeDocumentEvidence(db, projectId, current)) {
      const deps = row.sourceLabel === "generated_by_socrates" || row.lineageJson != null ?
        readLineage(row.lineageJson) : [];
      if (row.sourceLabel === "generated_by_socrates" && !deps?.some(r =>
        r.kind === "project" && r.id === projectId && !!r.hash)) continue;
      if (deps?.some(r => r.kind === "socrates_message") ||
          (share && row.lineageJson != null && (!deps?.length || deps.some(ref => !ref.hash)))) continue;
      add(row.id, deps, row.checksumSha256, row.parseRevision);
    }
    return;
  }
  if (kind === "socrates_message") {
    if (!actorUserId || client) return;
    const rows = await db.socratesMessage.findMany({ where: { id: where.id, session: { projectId, userId: actorUserId } },
      select: { id: true, role: true, content: true, answerPayloadJson: true, responseStatus: true } });
    for (const row of rows) {
      const parents = row.role === "user" && !row.answerPayloadJson ? [] :
        row.role === "assistant" ? readAnswerLineage(row.answerPayloadJson) : readLineage(row.answerPayloadJson);
      // Suggested actions are written after the answer has sealed each action.
      // Preserve the initial empty list in the identity to avoid a dependency
      // cycle. Content, evidence, prompts and all other fields remain bound.
      const payload = row.answerPayloadJson;
      const identity = row.role === "assistant" && record(payload) && Array.isArray(payload.suggested_actions)
        ? { ...payload, suggested_actions: [] } : payload;
      add(row.id, parents, digest([row.content, identity]));
    }
    return;
  }
  if (client && kind !== "artifact" && !(share && (kind === "project" || kind === "brain_node"))) return;
  switch (kind) {
    case "project":
      if (ids.includes(projectId)) {
        const project = await db.project.findFirst({ where: { id: projectId, orgId },
          select: { name: true, description: true } });
        if (project) add(projectId, [], digest(project));
      }
      break;
    case "message": {
      const rows = await db.communicationMessage.findMany({ where: {
        ...where, ...readableCommunicationWhere(projectId)
      }, select: { id: true, bodyHash: true, ...readableCommunicationSelect } });
      // A restricted export cannot recover a disabled message by following
      // a pack, Brain, revision or saved file instead of a direct citation.
      for (const row of rows) if (canReadCommunicationMessage(row) &&
          (!scope.allowedMessageProviders || scope.allowedMessageProviders.has(row.provider))) add(row.id, [], row.bodyHash);
      break;
    }
    case "thread":
      for (const row of await db.communicationThread.findMany({ where, select: { id: true, connectorId: true,
        messages: { select: { id: true, connectorId: true }, orderBy: { id: "asc" }, take: limit + 1 } } })) {
        if (row.messages.length && row.messages.every(m => m.connectorId === row.connectorId))
          add(row.id, row.messages.map(m => ({ kind: "message", id: m.id })), digest(row.messages));
      }
      break;
    case "change_proposal":
      for (const row of await db.specChangeProposal.findMany({ where, select: {
        ...proposalIdentity, links: {
          select: { linkType: true, linkRefId: true, relationship: true, projectId: true }, orderBy: { id: "asc" }
        }
      } })) {
        const node: Node = { parents: proposalLineage(projectId, row), hash: proposalDigest(row, row.links) };
        if (hasRecordedApproval(row)) {
          const wording = proposalEvidenceText(row);
          if (wording) node.projection = { title: row.title, body: wording };
          const body = wording?.trim() ?? null;
          const next = row.newUnderstandingJson;
          const formerPrompt = record(next) && ["content", "text", "requirement", "decision"]
            .some(key => typeof next[key] === "string" && next[key].trim() === body);
          node.approval = { body, summary: row.summary?.trim(), formerPrompt };
        }
        nodes.set(key({ kind, id: row.id }), node);
      }
      break;
    case "proposal_decision": {
      const insight = { id: true, projectId: true, generatedProposalId: true, summary: true, decisionStatement: true } as const;
      const rows = await db.decisionRecord.findMany({ where, select: {
        ...nestedDecision,
        proposals: { select: { ...proposalIdentity, projectId: true, links: {
          select: { linkType: true, linkRefId: true, projectId: true }
        } } },
        generatedFromMessageInsights: { select: insight },
        generatedFromThreadInsights: { select: insight }
      } });
      for (const row of rows) {
        const hash = selectedDigest(row, nestedDecision);
        if (hasRecordedApproval(row)) {
          add(row.id, refs("decision_record", row.id), hash);
          continue;
        }
        if (row.status !== "open" && row.status !== "rejected") continue;
        const origins = new Map(row.proposals.map(p => [p.id, p]));
        const inputs = row.proposals.map(p => p.projectId === projectId ? proposalInputs(projectId, p) : null);
        if (!inputs.length || inputs.some(group => !group)) continue;
        const insights = [
          ...row.generatedFromMessageInsights.map(value => ({ kind: "message_insight", value })),
          ...row.generatedFromThreadInsights.map(value => ({ kind: "thread_insight", value }))
        ];
        // The converter was historically allowed to reuse an OPEN record by
        // substring. Require the actual authoring insight and every shared
        // proposal's pins, even when the requested proposal is still readable.
        if (!insights.some(({ value }) => value.summary.slice(0, 180) === row.title &&
            (value.decisionStatement ?? value.summary) === row.statement)) continue;
        if (!insights.every(({ kind, value }) => {
          const origin = value.generatedProposalId && origins.get(value.generatedProposalId);
          return origin && value.projectId === projectId && readLineage(origin.lineageJson)?.some(pin =>
            pin.kind === kind && pin.id === value.id && pin.hash);
        })) continue;
        add(row.id, inputs.flatMap(group => group ?? []), hash);
      }
      break;
    }
    case "decision_record":
      for (const row of await db.decisionRecord.findMany({ where, select: {
        id: true, acceptedBy: true, acceptedAt: true, status: true, statement: true, title: true
      } })) if (hasRecordedApproval(row)) {
        nodes.set(key({ kind, id: row.id }), { parents: [], hash: digest(row),
          projection: { title: row.title, body: row.statement } });
      }
      break;
    case "brain_node":
      for (const row of await db.brainNode.findMany({ where, select: { id: true, artifactVersionId: true, title: true, summary: true, status: true,
        sectionLinks: { orderBy: { id: "asc" }, select: { projectId: true, artifactVersionId: true, documentSectionId: true } } } })) {
        if ((!share || row.sectionLinks.length > 0) &&
            row.sectionLinks.every(l => l.projectId === projectId && l.artifactVersionId === row.artifactVersionId))
          add(row.id, [...refs("artifact", row.artifactVersionId), ...row.sectionLinks.flatMap(l => refs("document_section", l.documentSectionId))], digest(row));
      }
      break;
    case "artifact":
      // Saved research can have a transitive dependency on the very Brain
      // generation it would replace. It remains readable on its own terms,
      // but cannot serve as a primary input to the next source package.
      for (const row of await db.artifactVersion.findMany({ where: {
        ...where, ...(scope.sourcePackageInput ? {
          artifactType: { notIn: ["source_package", "clarified_brief", "brain_graph", "product_brain"] }
        } : {})
      }, select: {
        id: true, payloadJson: true, status: true, artifactType: true, acceptedAt: true
      } })) {
        const parents = row.artifactType === "product_brain" ? readBrainLineage(row.payloadJson) : readLineage(row.payloadJson);
        if (share && (row.status !== "accepted" || !row.acceptedAt ||
            !["source_package", "clarified_brief", "brain_graph", "product_brain"].includes(row.artifactType) ||
            !parents?.length || parents.some(ref => !ref.hash) ||
            !parents.some(ref => ref.kind === "document_version" && ref.revision !== undefined))) continue;
        if (row.status === "accepted") add(row.id, parents, digest(row.payloadJson));
        else if (!scope.sourcePackageInput && row.status === "superseded" && row.acceptedAt &&
            ["source_package", "clarified_brief", "brain_graph", "product_brain", "live_doc"].includes(row.artifactType)) {
          if (parents?.length) nodes.set(key({ kind, id: row.id }), {
            parents, hash: digest(row.payloadJson), historicalOnly: true
          });
        }
      }
      break;
    case "revision":
      for (const row of await db.liveDocSectionRevision.findMany({ where, select: {
        ...revisionIdentity, draft: { select: { projectId: true, sectionKey: true } },
        proposal: { select: { id: true, projectId: true, status: true, acceptedAt: true, acceptedBy: true,
          impactSummaryJson: true, newUnderstandingJson: true, oldUnderstandingJson: true,
          links: { select: { linkType: true, linkRefId: true, projectId: true } } } }
      } })) {
        const legacy = legacyApprovalPin(row);
        if (!legacy && !(row.eventType === "proposal_accepted" ? reviewedReplacement(row) : validRevisionBody(row))) continue;
        if (row.draftId && (row.draft?.projectId !== projectId || row.draft.sectionKey !== row.sectionKey)) continue;
        if (row.documentSectionId && row.sectionKey !== "doc:" + row.documentSectionId) continue;
        const binding = [...refs("artifact", row.artifactVersionId), ...refs("document_version", row.sourceDocumentVersionId),
          ...refs("document_section", row.documentSectionId)];
        // A newer draft may now belong to a completely different set of
        // sources. It cannot vouch for either side of this historical edit.
        const pins = readLineage(row.lineageJson);
        if (!pins?.length || pins.some(p => p.kind === "socrates_message") ||
            binding.some(ref => !pins.some(p => p.kind === ref.kind && p.id === ref.id && p.hash))) continue;
        const deps = [...pins, ...refs("change_proposal", row.proposalId)];
        if (row.eventType === "proposal_accepted") approvedInputs.add(deps);
        nodes.set(key({ kind, id: row.id }), { parents: deps, hash: revisionRef(row).hash, legacy });
      }
      break;
    case "research":
      for (const row of await db.deepResearchRun.findMany({ where: { ...where, orgId, status: "completed" },
        select: { id: true, resultsJson: true } })) {
        const deps = readLineage(row.resultsJson);
        if (deps?.some(r => r.kind === "project" && r.id === projectId && r.hash)) add(row.id, deps, digest(row.resultsJson));
      }
      break;
    case "project_context":
      for (const row of await db.projectContextEntry.findMany({ where: { ...where, orgId, status: "active", deletedAt: null },
        select: { id: true, bodyHash: true, source: true, deepResearchRunId: true, lineageJson: true } })) {
        const deps = contextLineage(row);
        if (deps) add(row.id, deps, row.bodyHash);
      }
      break;
    case "github_evidence": {
      const active = { orgId, status: "active" as const, archivedAt: null };
      const rows = await db.gitHubEngineeringEvidence.findMany({ where: { ...where, orgId, evidenceStatus: "active",
        installation: { ...active, suspendedAt: null }, repository: active, repositoryLink: { ...active, projectId }
      }, select: { id: true, installationId: true, repositoryId: true, updatedAt: true,
        repository: { select: { installationId: true } }, repositoryLink: { select: { installationId: true, repositoryId: true } } } });
      for (const row of rows) if (row.repository.installationId === row.installationId &&
          row.repositoryLink.installationId === row.installationId && row.repositoryLink.repositoryId === row.repositoryId)
        add(row.id, [], digest(row));
      break;
    }
    case "diagram":
      for (const row of await db.projectDiagram.findMany({ where: { ...where, orgId, deletedAt: null, status: "active" },
        select: { id: true, source: true, lineageJson: true, linkedArtifactVersionId: true, linkedDocumentSectionIdsJson: true,
          linkedBrainNodeIdsJson: true, linkedContextEntryIdsJson: true, updatedAt: true } })) {
        add(row.id, diagramLineage(row), digest(row));
      }
      break;
    case "coding_requirement":
      for (const row of await db.projectCodingRequirements.findMany({ where: { ...where, orgId,
        artifactVersion: { projectId, artifactType: "engineering_requirements", status: "accepted" } },
        select: { id: true, artifactVersionId: true, mermaidDiagramId: true, updatedAt: true } }))
        add(row.id, [...refs("artifact", row.artifactVersionId), ...refs("diagram", row.mermaidDiagramId)], digest(row));
      break;
    case "dashboard":
      for (const row of await db.dashboardSnapshot.findMany({ where: { ...where, orgId, scope: "project" },
        select: { id: true, computedAt: true, payloadJson: true } })) {
        if (parseDashboardEvidence(projectId, row.payloadJson)) add(row.id, readLineage(row.payloadJson), digest(row));
      }
      break;
    case "thread_subject":
      for (const row of await db.communicationThread.findMany({ where, select: {
        id: true, subject: true, connectorId: true, provider: true
      } })) add(row.id, [], digest(row));
      break;
    case "message_insight":
    case "thread_insight": {
      const select = { id: true, threadId: true, provider: true, connectorId: true, summary: true, evidenceJson: true,
        affectedRefsJson: true, insightType: true, thread: { select: { projectId: true, connectorId: true, provider: true } } } as const;
      const rows = kind === "message_insight"
        ? await db.messageInsight.findMany({ where, select: { ...select, messageId: true, bodyHash: true } })
        : await db.threadInsight.findMany({ where, select: { ...select, sourceMessageIdsJson: true } });
      for (const row of rows) {
        const deps = readLineage(row.evidenceJson);
        if (!deps || row.thread.projectId !== projectId || row.thread.connectorId !== row.connectorId ||
            row.thread.provider !== row.provider ||
            !deps.some(d => d.kind === "thread_subject" && d.id === row.threadId && d.hash)) continue;
        const ids = "messageId" in row ? [row.messageId] : row.sourceMessageIdsJson;
        if (!Array.isArray(ids) || !ids.length || !ids.every(id => deps.some(d => d.kind === "message" && d.id === id &&
            d.hash && (!("messageId" in row) || d.hash === row.bodyHash)))) continue;
        add(row.id, deps, digest(row));
      }
      break;
    }
    case "drive_file": {
      const rows = await db.projectDriveFile.findMany({ where: { ...where, orgId, trashed: false,
        connection: { orgId, projectId, provider: "google_drive" }
      }, select: { trashed: true, connection: { select: driveConnectionSelect }, id: true, driveFileId: true, connectionId: true, parentsJson: true, metadataJson: true,
        documentId: true, documentVersionId: true, documentVersion: { select: { documentId: true } }, updatedAt: true } });
      const roots = rows.length ? await db.projectDriveSyncRoot.findMany({ where: { orgId, projectId, selected: true,
        connectionId: { in: [...new Set(rows.map(r => r.connectionId))] }, rootType: { in: ["folder", "selected_file"] } },
        select: { id: true, connectionId: true, googleFileId: true, rootType: true } }) : [];
      for (const row of rows) {
        if (row.documentId && row.documentVersion?.documentId !== row.documentId) continue;
        if (!canReadDriveFile(projectId, row, roots)) continue;
        const { connection: _grant, trashed: _deleted, ...identity } = row;
        add(row.id, refs("document_version", row.documentVersionId), digest(identity));
      }
      break;
    }
    case "drive_sync":
      for (const row of await db.projectDriveSyncRun.findMany({ where: { ...where, orgId,
        connection: { orgId, projectId, provider: "google_drive", status: { in: ["connected", "syncing"] },
          syncRoots: { some: { projectId, orgId, selected: true, rootType: { in: ["folder", "selected_file"] } } } }
      }, select: { id: true, connectionId: true, updatedAt: true } })) add(row.id, [], digest(row));
      break;
    case "notion_resource":
      for (const row of await db.projectNotionResource.findMany({ where: { ...where, orgId,
        connector: { projectId, provider: "notion", status: { in: ["connected", "syncing"] } },
        indexStatus: { in: ["pending", "parsing", "ready", "partial", "indexed"] }
      }, select: { id: true, documentVersionId: true, documentId: true, updatedAt: true,
        documentVersion: { select: { documentId: true } } } })) {
        if (row.documentVersionId && row.documentId && row.documentVersion?.documentId === row.documentId)
          add(row.id, refs("document_version", row.documentVersionId), digest(row));
      }
      break;
    case "agent_file_set":
      for (const row of await db.agentMarkdownFileSet.findMany({
        where: { ...where, orgId, status: "active", archivedAt: null, visibility: "internal", redactionMode: "internal" },
        select: fileSetStatusSelect
      })) add(row.id, fileSetStatusParents(row), digest(row));
      break;
    case "agent_pack": {
      const packs = await db.agentContextPack.findMany({ where: { ...where, orgId, status: "active",
        deletedAt: null, archivedAt: null, visibility: "internal" }, select: { id: true, generatedAt: true,
        warningsJson: true, limitationsJson: true, bodyMarkdown: true, sectionsJson: true, sourceCount: true, sources: {
          orderBy: { id: "asc" }, select: { id: true, projectId: true, orgId: true, sourceRefId: true, sourceRefType: true,
            title: true, excerpt: true, evidenceStatus: true, provider: true }
        } } });
      // Earlier packs could pin the correct proposal row but display its
      // description as the accepted wording. Recheck that projection even
      // on indirect reads, preserving the original digest for valid packs.
      const ids = new Set(packs.flatMap(pack => pack.sources.flatMap(source =>
        source.sourceRefType === "change_proposal" ? [source.sourceRefId] : [])));
      const proposals = new Map((ids.size ? await db.specChangeProposal.findMany({
        where: { projectId, id: { in: [...ids] } }, select: proposalIdentity
      }) : []).map(proposal => [proposal.id, proposal]));
      for (const row of packs) {
        if (!safePackDiagnostics(row)) continue;
        if (!row.sources.every(source => {
          if (scope.allowedMessageProviders && source.provider && !scope.allowedMessageProviders.has(source.provider)) return false;
          if (source.sourceRefType !== "change_proposal") return true;
          const proposal = proposals.get(source.sourceRefId);
          if (!proposal || source.title !== proposal.title ||
              source.excerpt !== proposalEvidenceText(proposal)?.slice(0, 2000)) return false;
          return hasRecordedApproval(proposal) ? source.evidenceStatus === "accepted_change" :
            ["needs_review", "detected"].includes(proposal.status) && source.evidenceStatus === "pending_suggestion";
        })) continue;
        const { warningsJson: _warnings, limitationsJson: _limits, sources, ...pack } = row;
        const identity = { ...pack, sources: sources.map(({ title, excerpt, evidenceStatus, provider, ...ref }) => ref) };
        const parents = readLineage(row.sectionsJson);
        if (row.sources.length === row.sourceCount && row.sources.every(s => s.orgId === orgId && s.projectId === projectId)
            && coversAgentSources(parents, row.sources)) {
          nodes.set(key({ kind, id: row.id }), { parents, hash: digest(identity),
            reviewBinding: () => packReviewBinding(projectId, row) });
        }
      }
      break;
    }
    case "agent_run": {
      // The receipt binds the complete run, including fields omitted from
      // the public lineage pin. A historical flag alone cannot confer credit
      // through an answer, an engineering item, a review or a saved file.
      const runs = await db.agentRun.findMany({ where: { ...where, orgId, deletedAt: null, archivedAt: null,
        visibility: "internal", status: { notIn: ["archived", "deleted"] } } });
      const verified = new Set(await provenRunApprovals(db, orgId, projectId, runs));
      for (const row of runs) {
        const parents = row.contextPackId ? readLineage(row.exportRefJson) : [];
        if (!row.contextPackId || parents?.some(p => p.kind === "agent_pack" && p.id === row.contextPackId && p.hash))
          nodes.set(key({kind, id: row.id}), { parents, hash: selectedDigest(row, runIdentity),
            reviewBinding: () => digest(row),
            unprovenReview: claimsApproval(row) && !verified.has(row) });
      }
      break;
    }
    case "agent_review":
      for (const row of await db.agentQualityReview.findMany({ where: { ...where, orgId, deletedAt: null, archivedAt: null },
        select: reviewIdentity })) {
        const metadata = row.fallbackMetadataJson;
        const parents = readLineage(metadata);
        const linked = [...refs("agent_pack", row.contextPackId), ...refs("agent_run", row.agentRunId)];
        // Historical status pins omitted fullOutput. They cannot prove which
        // private run text a review consumed, even if timestamps still match.
        if (!record(metadata) || !parents || !linked.length ||
            !linked.every(link => parents.some(p => key(p) === key(link) && p.hash)) ||
            ("reviewBinding" in metadata && !row.contextPackId) || ("runBinding" in metadata) !== Boolean(row.agentRunId)) continue;
        const observed = parents.map(pin => {
          if (pin.kind === "agent_pack" && pin.id === row.contextPackId && "reviewBinding" in metadata)
            return observedReviewInput(pin, metadata.reviewBinding);
          if (pin.kind === "agent_run" && pin.id === row.agentRunId && "runBinding" in metadata)
            return observedReviewInput(pin, metadata.runBinding);
          return pin;
        });
        add(row.id, observed, selectedDigest(row, reviewIdentity));
      }
      break;
    case "agent_file": {
      const versions = await db.agentMarkdownFileVersion.findMany({ where: { ...where, orgId, status: "generated",
        fileSet: { projectId, orgId, status: "active", archivedAt: null, visibility: "internal", redactionMode: "internal" },
        file: { projectId, orgId, archivedAt: null } },
        select: { id: true, fileId: true, fileSetId: true, contentHash: true, sourceRefsJson: true,
          contentMarkdown: true, file: { select: { fileSetId: true, fileKind: true } } } });
      for (const row of versions) {
        const parents = readLineage(row.sourceRefsJson);
        // Keep previously valid downstream hashes stable.
        const { id, fileId, fileSetId, contentHash, sourceRefsJson } = row;
        if (parents && record(sourceRefsJson) && Array.isArray(sourceRefsJson.sources) &&
            coversAgentSources(parents, sourceRefsJson.sources)) {
          const fileText = observedFileText(row, sourceRefsJson.sources, parents);
          if (fileText) nodes.set(key({ kind, id }), {
            parents, fileText, hash: digest({ id, fileId, fileSetId, contentHash, sourceRefsJson })
          });
        }
      }
      break;
    }
    case "agent_sync":
    case "agent_quality":
    case "agent_drift": {
      const scope = { ...where, orgId, fileSet: {
        projectId, orgId, archivedAt: null, status: "active" as const, visibility: "internal" as const, redactionMode: "internal"
      } };
      const rows = kind === "agent_sync" ? await db.agentMarkdownSyncRun.findMany({ where: scope })
        : kind === "agent_quality" ? await db.agentMarkdownFileQualityReport.findMany({ where: scope })
        : await db.agentMarkdownFileDriftReport.findMany({ where: scope });
      for (const row of rows) {
        const payload = "summaryJson" in row ? row.summaryJson : "readinessJson" in row ? row.readinessJson : row.citationsJson;
        const parents = readLineage(payload);
        if (!parents?.some(p => p.kind === "project" && p.id === projectId && p.hash)) continue;
        if ("mode" in row && (row.mode === "quality" || row.mode === "drift") &&
            (!record(payload) || !parents.some(p => p.kind === "agent_" + row.mode && p.id === payload.reportId && p.hash))) continue;
        add(row.id, parents, digest(row));
      }
      break;
    }
    case "project_event": {
      const events = await db.projectEvent.findMany({ where: { ...where, orgId },
        select: { id: true, updatedAt: true, linkedRefType: true, linkedRefId: true, lineageJson: true, source: true,
          providerCalendarId:true,externalCalendarRef:true } });
      const connectionIds = events.flatMap(row => {
        const binding = row.source === "imported" && readCalendarBinding(row.lineageJson);
        return binding ? [binding.connectionId] : [];
      });
      const connections = connectionIds.length ? await db.projectCalendarConnection.findMany({
        where:{projectId,orgId,id:{in:[...new Set(connectionIds)]},status:{in:["connected","syncing"]},credentialsRef:{not:null}},
        select:{id:true,provider:true,createdBy:true,accountLabel:true,configJson:true}
      }) : [];
      const calendars = new Map(connections.map(c=>[c.id,c]));
      for (const {providerCalendarId,externalCalendarRef,...row} of events) {
        if (row.source === "imported") {
          const binding = readCalendarBinding(row.lineageJson);
          const connection = binding && calendars.get(binding.connectionId);
          if (!binding || !connection || !providerCalendarId || binding.calendarId!==providerCalendarId || !externalCalendarRef ||
              calendarBinding(connection,providerCalendarId,externalCalendarRef)?.hash!==binding.hash) continue;
        } else if (providerCalendarId || externalCalendarRef) continue;
        const pinned = row.lineageJson == null ? [] : readLineage(row.lineageJson);
        if (!pinned || row.source === "generated" && !pinned.length) continue;
        if (row.linkedRefType === "suggestion" || row.linkedRefType === "socrates_action") {
          if (pinned.length) add(row.id, pinned, digest(row));
        } else if (!row.linkedRefType && !row.linkedRefId || row.source === "manual" && /^manual_[a-z_]+_reference$/.test(row.linkedRefType ?? "")) add(row.id, pinned, digest(row));
        else if (row.linkedRefType && row.linkedRefId)
          add(row.id, [...pinned, ...refs(row.linkedRefType, row.linkedRefId)], digest(row));
      }
      break;
    }
    case "engineering_evidence": {
      // Registry projections are copies. Resolve the actual source using both
      // its project and provider identity, including mutable provider status.
      const rows = await db.engineeringEvidenceItem.findMany({ where: { ...where, orgId, archivedAt: null }, select: {
        id: true, provider: true, sourceType: true, sourceSubType: true, metadataJson: true, providerRawId: true,
        repositoryLinkId: true, repositoryOwner: true, repositoryName: true, sha: true, status: true, updatedAt: true
      } });
      const providerId = (metadata: unknown) => record(metadata) && typeof metadata.githubEvidenceId === "string"
        ? metadata.githubEvidenceId : null;
      const githubIds = rows.flatMap(row => {
        const id = row.provider === "github" && providerId(row.metadataJson);
        return id ? [id] : [];
      });
      const raw = githubIds.length ? await db.gitHubEngineeringEvidence.findMany({
        where: { projectId, orgId, id: { in: githubIds }, evidenceStatus: "active" },
        select: {id:true, providerId:true, repositoryLinkId:true, repositoryOwner:true, repositoryName:true,
          sha:true, status:true, updatedAt:true}
      }) : [];
      const github = new Map(raw.map(item => [item.id, item]));
      for (const row of rows) {
        const stored = record(row.metadataJson) && "__lineage" in row.metadataJson;
        const manifest = stored ? readLineage(row.metadataJson) : null;
        const attach = (kind:string, id:string, requirePin = false) => {
          if (stored || requirePin) {
            if (manifest?.some(ref => ref.kind === kind && ref.id === id && ref.hash))
              add(row.id, manifest, digest(row));
          } else add(row.id, refs(kind,id), digest(row));
        };
        if (row.provider === "github" && row.sourceType === "github") {
          const original = github.get(providerId(row.metadataJson) ?? "");
          if (original && row.providerRawId === original.providerId && row.repositoryLinkId === original.repositoryLinkId &&
              row.repositoryOwner === original.repositoryOwner && row.repositoryName === original.repositoryName &&
              row.sha === original.sha && row.status === (original.status ?? "active") && original.updatedAt <= row.updatedAt)
            attach("github_evidence",original.id);
        } else if (row.provider === "orchestra" && row.sourceType === "agent_activity" && row.providerRawId)
          attach("agent_run", row.providerRawId, true);
        else if (row.provider === "orchestra" && row.sourceType === "route_registry") add(row.id, [], digest(row));
        else if (row.provider === "manual" && row.sourceType === "manual_registry" && row.providerRawId)
          attach("manual_evidence", row.providerRawId);
      }
      break;
    }
    case "manual_evidence":
      for (const row of await db.engineeringEvidenceManualEntry.findMany({
        where: { ...where, orgId, archivedAt: null }, select: { id: true, updatedAt: true }
      })) add(row.id, [], digest(row));
      break;
    case "fde_finding": {
      const rows = await db.fdeReadinessFinding.findMany({ where: { ...where, orgId, archivedAt: null, dismissedAt: null },
        select: findingIdentity });
      for (const row of rows) {
        const ids = row.evidenceIdsJson;
        const parents = readLineage(row.metadataJson);
        const covered = new Set(parents?.filter(r=>r.kind==="engineering_evidence" && r.hash).map(r=>r.id));
        if (parents && Array.isArray(ids) && ids.length > 0 && ids.length <= limit &&
            ids.every(id => typeof id === "string" && covered.has(id))) add(row.id, parents, selectedDigest(row, findingIdentity));
      }
      break;
    }
    case "fde_trace":
      for (const row of await db.fdeRationaleTrace.findMany({where:{...where,orgId,archivedAt:null},
        select:{id:true,updatedAt:true,metadataJson:true,hops:{orderBy:{hopOrder:"asc"},
          select:{projectId:true,traceId:true,hopOrder:true,sourceType:true,sourceRef:true}}}})) {
        const parents = readLineage(row.metadataJson);
        if (!parents?.some(p=>p.kind==="project" && p.id===projectId && p.hash) ||
            !record(row.metadataJson) || row.metadataJson.hopCount !== row.hops.length || row.hops.length > 12) continue;
        if (row.hops.every((hop,index) => hop.projectId === projectId && hop.traceId === row.id && hop.hopOrder === index+1 &&
            parents.some(p=>p.kind===(hop.sourceType==="decision_record"?"decision_record":"engineering_evidence") &&
              p.id===hop.sourceRef && p.hash))) add(row.id,parents,digest(row));
      }
      break;
    case "fde_link":
      for (const row of await db.fdeDecisionEngineeringLink.findMany({where:{...where,orgId,archivedAt:null},
        select:decisionLinkIdentity})) {
        const parents = readLineage(row.metadataJson);
        const ids = row.evidenceIdsJson;
        if (!parents?.some(p=>p.kind==="decision_record" && p.id===row.decisionId && p.hash) ||
            !Array.isArray(ids) || ids.length>limit) continue;
        const covered = new Set(parents.filter(p=>["engineering_evidence","github_evidence"].includes(p.kind) && p.hash).map(p=>p.id));
        if (ids.every(id=>typeof id==="string" && covered.has(id))) add(row.id,parents,decisionLinkRef(row).hash);
      }
      break;
    case "member":
      for (const row of await currentTeamMembers(db, projectId, { ids, orgId }))
        add(row.id, [], memberEvidenceDigest(row));
      break;
    case "responsibility":
      for (const row of await db.projectResponsibility.findMany({ where: { ...where, orgId },
        select: responsibilityIdentity })) {
        const deps = row.lineageJson == null ? [] : readLineage(row.lineageJson);
        if (deps && (row.source !== "socrates" || deps.length)) add(row.id, [...deps, ...refs("member", row.memberId)], responsibilityDigest(row));
      }
      break;
    case "subscription":
      for (const row of await db.projectSubscription.findMany({ where: { ...where, orgId },
        select: { id: true, updatedAt: true } })) add(row.id, [], digest(row));
      break;
    case "vscode":
      for (const row of await db.projectEditorConnector.findMany({ where: { ...where, orgId, connectorType: "vscode",
        revokedAt: null, status: "connected", OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        select: { id: true, userId: true, createdAt: true, tokenPrefix: true } })) add(row.id, [], digest(row));
      break;
  }
}

// Large publication manifests repeatedly resolve whole pages of current
// uploads. A single statement can prove a wholly direct page. Keep every
// other case on the ordinary graph resolver, including a mixed page with
// just one connector binding. No decision or result outlives this walk.
async function directVersionPage(db: Db, scope: Scope, ids: string[], nodes: Map<string, Node>) {
  if (ids.length < 128 || ids.length > documentPage || typeof db.$queryRaw !== "function" ||
      !ids.every(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) return false;
  const rows = await db.$queryRaw<{ id: string; revision: number; checksum: string }[]>`
    /* direct version page */
    SELECT v.id, v.parse_revision AS revision, v.checksum_sha256 AS checksum
    FROM public.document_versions v
    JOIN public.documents d ON d.id = v.document_id AND d.current_version_id = v.id AND d.project_id = v.project_id
    WHERE v.project_id = ${scope.projectId}::uuid AND v.id = ANY(${ids}::uuid[])
      AND v.status IN ('ready', 'partial') AND v.lineage_json IS NULL
      AND (v.source_label IS NULL OR v.source_label NOT IN ('google_drive','notion','generated_by_socrates'))
      AND d.archived_at IS NULL AND (NOT ${scope.client} OR d.visibility = 'shared_with_client')
      AND NOT EXISTS (SELECT 1 FROM public.project_drive_files f
        WHERE f.project_id = v.project_id AND f.document_version_id = v.id)
      AND NOT EXISTS (SELECT 1 FROM public.project_notion_resources r
        WHERE r.project_id = v.project_id AND r.document_version_id = v.id)
  `;
  if (rows.length !== ids.length) return false;
  const remaining = new Set(ids);
  for (const row of rows) if (!remaining.delete(row.id)) return false;
  if (remaining.size) return false;
  for (const { id, revision, checksum } of rows) {
    nodes.set("document_version:" + id, { hash: checksum, revision, parents: [] });
  }
  return true;
}

// In a broad chunk lookup, Prisma normally splits the chunk, version,
// owner and connector reads across five statements. Resolve both layers of
// a *wholly direct* set together. An ambiguous or missing row returns to
// the complete resolver. Never reuse results outside this graph walk.
async function directChunkNodes(db: Db, scope: Scope, ids: string[], nodes: Map<string, Node>) {
  if (ids.length < 8 || ids.length > 1024 || typeof db.$queryRaw !== "function" ||
      !ids.every(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) return false;
  const rows = await db.$queryRaw<{ id: string; version: string; revision: number; checksum: string }[]>`
    /* direct chunk graph */
    -- Bind the bounded ID set to its exact versions before the reciprocal
    -- current-document join. PostgreSQL can otherwise estimate a single
    -- current version and probe the chunk index once per *project* version.
    WITH requested AS MATERIALIZED (
      SELECT c.id, c.project_id, v.document_id, v.id AS version,
        v.parse_revision AS revision, v.checksum_sha256 AS checksum
      FROM public.document_chunks c
      JOIN public.document_versions v ON v.id = c.document_version_id AND v.project_id = c.project_id
        AND v.parse_revision = c.parse_revision
      WHERE c.project_id = ${scope.projectId}::uuid AND c.id = ANY(${ids}::uuid[])
        AND v.status IN ('ready', 'partial') AND v.lineage_json IS NULL
        AND (v.source_label IS NULL OR v.source_label NOT IN ('google_drive','notion','generated_by_socrates'))
    )
    SELECT q.id, q.version, q.revision, q.checksum FROM requested q
    JOIN public.documents d ON d.id = q.document_id AND d.current_version_id = q.version AND d.project_id = q.project_id
    WHERE d.archived_at IS NULL AND (NOT ${scope.client} OR d.visibility = 'shared_with_client')
      AND NOT EXISTS (SELECT 1 FROM public.project_drive_files f
        WHERE f.project_id = q.project_id AND f.document_version_id = q.version)
      AND NOT EXISTS (SELECT 1 FROM public.project_notion_resources r
        WHERE r.project_id = q.project_id AND r.document_version_id = q.version)
  `;
  if (rows.length !== ids.length) return false;
  for (const { id, version, revision, checksum } of rows) {
    nodes.set("document_chunk:" + id, { hash: version, revision, parents: [{ kind: "document_version", id: version, revision }] });
    nodes.set("document_version:" + version, { hash: checksum, revision, parents: [] });
  }
  return true;
}

async function resolve(db: Db, projectId: string, actorUserId: string | null, groups: readonly Group[],
  purpose: "current" | "source_package" | "pack_history" | "delivery_history" | "run_history" | "shared_document" = "current",
  reserve = 0, share?: ShareScope, allowedMessageProviders?: ReadonlySet<string>) {
  const sourcePackageInput = purpose === "source_package";
  const inspectHistory = purpose === "pack_history" || purpose === "delivery_history";
  const nodes = new Map<string, Node>();
  const scope: Scope | null = share ? { projectId, actorUserId: null, orgId: share.orgId, client: true, share }
    : await scopeFor(db, projectId, actorUserId, purpose === "shared_document");
  const denied = { nodes, allowed: groups.map(() => false), canPin: (_: LineageRef) => false };
  if (!scope) return denied;
  let pending = groups.flatMap(group => group?.filter(valid) ?? []);
  const visited = new Set<string>();
  let plain = false;
  let ordinary = 0;
  for (let layer = 0; pending.length && layer < 40; layer++) {
    const grouped = new Map<string, string[]>();
    const unseen: LineageRef[] = [];
    for (const ref of pending) {
      if (!valid(ref) || visited.has(key(ref))) continue;
      visited.add(key(ref));
      if (visited.size + reserve > manifestLimit) return denied;
      if (!pinnedDocument(ref) && ++ordinary + reserve > limit) return denied;
      const ids = grouped.get(ref.kind) ?? [];
      ids.push(ref.id);
      grouped.set(ref.kind, ids);
      unseen.push(ref);
    }
    await Promise.all(Array.from(grouped, async ([kind, ids]) => {
      if (layer === 0 && grouped.size === 1 && kind === "document_chunk" && actorUserId &&
          (purpose === "current" || purpose === "shared_document") && await directChunkNodes(db, scope, ids, nodes)) {
        plain = true;
        return;
      }
      // Still visit and count every parent. Only the database read is shared.
      if (plain && layer === 1 && kind === "document_version" &&
          ids.every(id => nodes.has("document_version:" + id))) return;
      const pageSize = kind === "document_version" ? documentPage : ids.length;
      for (let i = 0; i < ids.length; i += pageSize) {
        await load(db, { ...scope, sourcePackageInput, allowedMessageProviders }, kind, ids.slice(i, i + pageSize), nodes);
      }
    }));
    // A stored reference alone cannot classify a node as a leaf. Generated
    // documents, invalid pins and unknown rows consume the usual budget.
    for (const ref of unseen) {
      if (!pinnedDocument(ref)) continue;
      const node = nodes.get(key(ref));
      if (node?.parents?.length === 0 && node.hash === ref.hash && node.revision === ref.revision) continue;
      if (++ordinary + reserve > limit) return denied;
    }
    // The original groups remain intact for per-edge checks below. Queue
    // each unvisited identity once even if several artifacts share it.
    const next = new Map<string, LineageRef>();
    for (const ref of unseen) for (const parent of nodes.get(key(ref))?.parents ?? []) {
      const name = key(parent);
      if (visited.has(name) || next.has(name)) continue;
      if (visited.size + next.size + reserve >= manifestLimit) return denied;
      next.set(name, parent);
    }
    pending = [...next.values()];
  }
  type Access = { verified: Map<string, boolean>; versions?: Map<string, string> };
  const current: Access = { verified: new Map() };
  const scopes = new WeakMap<readonly LineageRef[], Access>();
  const history = (pins: readonly LineageRef[]): Access => {
    const existing = scopes.get(pins);
    if (existing) return existing;
    const scoped: Access = { verified: new Map(),
      versions: new Map(pins.flatMap(pin => pin.kind === "artifact" && pin.hash ? [[pin.id, pin.hash] as const] : [])) };
    scopes.set(pins, scoped);
    return scoped;
  };
  const inheritedProposals = new WeakMap<readonly LineageRef[], Set<string>>();
  const inherited = (group: Group | undefined, proposalId: string) => {
    if (!group) return false;
    let ids = inheritedProposals.get(group);
    if (!ids) {
      ids = new Set<string>();
      for (const pin of group) {
        if (!pin.hash) continue;
        for (const parent of nodes.get(key(pin))?.parents ?? []) {
          if (parent.kind === "change_proposal") ids.add(parent.id);
        }
      }
      inheritedProposals.set(group, ids);
    }
    return ids.has(proposalId);
  };
  const permits = (ref: LineageRef, depth: number, access: Access, siblings?: Group): boolean => {
    if (depth >= 40 || !valid(ref)) return false;
    const id = key(ref), node = nodes.get(id);
    if (!node?.parents || (ref.revision !== undefined && ref.revision !== node.revision)) return false;
    if (reviewObservations.has(ref) && (!node.reviewBinding || reviewObservations.get(ref) !== node.reviewBinding())) return false;
    if (node.unprovenReview && (purpose !== "run_history" || depth !== 0)) return false;
    if (node.legacy) {
      // A newly computed row hash or an ID by itself cannot vouch for a
      // receipt-free body. The original or remapped revision pin needs its
      // exact proposal in this same group, even after a cache hit elsewhere.
      const legacy = node.legacy;
      if (!ref.hash || (ref.hash !== legacy.hash && ref.hash !== node.hash) ||
          !siblings?.some(pin => pin.kind === "change_proposal" && pin.id === legacy.proposalId &&
            pin.hash && pin.hash === nodes.get(key(pin))?.hash)) return false;
    } else if (ref.hash !== undefined && ref.hash !== node.hash) return false;
    if (ref.kind === "change_proposal" || ref.kind === "decision_record") {
      const displayed = projectedText.get(ref);
      if (displayed && (node.projection?.title !== displayed.title || node.projection.body !== displayed.body)) return false;
    }
    // Check each edge before a shared node cache hit. A current answer
    // cannot confer its projection on a legacy answer to the same question.
    if (ref.answerWording !== undefined) {
      if (!ref.hash) return false;
      if (ref.answerWording === answerWording(ref, null)) {
        if (node.approval && !inherited(siblings, ref.id)) return false;
      } else if (!node.approval?.body || ref.answerWording !== answerWording(ref, node.approval.body)) return false;
    } else if (node.approval && legacyAnswerExcerpt.has(ref)) {
      const { body, summary, formerPrompt } = node.approval;
      if (!ref.hash || !body || (body !== summary && !(formerPrompt && legacyAnswerExcerpt.get(ref) === body))) return false;
    }
    // A prior publication is never eligible by itself. Its exact payload and
    // every input still have to match, including all current source grants.
    if (node.historicalOnly && (!node.hash || access.versions?.get(ref.id) !== node.hash)) return false;
    if (access.verified.has(id)) return access.verified.get(id)!;
    if (ref.kind === "agent_file" && !node.fileText?.(name => nodes.get(name)?.projection)) return false;
    access.verified.set(id, false);
    const next = approvedInputs.has(node.parents) ? history(node.parents) : access;
    const ok = node.parents.every(parent => permits(parent, depth + 1, next, node.parents));
    access.verified.set(id, ok);
    return ok;
  };
  // The seal duplicates transitive pins for portability. A reference that
  // was authorized only through an approved decision must remain behind
  // that decision. Its sealed manifest and digest still bind the input.
  const canPin = (ref: LineageRef) => permits(ref, 0, current);
  return { nodes, canPin, allowed: groups.map(group => {
    if (!group) return false;
    const access = inspectHistory || approvedInputs.has(group) ? history(group) : current;
    return group.every(ref => permits(ref, 0, access, group));
  }) };
}

// Detail and list inspection of a sealed historical pack only. Exports,
// execution, pending decisions and new retrieval still require current inputs.
export async function authorizePackHistory(db: Db, projectId: string, actorUserId: string, groups: readonly Group[],
  allowedMessageProviders?: ReadonlySet<string>) {
  return groups.length ? (await resolve(db, projectId, actorUserId, groups, "pack_history", 0, undefined, allowedMessageProviders)).allowed : [];
}

// Delivery labels these observations separately as unverified. Only an
// exact run may be inspected, never a derivative or a stored receipt.
export async function authorizeRunHistory(db: Db, projectId: string, actorUserId: string, refs: readonly LineageRef[]) {
  if (!actorUserId || !refs.length) return refs.map(() => false);
  const groups = refs.map(ref => ref.kind === "agent_run" && ref.hash ? [ref] : null);
  return (await resolve(db, projectId, actorUserId, groups, "run_history")).allowed;
}

// Delivery may inspect the exact acknowledgement of a human approval.
// Keep this separate from current retrieval and sealing. The original Brain,
// the proposal it pinned, and any stored receipt must still agree. Recheck
// the original inputs for both the viewer and the shared project.
export async function authorizeDeliveryHistory(db: Db, projectId: string, actorUserId: string, proposalId: string,
  brain: { id: string; artifactType: string; status: string; acceptedAt: Date | null; payloadJson: unknown },
  receipt?: readonly LineageRef[]) {
  if (!brain.acceptedAt || brain.artifactType !== "product_brain" || !["accepted", "superseded"].includes(brain.status)) return false;
  const inputs = readLineage(brain.payloadJson);
  const pins = inputs?.filter(pin => pin.kind === "change_proposal" && pin.id === proposalId);
  if (!inputs || pins?.length !== 1 || !pins[0].hash) return false;
  const original = { kind: "artifact", id: brain.id, hash: digest(brain.payloadJson) };
  if (receipt && (!receipt.some(pin => key(pin) === key(original) && pin.hash === original.hash) ||
      !receipt.some(pin => key(pin) === key(pins[0]) && pin.hash === pins[0].hash))) return false;
  const group = [...(receipt ?? [original]), ...inputs];
  const [viewer, shared] = await Promise.all([actorUserId, null].map(actor =>
    resolve(db, projectId, actor, [group], "delivery_history")));
  return viewer.allowed[0] && shared.allowed[0];
}

export async function authorizeLineage(db: Db, projectId: string, actorUserId: string, groups: readonly Group[],
  allowedMessageProviders?: ReadonlySet<string>) {
  if (!groups.length) return [];
  return (await resolve(db, projectId, actorUserId, groups, "current", 0, undefined, allowedMessageProviders)).allowed;
}

// The caller must verify the token, associated project and policy at
// delivery. This only authorizes sources within that exact document scope.
export async function authorizeClientShareLineage(db: Db, projectId: string, share: ShareScope, groups: readonly Group[]) {
  return groups.length ? (await resolve(db, projectId, null, groups, "current", 0, share)).allowed : [];
}

// Sparse search can rank documents explicitly shared with project clients.
// Keep the identity precheck and document roots separate from internal reads.
// Each document still has to resolve its complete, currently permitted graph.
export async function authorizeSharedDocumentRead(db: Db, projectId: string, actorUserId: string, groups: readonly Group[]) {
  if (!actorUserId || !groups.length) return groups.map(() => false);
  const roots = groups.map(group => group?.every(ref => valid(ref) && (
    ref.kind === "document_version" || ref.kind === "document_chunk" || ref.kind === "document_section"
  )) ? group : null);
  return (await resolve(db, projectId, actorUserId, roots, "shared_document")).allowed;
}

// Pin the transitive inputs used at generation, independently of the smaller
// set of citations displayed to a reader. Never accept a manifest from a client.
export async function sealLineage(db: Db, projectId: string, actorUserId: string, refs: readonly LineageRef[],
  allowedMessageProviders?: ReadonlySet<string>): Promise<Lineage> {
  return seal(db, projectId, actorUserId, refs, 0, allowedMessageProviders);
}

// For durable shared projections only. Never grant service jobs access to
// anyone's private conversation. Reader-facing APIs must check their actor.
export function sealProjectLineage(db: Db, projectId: string, refs: readonly LineageRef[]) {
  return seal(db, projectId, null, refs);
}
export async function authorizeProjectLineage(db: Db, projectId: string, groups: readonly Group[]) {
  return groups.length ? (await resolve(db, projectId, null, groups)).allowed : [];
}

export async function primarySourceRows<T>(db: Db, projectId: string, rows: T[], ref: (row: T) => LineageRef) {
  const eligible: T[] = [];
  for (let start = 0; start < rows.length; start += 256) {
    const page = rows.slice(start, start + 256);
    const { allowed } = await resolve(db, projectId, null, page.map(row => [ref(row)]), "source_package");
    eligible.push(...page.filter((_, i) => allowed[i]));
  }
  return eligible;
}

export function sealSourcePackageLineage(db: Db, projectId: string, actorUserId: string | null, refs: readonly LineageRef[]) {
  checkSourcePackageSize(new Set(refs.map(key)).size);
  return seal(db, projectId, actorUserId, refs, publicationReserve);
}

async function seal(db: Db, projectId: string, actorUserId: string | null, refs: readonly LineageRef[], reserve = 0,
  allowedMessageProviders?: ReadonlySet<string>): Promise<Lineage> {
  // Sealing is a new use. Never promote an inspection-only group to a
  // live manifest without the approval row that authorizes its edges.
  const result = await resolve(db, projectId, actorUserId, [[...refs]], "current", reserve, undefined, allowedMessageProviders);
  if (!result.allowed[0]) throw unavailableEvidence();
  const pinned: LineageRef[] = [];
  for (const [name, node] of result.nodes) {
    const [kind, id] = name.split(":");
    // In particular, flattening a superseded graph or its brain node
    // would make a new pack or Brain fail its very first read. The root
    // references are always checked above, including explicit old pins.
    // Receipt-free approvals can only be carried by their verified group.
    // An ID-only probe must fail, but never discard an explicitly requested
    // revision after checking its co-pinned proposal above.
    if (!result.canPin({ kind, id }) && !(node.legacy && refs.some(ref => key(ref) === name))) continue;
    // Approved decisions already carry their portable decision_record pin.
    // Pending candidates retain the guard and cannot transfer as approvals.
    if (kind === "proposal_decision" && node.parents?.some(p => p.kind === "decision_record" && p.id === id)) continue;
    pinned.push({ kind, id, ...(node.hash ? { hash: node.hash } : {}),
      ...(node.revision === undefined ? {} : { revision: node.revision }) });
  }
  return { v: 1, refs: pinned.sort((a, b) => key(a).localeCompare(key(b))) };
}
