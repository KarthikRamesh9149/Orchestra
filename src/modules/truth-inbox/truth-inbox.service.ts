import { ambiguousWording, proposalEvidenceText, resolveApprovalWording } from "../changes/approval-wording.js";
import { invalidateProjectAggregateCaches } from "../../lib/dashboard/aggregate-cache.js";
import { lockInboxTransition } from "./item-lock.js";
import { currentAuthenticatedRequest } from "../../lib/auth/request-context.js";
import { requireAuthorizedProjectRole, type ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { lockDecisionAuthority, lockInternalProjectActor } from "../changes/decision-authority.js";
import { findingIdentity, reviewIdentity, selectedDigest, lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { lockProposalSnapshot, proposalReviewDigest, requireReviewedDigest, reviewConflict } from "../changes/decision-snapshot.js";
import { authorizeLineage, proposalLineage, readAnswerLineage, withoutLineage, sealLineage, sealProjectLineage,
  unavailableEvidence, type Lineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { visibleRows } from "../../lib/retrieval/authorized-rows.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { AuditService } from "../audit/service.js";
import type { BetaTimelineService } from "../beta-timeline/beta-timeline.service.js";
import type { ChangeProposalService } from "../changes/service.js";
import { effectiveProjectGrants, matchingGrant, type EffectiveProjectGrants } from "../projects/membership-authority.js";
import type { ProjectService } from "../projects/service.js";
import type { SocratesService } from "../socrates/service.js";
import type { SuggestionsService } from "../suggestions/suggestions.service.js";
import type { ProjectSuggestion, SuggestionsListResponse } from "../suggestions/suggestions.types.js";
import type { TruthInboxActionInput, TruthInboxListQuery } from "./truth-inbox.schemas.js";
import type {
  TruthInboxAction,
  TruthInboxCategory,
  TruthInboxEvidence,
  TruthInboxItem,
  TruthInboxListResponse,
  TruthInboxMember,
  TruthInboxSeverity,
  TruthInboxSourceType,
  TruthInboxStatus
} from "./truth-inbox.types.js";

type Actor = { userId: string; orgId: string; grant?: ActiveProjectAuthorization };
type InboxStateRow = any;
type StateChanges = {
  status?: TruthInboxStatus;
  assignedUserId?: string | null;
  clarificationNote?: string;
  clarificationRequestedAt?: Date;
  clarificationRequestedByUserId?: string;
  deferredUntil?: Date | null;
  snoozedUntil?: Date | null;
  timelineEventRef?: string;
  proposalId?: string;
};
const activeReview = {
  archivedAt: null,
  deletedAt: null,
  OR: [
    { needsFollowUp: true },
    { recommendation: { in: ["possible_drift", "unsafe_or_noncompliant", "blocked_by_missing_evidence", "needs_human_review"] } }
  ]
} satisfies Prisma.AgentQualityReviewWhereInput;

type Snapshot = {
  items: TruthInboxItem[];
  members: TruthInboxMember[];
  sourceStates: TruthInboxListResponse["sourceStates"];
  generatedAt: string;
  limitations: string[];
};

function stateInclude(projectId: string, orgId: string) {
  return { assignedUser: { select: { id: true, displayName: true, email: true, isActive: true,
    memberships: { where: { projectId, isActive: true, projectRole: { in: ["manager", "dev"] } },
      select: { id: true }, take: 1 },
    organizationMemberships: { where: { organizationId: orgId, isActive: true, workspaceRoleDefault: { not: "client" } },
      select: { id: true }, take: 1 }
  } } } satisfies Prisma.TruthInboxItemStateInclude;
}

function activeOwner(state?: InboxStateRow) {
  const owner = state?.assignedUser;
  return owner?.isActive && owner.memberships?.length && owner.organizationMemberships?.length
    ? { userId: owner.id, displayName: owner.displayName, email: owner.email } : null;
}

function viewerGrant(grants: EffectiveProjectGrants, actor: Actor) {
  const viewer = grants.get(actor.userId);
  if (!viewer || viewer.orgId !== actor.orgId || viewer.projectRole === "client") {
    throw new AppError(403, "Project access denied", "project_access_denied");
  }
  return viewer;
}

function inboxMembers(rows: Array<{
  id: string; userId: string; projectRole: "manager" | "dev" | "client"; isActive: boolean;
  user: { id: string; displayName: string; email: string; isActive: boolean };
}>, grants: EffectiveProjectGrants): TruthInboxMember[] {
  return rows.flatMap(row => {
    const grant = matchingGrant(row, grants);
    if (!grant || grant.projectRole === "client" || !row.user.isActive || row.user.id !== row.userId) return [];
    return [{
      userId: row.userId,
      displayName: row.user.displayName,
      email: row.user.email,
      projectRole: grant.projectRole,
      canApproveTruthChanges: grant.canApproveTruthChanges
    }];
  });
}

function sourceRef(source: string, id: string): LineageRef {
  const kind = source === "fde" ? "fde_finding" : source === "agent_drift" ? "agent_review" :
    source === "proposal" ? "change_proposal" : null;
  if (!kind) throw unavailableEvidence();
  return { kind, id };
}

// A health indicator has no durable evidence identity. Shared copies must be
// general guidance, independent of any provider, error text or diagnosis.
const connectorMaintenance = {
  title: "Review project connector maintenance",
  description: "Check connector permissions and synchronization in Settings. This is a general maintenance reminder.",
  question: "Give general guidance on reviewing connector permissions, data freshness and synchronization. Do not infer an outage or change project truth."
};

function copiedItemDigest(item: TruthInboxItem) {
  const { id, sourceFingerprint, title, description, category, severity, confidence, limitations } = item;
  const evidence = item.evidence.map(row => lineageDigest(row)).sort();
  return lineageDigest({ id, sourceFingerprint, title, description, category, severity, confidence, limitations, evidence });
}

// An approval pins source evidence. Owner and clarification edits also
// depend on the workflow row, which can change without changing that evidence.
// Exclude the hydrated user relation so reads, locks and writes agree.
function workflowDigest(item: Pick<TruthInboxItem, "projectId" | "sourceType" | "sourceId" | "sourceFingerprint">,
  state?: InboxStateRow) {
  const { projectId, sourceType, sourceId, sourceFingerprint } = item;
  const revision = state ? selectedDigest(state, {
    id: true, orgId: true, status: true, assignedUserId: true, clarificationNote: true,
    clarificationRequestedAt: true, clarificationRequestedByUserId: true, deferredUntil: true,
    snoozedUntil: true, timelineEventRef: true, proposalId: true, actorUserId: true,
    lastActionType: true, createdAt: true, updatedAt: true
  }) : null;
  return lineageDigest({ projectId, sourceType, sourceId, sourceFingerprint, revision });
}

function editConflict() {
  return new AppError(409, "The owner or clarification changed. Reload the item before editing.", "truth_inbox_edit_conflict");
}

function requireOriginalGrant(actor: Actor, current: ActiveProjectAuthorization) {
  const initial = actor.grant;
  if (!initial && !currentAuthenticatedRequest()) return;
  if (!initial?.isActive || initial.id !== current.id || initial.userId !== current.userId ||
      initial.projectId !== current.projectId || initial.projectRole !== current.projectRole ||
      initial.canApproveTruthChanges !== current.canApproveTruthChanges) {
    throw new AppError(403, "Project access changed. Refresh the inbox.", "project_access_denied");
  }
}

function sourceChanged(item: TruthInboxItem) {
  return item.sourceType === "proposal" ? reviewConflict()
    : new AppError(409, "The signal changed. Reload the inbox.", "truth_inbox_state_changed");
}

const SOURCE_TYPES = new Set<TruthInboxSourceType>(["suggestion", "proposal", "fde", "agent_drift", "connector"]);
const TERMINAL_STATUSES = new Set<TruthInboxStatus>(["dismissed", "resolved", "converted_to_review", "converted_to_timeline"]);

export class TruthInboxService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly betaTimelineService: BetaTimelineService,
    private readonly socratesService: SocratesService,
    private readonly suggestionsService: SuggestionsService,
    private readonly changeProposalService: ChangeProposalService
  ) {}

  async list(projectId: string, actor: Actor, query: TruthInboxListQuery): Promise<TruthInboxListResponse> {
    if (query.source && ["proposal", "fde", "agent_drift"].includes(query.source)) {
      const result = await this.loadSourcePage(projectId, actor, query);
      const rows = await this.prisma.projectMember.findMany({
        where: { projectId, isActive: true, projectRole: { in: ["manager", "dev"] } },
        include: { user: { select: { id: true, displayName: true, email: true, isActive: true } } },
        orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }],
        take: 200
      });
      const grants = await effectiveProjectGrants(this.prisma, projectId);
      const viewer = viewerGrant(grants, actor);
      if (viewer.id !== result.member.id || viewer.projectRole !== result.member.projectRole ||
          viewer.canApproveTruthChanges !== result.member.canApproveTruthChanges) {
        throw new AppError(403, "Project access changed. Refresh the inbox.", "project_access_denied");
      }
      const members = inboxMembers(rows, grants);
      const active = result.items.filter((item) => item.status === "active");
      return {
        items: result.items,
        members,
        summary: {
          active: active.length,
          critical: active.filter((item) => item.severity === "critical").length,
          awaitingDecision: active.filter((item) => item.sourceType === "proposal").length,
          assignedToMe: active.filter((item) => item.owner?.userId === actor.userId).length
        },
        countsByCategory: countBy(result.items, "category"),
        countsByStatus: countBy(result.items, "status"),
        sourceStates: {},
        page: { limit: query.limit, hasMore: Boolean(result.cursor), nextCursor: result.cursor },
        generatedAt: new Date().toISOString(),
        cached: false,
        limitations: ["Full source history, newest source update first. Counts describe this page only. Continue loading to search older records; filtered pages can be empty while older records remain."]
      };
    }
    const snapshot = await this.buildSnapshot(projectId, actor, query.refresh);
    const filtered = snapshot.items
      .filter((item) => query.category ? item.category === query.category : true)
      .filter((item) => query.severity ? item.severity === query.severity : true)
      .filter((item) => query.source ? item.sourceType === query.source : true)
      .filter((item) => {
        if (query.status) return item.status === query.status;
        return item.status === "active";
      })
      .filter((item) => {
        if (!query.owner) return true;
        if (query.owner === "unassigned") return !item.owner;
        if (query.owner === "me") return item.owner?.userId === actor.userId;
        return item.owner?.userId === query.owner;
      });
    const afterCursor = query.cursor ? this.afterCursor(filtered, query.cursor) : filtered;
    const pageRows = afterCursor.slice(0, query.limit + 1);
    const hasMore = pageRows.length > query.limit;
    const items = pageRows.slice(0, query.limit);
    const activeItems = snapshot.items.filter((item) => item.status === "active");

    return {
      items,
      members: snapshot.members,
      summary: {
        active: activeItems.length,
        critical: activeItems.filter((item) => item.severity === "critical").length,
        awaitingDecision: activeItems.filter((item) => item.sourceType === "proposal").length,
        assignedToMe: activeItems.filter((item) => item.owner?.userId === actor.userId).length
      },
      countsByCategory: countBy(snapshot.items, "category"),
      countsByStatus: countBy(snapshot.items, "status"),
      sourceStates: snapshot.sourceStates,
      page: {
        limit: query.limit,
        hasMore,
        nextCursor: hasMore && items.length > 0 ? encodeCursor(items[items.length - 1]!) : null
      },
      generatedAt: snapshot.generatedAt,
      cached: false,
      limitations: snapshot.limitations
    };
  }

  private async loadSourcePage(projectId: string, actor: Actor, query: TruthInboxListQuery) {
    const source = query.source!;
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actor.userId);
    const member = viewerGrant(await effectiveProjectGrants(this.prisma, projectId, actor.userId), actor);
    const scope = JSON.stringify([projectId, actor.userId, source, query.category, query.severity, query.status, query.owner]);
    let after: { id: string; updatedAt: string } | null = null;
    let offset = 0;
    if (query.cursor) {
      try {
        const value = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
        if (value.scope !== scope || !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > 2147483647) throw new Error();
        if (value.id != null && (typeof value.id !== "string" || !/^[a-f0-9-]{36}$/i.test(value.id) || !Number.isFinite(Date.parse(value.updatedAt)))) throw new Error();
        after = value.id ? value : null;
        offset = value.offset;
      } catch { throw new AppError(400, "Invalid source-history cursor", "truth_inbox_cursor_invalid"); }
    }
    const cursor = () => Buffer.from(JSON.stringify({ ...after, offset, scope })).toString("base64url");
    const items: TruthInboxItem[] = [];
    // Bounded work per request, not a permanent history cutoff. The continuation
    // advances over scanned rows even when a filter produces an empty page.
    for (let batch = 0; batch < 5; batch++) {
      const keyset = after ? { OR: [{ updatedAt: { lt: new Date(after.updatedAt) } }, { updatedAt: new Date(after.updatedAt), id: { gt: after.id } }] } : {};
      const common = { projectId, ...keyset };
      const orderBy = [{ updatedAt: "desc" as const }, { id: "asc" as const }];
      const rows = source === "proposal"
        ? await this.prisma.specChangeProposal.findMany({ where: common, include: { links: true, decisionRecord: true }, orderBy, take: 100, skip: offset })
        : source === "fde"
          ? await this.prisma.fdeReadinessFinding.findMany({ where: { ...common, orgId: actor.orgId, archivedAt: null, dismissedAt: null }, orderBy, take: 100, skip: offset })
          : await this.prisma.agentQualityReview.findMany({ where: { ...common, orgId: actor.orgId, AND: [activeReview] }, orderBy, take: 100, skip: offset });
      const allowed = await authorizeLineage(this.prisma, projectId, actor.userId, rows.map(row =>
        "links" in row ? proposalLineage(projectId, row) : [sourceRef(source, row.id)]));
      const states = await this.prisma.truthInboxItemState.findMany({ where: { projectId, orgId: actor.orgId, sourceType: source, sourceId: { in: rows.filter((_, i) => allowed[i]).map(row => row.id) } }, include: stateInclude(projectId, actor.orgId) });
      const statesById = new Map(states.map((state) => [state.sourceId, state]));
      for (const [index, row] of rows.entries()) {
        // Never place a withheld source identifier or timestamp in the cursor.
        if (!allowed[index]) { offset++; continue; }
        const args = [projectId, row, statesById.get(row.id), member.projectRole === "manager", member.canApproveTruthChanges] as const;
        const item = source === "proposal" ? this.fromProposal(...args) : source === "fde" ? this.fromFde(...args) : this.fromAgentReview(...args);
        const matches = (!query.category || item.category === query.category) && (!query.severity || item.severity === query.severity)
          && item.status === (query.status ?? "active") && (!query.owner || (query.owner === "unassigned" ? !item.owner : item.owner?.userId === (query.owner === "me" ? actor.userId : query.owner)));
        if (matches && items.length === query.limit) return { items, member, cursor: cursor() };
        after = { id: row.id, updatedAt: row.updatedAt.toISOString() };
        offset = 0;
        if (matches) items.push(item);
      }
      if (rows.length < 100) return { items, member, cursor: null };
    }
    return { items, member, cursor: cursor() };
  }

  async get(projectId: string, itemId: string, actor: Actor, refresh = false) {
    const snapshot = await this.buildSnapshot(projectId, actor, refresh);
    const item = snapshot.items.find((candidate) => candidate.id === itemId);
    // Stable proposal links outlive the bounded recent inbox window.
    if (!item && itemId.startsWith("proposal:")) {
      const proposalId = itemId.slice("proposal:".length);
      await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actor.userId);
      const proposal = await this.prisma.specChangeProposal.findFirst({ where: { id: proposalId, projectId, project: { orgId: actor.orgId } }, include: { links: true, decisionRecord: true } });
      if (proposal && (await authorizeLineage(this.prisma, projectId, actor.userId, [proposalLineage(projectId, proposal)]))[0]) {
        const state = await this.prisma.truthInboxItemState.findUnique({ where: { orgId: actor.orgId, projectId_sourceType_sourceId: { projectId, sourceType: "proposal", sourceId: proposalId } }, include: stateInclude(projectId, actor.orgId) });
        const member = viewerGrant(await effectiveProjectGrants(this.prisma, projectId, actor.userId), actor);
        return this.fromProposal(projectId, proposal, state, member.projectRole === "manager", member.canApproveTruthChanges);
      }
    }
    if (!item && /^(fde|agent_drift):/.test(itemId)) {
      const [source, id] = itemId.split(":");
      await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actor.userId);
      const row = source === "fde"
        ? await this.prisma.fdeReadinessFinding.findFirst({ where: { id, projectId, orgId: actor.orgId, archivedAt: null, dismissedAt: null } })
        : await this.prisma.agentQualityReview.findFirst({ where: { id, projectId, orgId: actor.orgId, ...activeReview } });
      if (row && (await authorizeLineage(this.prisma, projectId, actor.userId, [[sourceRef(source!, row.id)]]))[0]) {
        const state = await this.prisma.truthInboxItemState.findUnique({ where: { orgId: actor.orgId, projectId_sourceType_sourceId: { projectId, sourceType: source!, sourceId: id! } }, include: stateInclude(projectId, actor.orgId) });
        const member = viewerGrant(await effectiveProjectGrants(this.prisma, projectId, actor.userId), actor);
        const args = [projectId, row, state, member.projectRole === "manager", member.canApproveTruthChanges] as const;
        return source === "fde" ? this.fromFde(...args) : this.fromAgentReview(...args);
      }
    }
    if (!item) throw new AppError(404, "Truth Inbox item not found", "truth_inbox_item_not_found");
    return item;
  }

  private async itemLineage(projectId: string, actor: Actor, item: TruthInboxItem): Promise<Lineage> {
    if (item.sourceType === "connector") {
      return sealLineage(this.prisma, projectId, actor.userId, [{ kind: "project", id: projectId }]);
    }
    // Never attach a fresh seal to an older inbox preview. Compare every
    // copied field with the source in the same snapshot used for sealing.
    return this.prisma.$transaction(async tx => {
      const where = { id: item.sourceId, projectId };
      let fresh: TruthInboxItem | undefined;
      if (item.sourceType === "proposal") {
        const row = await tx.specChangeProposal.findFirst({
          where: { ...where, project: { orgId: actor.orgId } }, include: { links: true, decisionRecord: true }
        });
        if (row) fresh = this.fromProposal(projectId, row, undefined, false, false);
      } else if (item.sourceType === "fde") {
        const row = await tx.fdeReadinessFinding.findFirst({
          where: { ...where, orgId: actor.orgId, archivedAt: null, dismissedAt: null }
        });
        if (row) fresh = this.fromFde(projectId, row, undefined, false, false);
      } else if (item.sourceType === "agent_drift") {
        const row = await tx.agentQualityReview.findFirst({
          where: { ...where, orgId: actor.orgId, ...activeReview }
        });
        if (row) fresh = this.fromAgentReview(projectId, row, undefined, false, false);
      }
      if (!fresh || copiedItemDigest(fresh) !== copiedItemDigest(item)) throw unavailableEvidence();
      return sealLineage(tx, projectId, actor.userId, [sourceRef(item.sourceType, item.sourceId)]);
    }, { isolationLevel: "RepeatableRead" });
  }

  async act(projectId: string, itemId: string, action: TruthInboxAction, actor: Actor, input: TruthInboxActionInput) {
    const item = await this.get(projectId, itemId, actor);
    const editable = action === "assign_owner" || action === "request_clarification";
    if (editable || action === "accept" || action === "reject" || input.reviewedDigest !== undefined ||
        (action !== "ask_socrates" && currentAuthenticatedRequest())) {
      if (item.sourceType === "proposal") {
        if (requireReviewedDigest(input) !== item.sourceFingerprint) throw reviewConflict();
      } else if (input.reviewedDigest !== item.sourceFingerprint) {
        throw sourceChanged(item);
      }
    }
    if (!item.capabilities[action]) {
      throw new AppError(403, `The ${action.replace(/_/g, " ")} action is not allowed for this item`, "truth_inbox_action_forbidden");
    }

    if (action === "ask_socrates") {
      if (item.sourceType === "suggestion") {
        const { answer, suggestion } = await this.suggestionsService.askSocrates(projectId, item.sourceId, actor);
        const current = this.fromSuggestion(projectId, suggestion, undefined, false, false);
        if (copiedItemDigest(current) !== copiedItemDigest(item)) throw unavailableEvidence();
        await this.recordActionAudit(projectId, item, action, actor, { readOnly: true });
        return { item, outcome: { answer }, action };
      }
      const promptLineage = await this.itemLineage(projectId, actor, item);
      const answer = await this.socratesService.askV1ProjectMemory({
        projectId,
        actorUserId: actor.userId,
        promptLineage,
        question: item.sourceType === "connector" ? connectorMaintenance.question : [
          "Explain this Truth Inbox item using only authoritative project evidence.",
          `Title: ${item.title}`,
          `Category: ${item.category}`,
          `Description: ${item.description}`,
          `Evidence refs: ${item.evidence.map((evidence) => evidence.id).join(", ") || "none"}`,
          "Separate evidence, interpretation, proposed changes, and accepted truth. Do not mutate project truth."
        ].join("\n"),
        mode: "ask",
        includeArtifacts: true,
        includeHistory: false,
        selectedSources: item.sourceType === "connector" ? [] : sourceSelections(item)
      });
      await this.recordActionAudit(projectId, item, action, actor, { readOnly: true });
      if (!(await authorizeLineage(this.prisma, projectId, actor.userId, [promptLineage.refs]))[0]) {
        throw unavailableEvidence();
      }
      return { item, outcome: { answer }, action };
    }

    if (action === "accept" || action === "reject") {
      await this.projectService.ensureProjectTruthApprover(projectId, actor.userId);
      if (item.sourceType !== "proposal") throw new AppError(409, "Only review proposals can be accepted or rejected", "truth_inbox_decision_invalid_source");
      // Join the decision claim. A failed inbox write rolls back the core
      // decision, overlay, audit and dispatch intent together.
      const onDecision = async (tx: Prisma.TransactionClient) => {
        const prior = await this.lockState(tx, actor.orgId, item, action);
        const current = await tx.specChangeProposal.findFirstOrThrow({
          where: { projectId, id: item.sourceId }, include: { links: true, decisionRecord: true }
        });
        const status = action === "accept" ? "accepted" : "rejected";
        if (current.status !== status) throw reviewConflict();
        const resolved = { ...item, sourceFingerprint: proposalReviewDigest(current) };
        await this.upsertState(tx, projectId, actor, resolved, action, { status: "resolved" }, prior);
        await this.recordActionAudit(projectId, item, action, actor, { resultStatus: status }, tx);
        requireOriginalGrant(actor, (await lockDecisionAuthority(tx, projectId, actor.orgId, actor.userId)).authorization);
      };
      const proposal = action === "accept"
        ? await this.changeProposalService.accept(projectId, item.sourceId, actor.userId, item.reviewDigest, onDecision)
        : await this.changeProposalService.reject(projectId, item.sourceId, actor.userId, item.reviewDigest, onDecision);
      return { item: null, outcome: { proposal }, action };
    }

    if (action === "create_review_item") await this.projectService.ensureProjectTruthApprover(projectId, actor.userId);
    else await this.projectService.ensureProjectMemberCanMutate(projectId, actor.userId, `truth_inbox_${action}`);
    if (action === "assign_owner" && input.assignedUserId === undefined)
      throw new AppError(400, "Choose an owner or explicitly clear the assignment.", "truth_inbox_owner_required");
    if (action === "request_clarification" && !input.note)
      throw new AppError(400, "A clarification request is required", "truth_inbox_clarification_required");
    if (action === "snooze" && !input.until)
      throw new AppError(400, "Snooze requires a future end time", "truth_inbox_snooze_until_required");

    const { state: persistedState, replayed } = await this.prisma.$transaction(async tx => {
      // Lock durable sources before the state, in the order used by
      // accept/reject. Derived suggestions have no durable signal row.
      await this.lockSource(tx, projectId, actor, item);
      const prior = await this.lockState(tx, actor.orgId, item, action);
      const { lineage, suggestion } = await this.verifySignal(tx, projectId, actor, item, true);
      const write = suggestion ? { tx, suggestion, lineage } : undefined;
      const persist = (values: StateChanges) =>
        this.upsertState(tx, projectId, actor, item, action, values, prior);
      // Compare only under the transition lock. An exact retry by the same
      // actor is a read of the last effect, with the same authority checks.
      let replay = false;
      if (editable) {
        if (!input.stateDigest || !/^[0-9a-f]{64}$/.test(input.stateDigest)) throw editConflict();
        replay = prior?.actorUserId === actor.userId && prior.lastActionType === action &&
          (action === "assign_owner" ? prior.assignedUserId === input.assignedUserId
            : prior.clarificationNote === input.note && prior.clarificationRequestedByUserId === actor.userId);
        if (!replay && workflowDigest(item, prior) !== input.stateDigest) throw editConflict();
        if (action === "assign_owner" && input.assignedUserId) {
          await this.ensureAssignableMember(tx, projectId, input.assignedUserId);
        }
      }
      let state;
      if (replay) {
        state = prior;
      } else if (action === "assign_owner") {
        state = await persist({ assignedUserId: input.assignedUserId ?? null });
      } else if (action === "request_clarification") {
        state = await persist({ clarificationNote: input.note!, clarificationRequestedAt: new Date(),
          clarificationRequestedByUserId: actor.userId });
      } else if (action === "defer") {
        state = await persist({ status: "deferred", deferredUntil: input.until ? this.validateFutureDate(input.until, false) : null });
      } else if (action === "snooze") {
        state = await persist({ status: "snoozed", snoozedUntil: this.validateFutureDate(input.until!, true) });
      } else if (action === "dismiss") {
        if (write) await this.suggestionsService.dismiss(projectId, item.sourceId, actor, input.note, write);
        state = await persist({ status: "dismissed" });
      } else if (action === "promote_to_timeline") {
        const timeline = write ? await this.suggestionsService.promoteToTimeline(projectId, item.sourceId, actor, write)
          : await this.promoteToTimeline(tx, projectId, item, actor, lineage);
        const ref = "id" in timeline ? timeline.id : timeline.timelineEvent?.id ?? timeline.timelineEventId;
        if (!ref) throw unavailableEvidence();
        state = await persist({ status: "converted_to_timeline", timelineEventRef: ref });
      } else {
        const result = write ? await this.suggestionsService.createReviewItem(projectId, item.sourceId, actor, write)
          : await this.createReviewItem(tx, projectId, item, actor, lineage);
        state = await persist({ status: "converted_to_review", proposalId: result.proposal.id });
      }
      if (!replay) await this.recordActionAudit(projectId, item, action, actor, { acceptedTruthMutation: false }, tx);
      // A lock wait at any of the writes can outlive a delegation, signed
      // session or source. Read committed statements observe that winner.
      const grant = action === "create_review_item"
        ? (await lockDecisionAuthority(tx, projectId, actor.orgId, actor.userId)).authorization
        : requireAuthorizedProjectRole(await lockInternalProjectActor(tx, projectId, actor.orgId, actor.userId), ["manager"]);
      requireOriginalGrant(actor, grant);
      if (item.sourceType === "connector" || (item.sourceType === "suggestion" &&
          !["dismiss", "promote_to_timeline", "create_review_item"].includes(action))) {
        await this.verifySignal(tx, projectId, actor, item, false);
      }
      await sealLineage(tx, projectId, actor.userId, lineage.refs);
      return { state, replayed: replay };
    }, { isolationLevel: "ReadCommitted" });
    if (action === "promote_to_timeline") invalidateProjectAggregateCaches(projectId);
    const updatedItem = this.withPersistedState(item, persistedState);
    return {
      item: updatedItem,
      outcome: null,
      action,
      replayed,
      summaryDelta: this.summaryDelta(item, updatedItem, actor),
      statusDelta: item.status === updatedItem.status ? null : { from: item.status, to: updatedItem.status }
    };
  }

  // The action may have waited for an audit, queue dispatch or generation.
  // Check the original response against current, signed-accessible inputs.
  // Call only from the read-only delivery guard, never replay a command.
  async verifyDelivery(projectId: string, actor: Actor, result: Awaited<ReturnType<TruthInboxService["act"]>>) {
    const { item, outcome } = result;
    if (!item) {
      const proposal = outcome?.proposal;
      if (!proposal?.reviewDigest) throw unavailableEvidence();
      const current = await this.changeProposalService.get(projectId, proposal.id, actor.userId);
      if (current.reviewDigest !== proposal.reviewDigest) throw reviewConflict();
      return;
    }
    if (item.projectId !== projectId) throw unavailableEvidence();
    const state = await this.prisma.truthInboxItemState.findUnique({
      where: { orgId: actor.orgId, projectId_sourceType_sourceId: {
        projectId, sourceType: item.sourceType, sourceId: item.sourceId
      } },
      include: stateInclude(projectId, actor.orgId)
    });
    const current = state?.sourceFingerprint === item.sourceFingerprint ? state : null;
    if (workflowDigest(item, current) !== item.stateDigest ||
        lineageDigest(activeOwner(current)) !== lineageDigest(item.owner)) throw editConflict();
    if (item.sourceType === "suggestion" || item.sourceType === "connector") {
      await this.verifySignal(this.prisma, projectId, actor, item, false);
    } else {
      await this.itemLineage(projectId, actor, item);
    }
    if (result.action !== "ask_socrates") return;
    const answer = outcome?.answer;
    if (!answer?.messageId || !answer.sessionId) throw unavailableEvidence();
    const saved = await this.prisma.socratesMessage.findFirst({
      where: { id: answer.messageId, sessionId: answer.sessionId, session: { projectId, userId: actor.userId },
        role: "assistant", responseStatus: "completed" },
      select: { content: true, answerPayloadJson: true }
    });
    const inputs = readAnswerLineage(saved?.answerPayloadJson);
    if (!saved || !inputs || saved.content !== answer.answer_md ||
        lineageDigest(withoutLineage(saved.answerPayloadJson)) !== lineageDigest(answer) ||
        !(await authorizeLineage(this.prisma, projectId, actor.userId, [inputs]))[0]) throw unavailableEvidence();
  }

  private async lockSource(tx: Prisma.TransactionClient, projectId: string, actor: Actor, item: TruthInboxItem) {
    const id = item.sourceId;
    if (item.sourceType === "proposal") {
      const row = await tx.specChangeProposal.findFirst({
        where: { projectId, id, project: { orgId: actor.orgId } }, include: { links: true, decisionRecord: true }
      });
      if (!row || proposalReviewDigest(row) !== item.sourceFingerprint) throw reviewConflict();
      await lockProposalSnapshot(tx, row);
    } else if (item.sourceType === "fde") {
      await tx.$queryRaw`SELECT id FROM fde_readiness_findings
        WHERE id = ${id}::uuid AND project_id = ${projectId}::uuid FOR SHARE`;
    } else if (item.sourceType === "agent_drift") {
      await tx.$queryRaw`SELECT id FROM agent_quality_reviews
        WHERE id = ${id}::uuid AND project_id = ${projectId}::uuid FOR SHARE`;
    }
  }

  private async lockState(tx: Prisma.TransactionClient, orgId: string, item: TruthInboxItem, action: TruthInboxAction) {
    const { projectId, sourceType, sourceId } = item;
    await lockInboxTransition(tx, projectId, item.id);
    await tx.$queryRaw`SELECT id FROM truth_inbox_item_states WHERE project_id = ${projectId}::uuid
      AND source_type = ${sourceType} AND source_id = ${sourceId} FOR UPDATE`;
    const prior = await tx.truthInboxItemState.findUnique({
      where: { projectId_sourceType_sourceId: { projectId, sourceType, sourceId } },
      include: stateInclude(projectId, orgId)
    });
    if (prior && prior.orgId !== orgId) throw unavailableEvidence();
    const current = prior?.sourceFingerprint === item.sourceFingerprint ? prior : null;
    const status = effectiveStatus("active", current);
    if (status !== item.status || (status !== "active" &&
        (action !== "assign_owner" || TERMINAL_STATUSES.has(status)))) throw sourceChanged(item);
    return current;
  }

  private async verifySignal(tx: Prisma.TransactionClient, projectId: string, actor: Actor, item: TruthInboxItem, before: boolean) {
    if (item.sourceType === "connector" || item.sourceType === "suggestion") {
      const signal = await this.suggestionsService.inboxSignal(tx, projectId, actor,
        item.sourceType === "suggestion" ? item.sourceId : undefined);
      const fresh = signal.suggestion ? this.fromSuggestion(projectId, signal.suggestion, undefined, false, false)
        : this.connectorItems(projectId, signal, new Map(), false, false).find(row => row.id === item.id);
      if (!fresh || copiedItemDigest(fresh) !== copiedItemDigest(item) || (before && fresh.status !== "active")) throw sourceChanged(item);
      return signal;
    }
    const lineage = await sealLineage(tx, projectId, actor.userId, [sourceRef(item.sourceType, item.sourceId)]);
    const key = { id: item.sourceId, projectId, orgId: actor.orgId, archivedAt: null };
    if (item.sourceType === "fde") {
      const row = await tx.fdeReadinessFinding.findFirst({ where: { ...key, dismissedAt: null } });
      if (!row || selectedDigest(row, findingIdentity) !== item.sourceFingerprint) throw sourceChanged(item);
    } else if (item.sourceType === "agent_drift") {
      const row = await tx.agentQualityReview.findFirst({ where: { ...key, ...activeReview } });
      if (!row || selectedDigest(row, reviewIdentity) !== item.sourceFingerprint) throw sourceChanged(item);
    }
    return { lineage, suggestion: undefined };
  }

  private async buildSnapshot(projectId: string, actor: Actor, refresh: boolean): Promise<Snapshot> {
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actor.userId);
    const project = await this.prisma.project.findFirst({ where: { id: projectId, orgId: actor.orgId }, select: { id: true } });
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    const suggestionsPromise = this.suggestionsService.list(projectId, actor, {
      includeDismissed: true,
      refresh,
      limit: 100,
      offset: 0
    } as any);
    const [suggestions, rawProposals, rawFindings, rawReviews, members] = await Promise.all([
      suggestionsPromise,
      this.prisma.specChangeProposal.findMany({
        where: { projectId },
        include: { links: true, decisionRecord: true },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: 200
      }),
      this.prisma.fdeReadinessFinding.findMany({
        where: { projectId, orgId: actor.orgId, archivedAt: null, dismissedAt: null },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: 150
      }),
      this.prisma.agentQualityReview.findMany({
        where: {
          projectId,
          orgId: actor.orgId,
          ...activeReview
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: 50
      }),
      this.prisma.projectMember.findMany({
        where: { projectId, isActive: true, projectRole: { in: ["manager", "dev"] } },
        include: { user: { select: { id: true, displayName: true, email: true, isActive: true } } },
        orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }],
        take: 200
      })
    ]);
    const [proposals, fdeFindings, agentReviews] = await Promise.all([
      visibleRows(this.prisma, projectId, rawProposals, row => proposalLineage(projectId, row), actor.userId),
      visibleRows(this.prisma, projectId, rawFindings, row => [sourceRef("fde", row.id)], actor.userId),
      visibleRows(this.prisma, projectId, rawReviews, row => [sourceRef("agent_drift", row.id)], actor.userId)
    ]);
    const states = await this.prisma.truthInboxItemState.findMany({
      where: { projectId, orgId: actor.orgId, OR: [
        { sourceType: "proposal", sourceId: { in: proposals.map((row) => row.id) } },
        { sourceType: "fde", sourceId: { in: fdeFindings.map((row) => row.id) } },
        { sourceType: "agent_drift", sourceId: { in: agentReviews.map((row) => row.id) } },
        { sourceType: "suggestion", sourceId: { in: suggestions.items.map((row) => row.id) } },
        { sourceType: "connector" }
      ] }, include: stateInclude(projectId, actor.orgId)
    });
    const stateByKey = new Map(states.map((state) => [itemKey(state.sourceType, state.sourceId), state]));
    const grants = await effectiveProjectGrants(this.prisma, projectId);
    const member = viewerGrant(grants, actor);
    const internalMembers = inboxMembers(members, grants);
    const canMutate = member.projectRole === "manager";
    const canApprove = member.canApproveTruthChanges;
    const proposalIds = new Set(proposals.map((proposal) => proposal.id));
    const suggestionItems = suggestions.items
      .filter((suggestion) => !suggestion.sourceRefs.some((ref) => ref.type === "spec_change_proposal" && proposalIds.has(ref.id)))
      .map((suggestion) => this.fromSuggestion(projectId, suggestion, stateByKey.get(itemKey("suggestion", suggestion.id)), canMutate, canApprove));
    const items = [
      ...suggestionItems,
      ...proposals.map((proposal) => this.fromProposal(projectId, proposal, stateByKey.get(itemKey("proposal", proposal.id)), canMutate, canApprove)),
      ...fdeFindings.map((finding) => this.fromFde(projectId, finding, stateByKey.get(itemKey("fde", finding.id)), canMutate, canApprove)),
      ...agentReviews.map((review) => this.fromAgentReview(projectId, review, stateByKey.get(itemKey("agent_drift", review.id)), canMutate, canApprove)),
      ...this.connectorItems(projectId, suggestions, stateByKey, canMutate, canApprove)
    ].sort(compareItems);

    return {
      items,
      members: internalMembers,
      sourceStates: suggestions.sourceStates,
      generatedAt: new Date().toISOString(),
      limitations: [
        "Scope-limited recent snapshot: up to 100 suggestions, 200 proposals, 150 FDE findings and 50 agent reviews. Counts describe this snapshot. Choose a Proposal, FDE or Agent drift source filter to page through its full history. All saved actions for displayed items are included.",
        "Inbox items are evidence-backed review signals, not accepted product truth.",
        "See Delivery Control for decision-to-delivery gaps."
      ]
    };
  }

  private fromSuggestion(projectId: string, suggestion: ProjectSuggestion, state: InboxStateRow | undefined, canMutate: boolean, canApprove: boolean): TruthInboxItem {
    const evidence = suggestion.evidence.map((row) => ({
      id: `${row.source}:${row.refId}`,
      source: row.source,
      label: row.label,
      excerpt: row.excerpt,
      occurredAt: row.occurredAt,
      openTarget: row.openTarget ?? null
    }));
    const sourceStatus = normalizeSuggestionStatus(suggestion.status);
    return this.baseItem({
      projectId,
      sourceType: "suggestion",
      sourceId: suggestion.id,
      sourceFingerprint: lineageDigest({
        detector: suggestion.sourceFingerprint, title: suggestion.title, description: suggestion.description,
        category: suggestion.category, severity: suggestion.severity, confidence: suggestion.confidence,
        limitations: suggestion.limitations, evidence: evidence.map(row => lineageDigest(row)).sort()
      }),
      category: suggestion.category === "coverage_gaps"
        ? "missing_evidence"
        : suggestion.category === "reviewer_suggestions"
          ? "risk_flags"
          : suggestion.category,
      title: suggestion.title,
      description: suggestion.description,
      severity: suggestion.severity,
      confidence: suggestion.confidence,
      sourceStatus,
      evidence,
      limitations: suggestion.limitations,
      createdAt: suggestion.createdAt,
      updatedAt: suggestion.updatedAt,
      state,
      canMutate,
      canApprove,
      canDecide: false,
      canCreateReview: sourceStatus === "active"
    });
  }

  private fromProposal(projectId: string, proposal: any, state: InboxStateRow | undefined, canMutate: boolean, canApprove: boolean): TruthInboxItem {
    const evidence = [
      ...proposal.links.map((link: any) => evidenceFromProposalLink(link)),
      ...asStringArray(proposal.externalEvidenceRefsJson).map((ref, index) => ({
        id: `external:${ref}`,
        source: "external_evidence",
        label: `External evidence ${index + 1}`,
        excerpt: ref,
        occurredAt: null,
        openTarget: null
      }))
    ];
    const impact = asRecord(proposal.impactSummaryJson);
    const hasSourceEvidence = evidence.length > 0;
    const hasDocumentImpact = proposal.links.some((link: any) => link.linkType === "document_section" && link.relationship === "affected");
    const hasBrainImpact = proposal.links.some((link: any) => link.linkType === "brain_node" && link.relationship === "affected");
    const wording = resolveApprovalWording(proposal);
    const accepted = proposal.status === "accepted";
    const approvedText = hasRecordedApproval(proposal) ? proposalEvidenceText(proposal) : null;
    const readinessLimitations = [
      ...(wording.ambiguous ? [ambiguousWording] : []),
      ...(!hasSourceEvidence ? ["This proposal has no resolvable evidence links and cannot be safely accepted."] : []),
      ...(!hasDocumentImpact ? ["An affected LiveDoc or document section must be linked before acceptance."] : []),
      ...(!hasBrainImpact ? ["An affected Product Brain node must be linked before acceptance."] : [])
    ];
    const reviewDigest = proposalReviewDigest(proposal);
    const item = this.baseItem({
      projectId,
      sourceType: "proposal",
      sourceId: proposal.id,
      sourceFingerprint: reviewDigest,
      category: proposalCategory(proposal.proposalType),
      title: proposal.title,
      description: accepted ? approvedText ?? "The approved wording could not be verified." : proposal.summary,
      severity: normalizeSeverity(impact.severity, proposal.proposalType === "contradiction_resolution" ? "high" : "medium"),
      confidence: normalizeConfidence(impact.confidence, evidence.length > 0 ? 0.85 : 0.55),
      sourceStatus: ["accepted", "rejected", "superseded"].includes(proposal.status) ? "resolved" : "active",
      evidence,
      limitations: readinessLimitations,
      createdAt: proposal.createdAt.toISOString(),
      updatedAt: proposal.updatedAt.toISOString(),
      state,
      canMutate,
      canApprove,
      canDecide: ["detected", "needs_review"].includes(proposal.status),
      canCreateReview: false,
      acceptReady: !wording.ambiguous && hasSourceEvidence && hasDocumentImpact && hasBrainImpact
    });
    const decision = proposal.decisionRecord;
    const requested = accepted ? item.description : wording.ambiguous ? ambiguousWording : wording.explicit ?? proposal.summary;
    return { ...item, reviewDigest,
      reviewWording: accepted ? approvedText ? [approvedText] : [] : proposalWording(proposal), comparison: {
      status: proposal.status,
      prior: firstWording(proposal.oldUnderstandingJson),
      requested,
      acceptedWording: approvedText,
      decision: decision?.projectId === projectId && hasRecordedApproval(decision) && decision.statement?.trim()
        ? { id: decision.id, statement: decision.statement } : null
    } };

  }

  private fromFde(projectId: string, finding: any, state: InboxStateRow | undefined, canMutate: boolean, canApprove: boolean): TruthInboxItem {
    const citations = asObjectArray(finding.citationsJson);
    const targets = asObjectArray(finding.openTargetsJson);
    const evidence = citations.map((citation, index) => ({
      id: String(citation.id ?? citation.refId ?? `${finding.id}:${index}`),
      source: String(citation.sourceType ?? citation.source ?? "engineering_evidence"),
      label: String(citation.label ?? citation.title ?? `Engineering evidence ${index + 1}`),
      excerpt: stringOrNull(citation.excerpt ?? citation.summary),
      occurredAt: stringOrNull(citation.occurredAt),
      openTarget: openTarget(targets[index] ?? citation.openTarget ?? null)
    }));
    return this.baseItem({
      projectId,
      sourceType: "fde",
      sourceId: finding.id,
      sourceFingerprint: selectedDigest(finding, findingIdentity),
      category: fdeCategory(finding.findingType, finding.findingSubType),
      title: finding.summary,
      description: finding.whyItMatters ?? finding.suggestedAction ?? "Engineering-readiness evidence needs review.",
      severity: normalizeFdeSeverity(finding.severity),
      confidence: normalizeFdeConfidence(finding.confidence),
      sourceStatus: "active",
      evidence,
      limitations: [...asStringArray(finding.limitationsJson), ...(evidence.length === 0 ? ["No directly openable evidence citation is stored for this finding."] : [])],
      createdAt: finding.createdAt.toISOString(),
      updatedAt: finding.updatedAt.toISOString(),
      state,
      canMutate,
      canApprove,
      canDecide: false,
      canCreateReview: true
    });
  }

  private fromAgentReview(projectId: string, review: any, state: InboxStateRow | undefined, canMutate: boolean, canApprove: boolean): TruthInboxItem {
    const citations = asObjectArray(review.citationsJson);
    const targets = asObjectArray(review.openTargetsJson);
    const evidence = citations.map((citation, index) => ({
      id: String(citation.id ?? citation.refId ?? `${review.id}:${index}`),
      source: String(citation.sourceType ?? "agent_review"),
      label: String(citation.label ?? citation.title ?? `Agent review evidence ${index + 1}`),
      excerpt: stringOrNull(citation.excerpt ?? citation.summary),
      occurredAt: stringOrNull(citation.occurredAt),
      openTarget: openTarget(targets[index] ?? citation.openTarget ?? null)
    }));
    return this.baseItem({
      projectId,
      sourceType: "agent_drift",
      sourceId: review.id,
      sourceFingerprint: selectedDigest(review, reviewIdentity),
      category: review.recommendation === "blocked_by_missing_evidence" ? "missing_evidence" : "agent_drift",
      title: `Agent review needs attention: ${review.recommendation.replace(/_/g, " ")}`,
      description: review.summary,
      severity: review.criticalFindingCount > 0 ? "critical" : review.highSeverityFindingCount > 0 ? "high" : "medium",
      confidence: normalizeConfidence(review.overallScore, 0.7),
      sourceStatus: "active",
      evidence,
      limitations: asStringArray(review.limitationsJson),
      createdAt: review.createdAt.toISOString(),
      updatedAt: review.updatedAt.toISOString(),
      state,
      canMutate,
      canApprove,
      canDecide: false,
      canCreateReview: true
    });
  }

  private connectorItems(projectId: string, suggestions: Pick<SuggestionsListResponse, "sourceStates">, states: Map<string, InboxStateRow>, canMutate: boolean, canApprove: boolean) {
    return Object.entries(suggestions.sourceStates)
      .filter(([, source]) => source.state === "degraded")
      .map(([provider, source]) => {
        const fingerprint = lineageDigest({ provider, state: source.state, detail: source.detail });
        const prior = states.get(itemKey("connector", provider));
        const state = prior?.sourceFingerprint === fingerprint ? prior : undefined;
        const stableTimestamp = state?.updatedAt?.toISOString?.() ?? "1970-01-01T00:00:00.000Z";
        return this.baseItem({
        projectId,
        sourceType: "connector",
        sourceId: provider,
        sourceFingerprint: fingerprint,
        category: "connector_health",
        title: `${source.label} freshness needs attention`,
        description: source.detail ?? `${source.label} is degraded.`,
        severity: "high",
        confidence: 1,
        sourceStatus: "active",
        evidence: [],
        limitations: ["Connector health is operational state; it is not product truth."],
        createdAt: stableTimestamp,
        updatedAt: stableTimestamp,
        state,
        canMutate,
        canApprove,
        canDecide: false,
        canCreateReview: true
      });
      });
  }

  private baseItem(input: {
    projectId: string;
    sourceType: TruthInboxSourceType;
    sourceId: string;
    sourceFingerprint: string | null;
    category: TruthInboxCategory;
    title: string;
    description: string;
    severity: TruthInboxSeverity;
    confidence: number;
    sourceStatus: TruthInboxStatus;
    evidence: TruthInboxEvidence[];
    limitations: string[];
    createdAt: string;
    updatedAt: string;
    state?: InboxStateRow;
    canMutate: boolean;
    canApprove: boolean;
    canDecide: boolean;
    canCreateReview: boolean;
    acceptReady?: boolean;
  }): TruthInboxItem {
    // Timestamp-only historical keys cannot establish a match after a
    // source is edited or restored. Never attach a note by source ID alone.
    const state = input.sourceFingerprint && input.state?.sourceFingerprint === input.sourceFingerprint
      ? input.state : undefined;
    const status = effectiveStatus(input.sourceStatus, state);
    const active = status === "active";
    return {
      id: itemKey(input.sourceType, input.sourceId),
      projectId: input.projectId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceFingerprint: input.sourceFingerprint,
      stateDigest: workflowDigest(input, state),
      category: input.category,
      title: input.title,
      description: input.description,
      severity: input.severity,
      confidence: clamp(input.confidence),
      status,
      sourceLabels: Array.from(new Set(input.evidence.map((evidence) => evidence.source))),
      evidence: input.evidence,
      limitations: input.limitations,
      owner: activeOwner(state),
      clarification: state?.clarificationNote && state?.clarificationRequestedAt && state?.clarificationRequestedByUserId ? {
        note: state.clarificationNote,
        requestedAt: state.clarificationRequestedAt.toISOString(),
        requestedByUserId: state.clarificationRequestedByUserId
      } : null,
      deferredUntil: state?.deferredUntil?.toISOString?.() ?? null,
      snoozedUntil: state?.snoozedUntil?.toISOString?.() ?? null,
      timelineEventRef: state?.timelineEventRef ?? null,
      reviewProposalId: state?.proposalId ?? null,
      capabilities: {
        ask_socrates: true,
        assign_owner: input.canMutate && !TERMINAL_STATUSES.has(status),
        request_clarification: input.canMutate && active,
        create_review_item: input.canApprove && active && input.canCreateReview,
        accept: input.canApprove && active && input.canDecide && (input.acceptReady ?? input.evidence.length > 0),
        reject: input.canApprove && active && input.canDecide,
        defer: input.canMutate && active,
        snooze: input.canMutate && active,
        dismiss: input.canMutate && active && !input.canDecide,
        promote_to_timeline: input.canMutate && active
      },
      createdAt: input.createdAt,
      updatedAt: state?.updatedAt?.toISOString?.() ?? input.updatedAt
    };
  }

  private withPersistedState(item: TruthInboxItem, state: InboxStateRow): TruthInboxItem {
    const status = effectiveStatus(item.status, state);
    const active = status === "active";
    return {
      ...item,
      stateDigest: workflowDigest(item, state),
      status,
      owner: activeOwner(state),
      clarification: state.clarificationNote && state.clarificationRequestedAt && state.clarificationRequestedByUserId ? {
        note: state.clarificationNote,
        requestedAt: state.clarificationRequestedAt.toISOString(),
        requestedByUserId: state.clarificationRequestedByUserId
      } : null,
      deferredUntil: state.deferredUntil?.toISOString?.() ?? null,
      snoozedUntil: state.snoozedUntil?.toISOString?.() ?? null,
      timelineEventRef: state.timelineEventRef ?? null,
      reviewProposalId: state.proposalId ?? null,
      capabilities: {
        ...item.capabilities,
        assign_owner: item.capabilities.assign_owner && !TERMINAL_STATUSES.has(status),
        request_clarification: item.capabilities.request_clarification && active,
        create_review_item: item.capabilities.create_review_item && active,
        accept: item.capabilities.accept && active,
        reject: item.capabilities.reject && active,
        defer: item.capabilities.defer && active,
        snooze: item.capabilities.snooze && active,
        dismiss: item.capabilities.dismiss && active,
        promote_to_timeline: item.capabilities.promote_to_timeline && active
      },
      updatedAt: state.updatedAt?.toISOString?.() ?? item.updatedAt
    };
  }

  private summaryDelta(before: TruthInboxItem, after: TruthInboxItem, actor: Actor) {
    const contribution = (item: TruthInboxItem) => ({
      active: item.status === "active" ? 1 : 0,
      critical: item.status === "active" && item.severity === "critical" ? 1 : 0,
      awaitingDecision: item.status === "active" && item.sourceType === "proposal" ? 1 : 0,
      assignedToMe: item.status === "active" && item.owner?.userId === actor.userId ? 1 : 0
    });
    const previous = contribution(before);
    const next = contribution(after);
    return {
      active: next.active - previous.active,
      critical: next.critical - previous.critical,
      awaitingDecision: next.awaitingDecision - previous.awaitingDecision,
      assignedToMe: next.assignedToMe - previous.assignedToMe
    };
  }

  private afterCursor(items: TruthInboxItem[], rawCursor: string) {
    let cursor: { severity: number; updatedAt: string; id: string };
    try {
      cursor = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
    } catch {
      throw new AppError(400, "Invalid Truth Inbox cursor", "truth_inbox_cursor_invalid");
    }
    if (!Number.isInteger(cursor.severity) || cursor.severity < 1 || cursor.severity > 4 || !cursor.updatedAt || !cursor.id || Number.isNaN(Date.parse(cursor.updatedAt))) {
      throw new AppError(400, "Invalid Truth Inbox cursor", "truth_inbox_cursor_invalid");
    }
    return items.filter((item) => {
      const rank = severityRank(item.severity);
      if (rank !== cursor.severity) return rank < cursor.severity;
      const time = new Date(item.updatedAt).getTime();
      const cursorTime = new Date(cursor.updatedAt).getTime();
      if (time !== cursorTime) return time < cursorTime;
      return item.id > cursor.id;
    });
  }

  private async ensureAssignableMember(tx: Prisma.TransactionClient, projectId: string, userId: string) {
    await tx.$queryRaw`SELECT pm.id FROM project_members pm JOIN projects p ON p.id = pm.project_id
      JOIN users u ON u.id = pm.user_id JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = p.org_id
      WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid FOR SHARE OF pm, u, m`;
    const member = (await effectiveProjectGrants(tx, projectId, userId)).get(userId);
    if (!member || member.projectRole === "client") {
      throw new AppError(400, "Owner must be an active internal project member", "truth_inbox_owner_invalid");
    }
  }

  private validateFutureDate(raw: string, required: boolean) {
    const date = new Date(raw);
    const now = Date.now();
    if (Number.isNaN(date.getTime()) || date.getTime() <= now) {
      throw new AppError(400, required ? "Snooze end time must be in the future" : "Defer end time must be in the future", "truth_inbox_until_invalid");
    }
    if (date.getTime() > now + 365 * 24 * 60 * 60 * 1000) {
      throw new AppError(400, "Inbox items cannot be deferred or snoozed for more than one year", "truth_inbox_until_too_far");
    }
    return date;
  }

  private async upsertState(
    tx: Prisma.TransactionClient,
    projectId: string,
    actor: Actor,
    item: TruthInboxItem,
    action: TruthInboxAction,
    values: StateChanges,
    prior: InboxStateRow
  ) {
    const update = {
      ...(!prior ? { status: "active", assignedUserId: null, clarificationNote: null, clarificationRequestedAt: null,
        clarificationRequestedByUserId: null, deferredUntil: null, snoozedUntil: null, timelineEventRef: null, proposalId: null } : {}),
      sourceFingerprint: item.sourceFingerprint,
      lastActionType: action,
      actorUserId: actor.userId,
      ...(values.status !== undefined ? { status: values.status } : {}),
      ...(values.assignedUserId !== undefined ? { assignedUserId: values.assignedUserId } : {}),
      ...(values.clarificationNote !== undefined ? { clarificationNote: values.clarificationNote } : {}),
      ...(values.clarificationRequestedAt !== undefined ? { clarificationRequestedAt: values.clarificationRequestedAt } : {}),
      ...(values.clarificationRequestedByUserId !== undefined ? { clarificationRequestedByUserId: values.clarificationRequestedByUserId } : {}),
      ...(values.deferredUntil !== undefined ? { deferredUntil: values.deferredUntil } : {}),
      ...(values.snoozedUntil !== undefined ? { snoozedUntil: values.snoozedUntil } : {}),
      ...(values.timelineEventRef !== undefined ? { timelineEventRef: values.timelineEventRef } : {}),
      ...(values.proposalId !== undefined ? { proposalId: values.proposalId } : {})
    };
    return tx.truthInboxItemState.upsert({
      where: { projectId_sourceType_sourceId: { projectId, sourceType: item.sourceType, sourceId: item.sourceId } },
      create: {
        orgId: actor.orgId,
        projectId,
        sourceType: item.sourceType,
        sourceId: item.sourceId,
        sourceFingerprint: item.sourceFingerprint,
        status: values.status ?? "active",
        assignedUserId: values.assignedUserId ?? null,
        clarificationNote: values.clarificationNote ?? null,
        clarificationRequestedAt: values.clarificationRequestedAt ?? null,
        clarificationRequestedByUserId: values.clarificationRequestedByUserId ?? null,
        deferredUntil: values.deferredUntil ?? null,
        snoozedUntil: values.snoozedUntil ?? null,
        timelineEventRef: values.timelineEventRef ?? null,
        proposalId: values.proposalId ?? null,
        lastActionType: action,
        actorUserId: actor.userId
      },
      update,
      include: stateInclude(projectId, actor.orgId)
    });
  }

  private async promoteToTimeline(tx: Prisma.TransactionClient, projectId: string, item: TruthInboxItem, actor: Actor, lineage: Lineage) {
    const link = item.sourceType === "connector" ? null : sourceRef(item.sourceType, item.sourceId);
    return this.betaTimelineService.createManualEvent(projectId, actor.userId, {
      title: !link ? connectorMaintenance.title : `Truth Inbox: ${item.title}`.slice(0, 255),
      description: !link ? connectorMaintenance.description : `${item.description}\n\nEvidence: ${item.evidence.map((evidence) => evidence.label).join("; ") || "No direct citation stored"}`,
      source: "manual",
      sourceRef: link?.id,
      eventType: "note",
      tier: link && (item.severity === "critical" || item.severity === "high") ? "milestone" : "atomic",
      linkedRefType: link?.kind,
      linkedRefId: link?.id
    }, { lineage, tx });
  }

  private async createReviewItem(tx: Prisma.TransactionClient, projectId: string, item: TruthInboxItem, actor: Actor, origin: Lineage) {
    const maintenance = item.sourceType === "connector";
    const evidenceRefs = maintenance ? [] : item.evidence.map((evidence) => evidence.id);
    const __lineage = await sealLineage(tx, projectId, actor.userId, origin.refs);
    await sealProjectLineage(tx, projectId, __lineage.refs);
    const proposal = await tx.specChangeProposal.create({
      data: {
        projectId,
        title: maintenance ? connectorMaintenance.title : `Truth Inbox review: ${item.title}`.slice(0, 255),
        summary: maintenance ? connectorMaintenance.description : item.description,
        proposalType: maintenance ? "clarification" : item.category === "decision_conflicts" ? "contradiction_resolution" : item.category === "spec_drift" ? "requirement_change" : "clarification",
        status: "needs_review",
        // These signals reference the authorized review or finding, not raw message links.
        sourceMessageCount: 0,
        lineageJson: { __lineage },
        newUnderstandingJson: maintenance
          ? { source: "truth_inbox_connector_check", proposedReviewOnly: true }
          : { source: "truth_inbox", itemId: item.id, proposedReviewOnly: true },
        impactSummaryJson: maintenance ? { limitations: [connectorMaintenance.description] } : { severity: item.severity, confidence: item.confidence, limitations: item.limitations } as Prisma.InputJsonValue,
        externalEvidenceRefsJson: evidenceRefs
      }
    });
    await this.auditService.recordWithClient(tx, { orgId: actor.orgId, projectId, actorUserId: actor.userId, eventType: "truth_inbox.review_item_created", entityType: "truth_inbox_item", entityId: item.id, payload: { proposalId: proposal.id, autoAccepted: false } });
    return { proposal, autoAccepted: false };
  }

  private async recordActionAudit(projectId: string, item: TruthInboxItem, action: TruthInboxAction, actor: Actor,
    payload: Record<string, unknown>, tx?: Prisma.TransactionClient) {
    const entry = {
      orgId: actor.orgId,
      projectId,
      actorUserId: actor.userId,
      eventType: `truth_inbox.${action}`,
      entityType: "truth_inbox_item",
      entityId: item.id,
      payload: { sourceType: item.sourceType, ...payload }
    };
    if (tx) await this.auditService.recordWithClient(tx, entry);
    else await this.auditService.record(entry);
  }

}

function itemKey(sourceType: string, sourceId: string) {
  if (!SOURCE_TYPES.has(sourceType as TruthInboxSourceType)) throw new AppError(400, "Invalid Truth Inbox source", "truth_inbox_source_invalid");
  return `${sourceType}:${sourceId}`;
}

function effectiveStatus(sourceStatus: TruthInboxStatus, state?: InboxStateRow): TruthInboxStatus {
  if (sourceStatus !== "active") return sourceStatus;
  if (!state) return "active";
  if (state.status === "snoozed" && state.snoozedUntil && state.snoozedUntil.getTime() <= Date.now()) return "active";
  if (state.status === "deferred" && state.deferredUntil && state.deferredUntil.getTime() <= Date.now()) return "active";
  return state.status as TruthInboxStatus;
}

function normalizeSuggestionStatus(status: string): TruthInboxStatus {
  return ["dismissed", "resolved", "converted_to_review", "converted_to_timeline"].includes(status)
    ? status as TruthInboxStatus
    : "active";
}

// The queue preview may be abbreviated. Decisions require the full proposed
// wording and the same linked decision that is protected by the snapshot.
function proposalWording(row: { status: string; summary: string; newUnderstandingJson: unknown; decisionRecord?: { statement?: string } | null }) {
  const text = [row.summary];
  const next = row.newUnderstandingJson;
  if (typeof next === "string") text.push(next);
  else for (const [key, value] of Object.entries(asRecord(next))) {
    if (typeof value === "string" && ["content", "text", "wording", "summary", "decision", "statement", "requirement", "description", "understanding"].includes(key)) {
      text.push(value);
    }
  }
  // A pending approval can also promote the linked decision. A past
  // approval must not attribute an earlier decision to the later edit.
  if (row.status !== "accepted" && row.decisionRecord?.statement) text.push(row.decisionRecord.statement);
  return [...new Set(text.filter(part => part?.trim()))];
}

function firstWording(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value : null;
  const row = asRecord(value);
  for (const key of ["content", "text", "statement", "requirement", "wording", "summary", "description", "decision", "understanding"]) {
    if (typeof row[key] === "string" && row[key].trim()) return row[key];
  }
  return null;
}

function evidenceFromProposalLink(link: any): TruthInboxEvidence {
  const target = link.linkType === "message"
    ? { targetType: "message", targetRef: { messageId: link.linkRefId } }
    : link.linkType === "thread"
      ? { targetType: "thread", targetRef: { threadId: link.linkRefId } }
      : link.linkType === "document_section"
        ? { targetType: "live_doc_section", targetRef: { sectionKey: `doc:${link.linkRefId}`, documentSectionId: link.linkRefId } }
        : link.linkType === "brain_node"
          ? { targetType: "product_brain_node", targetRef: { brainNodeId: link.linkRefId } }
          : null;
  return {
    id: `${link.linkType}:${link.linkRefId}`,
    source: link.linkType,
    label: `${String(link.relationship).replace(/_/g, " ")} ${String(link.linkType).replace(/_/g, " ")}`,
    excerpt: null,
    occurredAt: link.createdAt?.toISOString?.() ?? null,
    openTarget: target
  };
}

function proposalCategory(proposalType: string): TruthInboxCategory {
  if (proposalType === "requirement_change") return "spec_drift";
  if (proposalType === "clarification") return "missing_evidence";
  return "decision_conflicts";
}

function fdeCategory(findingType: string, findingSubType: string): TruthInboxCategory {
  if (findingType === "safe_to_touch") return "safe_to_touch";
  if (findingType === "duplicate_work") return "stalled_work";
  if (findingType === "conflict" && /decision|truth|requirement/i.test(findingSubType)) return "decision_conflicts";
  if (findingType === "conflict") return "merge_conflicts";
  return "risk_flags";
}

function normalizeFdeSeverity(value: unknown): TruthInboxSeverity {
  if (value === "blocking") return "critical";
  if (value === "watch") return "high";
  return "low";
}

function normalizeFdeConfidence(value: unknown) {
  return ({ exact: 0.98, high: 0.85, medium: 0.68, low: 0.4, unknown: 0.25 } as Record<string, number>)[String(value)] ?? 0.5;
}

function normalizeSeverity(value: unknown, fallback: TruthInboxSeverity): TruthInboxSeverity {
  return ["low", "medium", "high", "critical"].includes(String(value)) ? value as TruthInboxSeverity : fallback;
}

function normalizeConfidence(value: unknown, fallback: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return number > 1 ? number / 100 : number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asStringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asObjectArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
}

function stringOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value : null;
}

function openTarget(value: unknown) {
  const record = asRecord(value);
  const targetType = typeof record.targetType === "string" ? record.targetType : typeof record.target_type === "string" ? record.target_type : null;
  const targetRef = asRecord(record.targetRef ?? record.target_ref);
  return targetType && Object.keys(targetRef).length > 0 ? { targetType, targetRef } : null;
}

function severityRank(value: TruthInboxSeverity) {
  return ({ low: 1, medium: 2, high: 3, critical: 4 } as const)[value];
}

function compareItems(left: TruthInboxItem, right: TruthInboxItem) {
  return severityRank(right.severity) - severityRank(left.severity)
    || new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime()
    || left.id.localeCompare(right.id);
}

function encodeCursor(item: TruthInboxItem) {
  return Buffer.from(JSON.stringify({ severity: severityRank(item.severity), updatedAt: item.updatedAt, id: item.id })).toString("base64url");
}

function countBy<T extends TruthInboxItem, K extends "category" | "status">(items: T[], key: K) {
  return items.reduce<Record<string, number>>((counts, item) => {
    const value = item[key];
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}

function clamp(value: number) {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function sourceSelections(item: TruthInboxItem) {
  const selected = new Set<string>();
  for (const source of item.sourceLabels) {
    if (/github|engineering|fde/i.test(source)) selected.add("github");
    else if (/document|drive/i.test(source)) selected.add("documents");
    else if (/notion/i.test(source)) selected.add("notion");
    else if (/message|thread|slack|teams|communication/i.test(source)) selected.add("communications");
    else if (/timeline|event/i.test(source)) selected.add("timeline");
    else if (/brain|live_doc/i.test(source)) selected.add("live_doc");
    else if (/member|responsibil/i.test(source)) selected.add("team");
    else if (/vscode|agent/i.test(source)) selected.add("vscode");
  }
  return Array.from(selected);
}
