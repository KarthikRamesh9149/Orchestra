import {
  assertProposalLineage,
  authorizeLineage,
  authorizeProjectLineage,
  proposalLineage,
  sealLineage,
  unavailableEvidence,
  type LineageRef
} from "../../lib/retrieval/lineage.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";
import { requireApprovalWording } from "./approval-wording.js";
import { requireReviewedSection, sealProposalReview } from "./manual-section-review.js";
import { applyDraftDecision, draftConflict, isLiveDocEdit, liveDocProposalPredicate, lockSectionOverlay, matchesDraft } from "./decision-draft.js";
import { bindRevision } from "../../lib/retrieval/revision-identity.js";
import { withMembershipManager } from "../projects/membership-authority.js";
import { sealShared } from "../live-doc/access.js";
import { lockProposalSnapshot, proposalReviewDigest, reviewConflict, type ProposalWithEvidence } from "./decision-snapshot.js";
import { lockDecisionAuthority } from "./decision-authority.js";
import { liveDocProjection, stageDecisionProjection } from "./decision-projection.js";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import { PostgresJobDispatcher } from "../../lib/jobs/postgres.js";
import type { ApplyAttempt, JobDispatcher } from "../../lib/jobs/types.js";
import { checkDecisionTarget, lockDecisionAttempt, lockDecisionTrigger } from "../../lib/jobs/decision-attempt.js";
import { lockRefreshProject } from "../../lib/jobs/source-refresh.js";
import { JobNames } from "../../lib/jobs/types.js";
import { AuditService } from "../audit/service.js";
import { requireProjectedChange } from "../brain/projection.js";
import { BrainService } from "../brain/service.js";
import { ProjectService } from "../projects/service.js";
import { Prisma, type LiveDocSectionDraft, type PrismaClient } from "@prisma/client";

function linkRefIds(proposal: { links?: Array<{ linkType: string; linkRefId: string }> }, linkType: string) {
  return Array.from(
    new Set((proposal.links ?? []).filter((link) => link.linkType === linkType).map((link) => link.linkRefId))
  );
}

function proposalView(row: ProposalWithEvidence) {
  const { lineageJson: _seal, ...proposal } = row;
  // Lineage may contain indirect source IDs the client never requested.
  // An independent decision remains available through its own authorized reads.
  if (proposal.decisionRecord && proposal.decisionRecord.projectId !== proposal.projectId) {
    throw unavailableEvidence();
  }
  return { ...proposal, reviewDigest: proposalReviewDigest(row) };
}

type ProposalInput = {
  title: string;
  summary: string;
  proposalType: "requirement_change" | "decision_change" | "clarification" | "contradiction_resolution";
  oldUnderstanding?: Record<string, unknown>;
  newUnderstanding?: Record<string, unknown>;
  impactSummary?: Record<string, unknown>;
  affectedDocumentSectionIds: string[];
  affectedBrainNodeIds: string[];
  communicationMessageIds: string[];
  externalEvidenceRefs: string[];
};

async function prepareProposal(tx: Prisma.TransactionClient, projectId: string, actorUserId: string, input: ProposalInput,
  sourcePins: readonly LineageRef[] = []) {
  const links = [
    ...input.affectedDocumentSectionIds.map(linkRefId => ({
      projectId, linkRefId, linkType: "document_section" as const, relationship: "affected" as const
    })),
    ...input.affectedBrainNodeIds.map(linkRefId => ({
      projectId, linkRefId, linkType: "brain_node" as const, relationship: "affected" as const
    })),
    ...input.communicationMessageIds.map(linkRefId => ({
      projectId, linkRefId, linkType: "message" as const, relationship: "source" as const
    }))
  ];
  const refs = [...sourcePins, ...links.map(({ linkType, linkRefId }) => ({ kind: linkType, id: linkRefId }))];
  const review = await sealProposalReview(tx, projectId, actorUserId, {
    links, oldUnderstandingJson: input.oldUnderstanding, newUnderstandingJson: input.newUnderstanding,
    impactSummaryJson: input.impactSummary
  }, refs);
  const data = {
    title: input.title,
    summary: input.summary,
    proposalType: input.proposalType,
    status: "needs_review" as const,
    sourceMessageCount: input.communicationMessageIds.length,
    ...review,
    newUnderstandingJson: input.newUnderstanding as object | undefined,
    impactSummaryJson: input.impactSummary as object | undefined,
    externalEvidenceRefsJson: input.externalEvidenceRefs
  };
  return { data, links };
}

// Internal side effects run after the guarded decision claim, before
// terminal lineage verification and before queue dispatch.
type DecisionEffect = (tx: Prisma.TransactionClient) => Promise<void>;

// A direct decision also resolves the corresponding inbox item. Carry
// assignments only from the exact draft that was just claimed. The proposal
// and its links stay locked until this write and the final source check finish.
async function resolveInboxState(tx: Prisma.TransactionClient, orgId: string, actorUserId: string,
  proposal: ProposalWithEvidence, action: "accept" | "reject") {
  const { projectId, id } = proposal;
  const prior = proposalReviewDigest(proposal);
  const [state] = await tx.$queryRaw<Array<{ stateId: string }>>`
    SELECT id AS "stateId" FROM truth_inbox_item_states
    WHERE project_id = ${projectId}::uuid AND org_id = ${orgId}::uuid
      AND source_type = 'proposal' AND source_id = ${id} AND source_fingerprint = ${prior}
    FOR UPDATE`;
  if (!state?.stateId) return;
  const decided = await tx.specChangeProposal.findFirstOrThrow({
    where: { id, projectId }, include: { links: true, decisionRecord: true }
  });
  await tx.truthInboxItemState.update({
    where: { id: state.stateId },
    data: { sourceFingerprint: proposalReviewDigest(decided), status: "resolved", actorUserId, lastActionType: action }
  });
}

export class ChangeProposalService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly jobs: JobDispatcher,
    private readonly projectService: ProjectService,
    private readonly brainService: BrainService,
    private readonly auditService: AuditService,
    private readonly env?: Pick<AppEnv, "BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS" | "BETA_COMMUNICATION_AUTO_APPLY_ENABLED">
  ) {}

  async list(projectId: string, actorUserId: string) {
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const rows = await this.prisma.specChangeProposal.findMany({
      where: {
        projectId
      },
      include: {
        links: true,
        decisionRecord: true
      },
      orderBy: {
        createdAt: "desc"
      }
    });
    const allowed = await authorizeLineage(this.prisma, projectId, actorUserId, rows.map(row => proposalLineage(projectId, row)));
    return rows.filter((row, index) => allowed[index] &&
      (!row.decisionRecord || row.decisionRecord.projectId === projectId)).map(proposalView);
  }

  async get(projectId: string, proposalId: string, actorUserId: string) {
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const proposal = await this.prisma.specChangeProposal.findFirstOrThrow({
      where: {
        id: proposalId,
        projectId
      },
      include: {
        links: true,
        decisionRecord: true
      }
    });
    await assertProposalLineage(this.prisma, projectId, actorUserId, proposal);
    return proposalView(proposal);
  }

  async create(
    projectId: string,
    actorUserId: string,
    input: ProposalInput
  ) {
    await this.projectService.ensureProjectManager(projectId, actorUserId);

    await this.validateLinkTargets(projectId, input);
    const proposal = await withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
      const { data, links } = await prepareProposal(tx, projectId, actorUserId, input);
      const created = await tx.specChangeProposal.create({ data: { projectId, ...data } });
      if (links.length) {
        await tx.specChangeLink.createMany({
          data: links.map(link => ({ ...link, specChangeProposalId: created.id }))
        });
      }
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId, projectId, actorUserId,
        eventType: "change_proposal_created", entityType: "spec_change_proposal", entityId: created.id, payload: { proposalType: input.proposalType }
      });
      const stored = await tx.specChangeProposal.findFirstOrThrow({
        where: { id: created.id, projectId }, include: { links: true, decisionRecord: true }
      });
      await assertProposalLineage(tx, projectId, actorUserId, stored);
      return created;
    });

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "change_proposal_created");

    return this.get(projectId, proposal.id, actorUserId);
  }

  async createOrUpdateSystemProposal(
    projectId: string,
    actorUserId: string,
    input: ProposalInput & { existingProposalId?: string | null }
  ) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    if (member.projectRole === "client") {
      throw new AppError(403, "Clients cannot create internal proposals", "change_proposal_access_denied");
    }

    await this.validateLinkTargets(projectId, input);
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId } });

    const result = await this.prisma.$transaction(tx =>
      this.stageSystemProposal(tx, projectId, project.orgId, actorUserId, input));
    return this.finishSystemProposal(projectId, actorUserId, result);
  }

  // A Live Doc editor calls this inside the same transaction as its draft,
  // revision, comment and audit. The proposal is claimed before the draft,
  // in the same order used by approval and rejection.
  async stageSystemProposal(
    tx: Prisma.TransactionClient, projectId: string, orgId: string, actorUserId: string,
    input: ProposalInput & { existingProposalId?: string | null }, sourcePins: readonly LineageRef[] = [],
    draft?: LiveDocSectionDraft
  ) {
    const existing = input.existingProposalId
      ? await tx.specChangeProposal.findFirst({ where: { id: input.existingProposalId, projectId } })
      : null;
    const canUpdate = existing && (existing.status === "detected" || existing.status === "needs_review");
    if (draft && (!existing || !matchesDraft(existing, draft))) throw draftConflict();
    if (canUpdate && isLiveDocEdit(existing) && !draft) throw draftConflict();
    const { data, links } = await prepareProposal(tx, projectId, actorUserId, input, sourcePins);
    let id: string;
    if (canUpdate) {
      const claimed = await tx.specChangeProposal.updateMany({
        where: { id: existing.id, projectId, status: existing.status, updatedAt: existing.updatedAt,
          ...liveDocProposalPredicate(existing) },
        data
      });
      if (claimed.count !== 1) {
        throw new AppError(409, "Proposal changed during refresh. Reload before updating.", "proposal_state_changed");
      }
      id = existing.id;
      await tx.specChangeLink.deleteMany({ where: { specChangeProposalId: id } });
    } else {
      id = (await tx.specChangeProposal.create({ data: { projectId, ...data } })).id;
    }
    if (links.length) {
      await tx.specChangeLink.createMany({ data: links.map(link => ({ ...link, specChangeProposalId: id })) });
    }
    const eventType = canUpdate ? "change_proposal_updated" : "change_proposal_created";
    await this.auditService.recordWithClient(tx, {
      orgId, projectId, actorUserId, eventType, entityType: "spec_change_proposal", entityId: id,
      payload: { source: "live_doc" }
    });
    return { id, eventType };
  }

  async finishSystemProposal(projectId: string, actorUserId: string, staged: { id: string; eventType: string }) {
    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, staged.eventType);
    return this.get(projectId, staged.id, actorUserId);
  }

  async accept(projectId: string, proposalId: string, actorUserId: string, reviewedDigest?: string, effect?: DecisionEffect) {
    await this.projectService.ensureProjectTruthApprover(projectId, actorUserId);

    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId } });
    const proposal = await this.prisma.specChangeProposal.findFirstOrThrow({
      where: {
        id: proposalId,
        projectId
      },
      include: {
        links: true,
        decisionRecord: true
      }
    });

    if (reviewedDigest !== undefined && reviewedDigest !== proposalReviewDigest(proposal)) throw reviewConflict();
    if (proposal.decisionRecord && proposal.decisionRecord.projectId !== projectId) {
      throw new AppError(409, "Linked decision changed during review", "proposal_decision_changed");
    }
    const resolvedWording = requireApprovalWording(proposal);
    if (proposal.status === "accepted") {
      if (!hasRecordedApproval(proposal)) {
        throw new AppError(409, "Proposal has no recorded approval", "proposal_approval_missing");
      }
      if (this.shouldApplyAcceptedProposalToProductBrain(proposal) &&
          (!proposal.acceptedBrainVersionId || this.jobs instanceof PostgresJobDispatcher || this.jobs.enqueueProjection)) {
        const dispatch = await this.prisma.$transaction(async tx => {
          const current = await lockProposalSnapshot(tx, proposal);
          await lockDecisionAuthority(tx, projectId, project.orgId, actorUserId);
          await assertProposalLineage(tx, projectId, actorUserId, proposal);
          const applied = current.acceptedBrainVersionId ? { versionId: current.acceptedBrainVersionId, acceptedBy: current.acceptedBy! } : undefined;
          if (applied) {
            const version = await tx.artifactVersion.findFirst({
              where: { id: applied.versionId, projectId, artifactType: "product_brain",
                status: { in: ["accepted", "superseded"] }, acceptedAt: { not: null } },
              select: { payloadJson: true }
            });
            requireProjectedChange(version?.payloadJson, current);
          }
          const send = await stageDecisionProjection(tx, this.jobs, projectId, proposalId, true, applied);
          await assertProposalLineage(tx, projectId, actorUserId, proposal);
          return send;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
        await dispatch?.(this.prisma);
        if (!proposal.acceptedBrainVersionId) {
          await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "change_proposal_accepted_retry");
        }
      }
      return this.get(projectId, proposalId, actorUserId);
    }

    if (proposal.status === "superseded") {
      throw new AppError(409, "Superseded proposal can no longer be accepted", "proposal_not_acceptable");
    }

    const hasSourceEvidence =
      proposal.sourceMessageCount > 0 || (Array.isArray(proposal.externalEvidenceRefsJson) &&
        proposal.externalEvidenceRefsJson.some(ref => typeof ref === "string" && ref.trim().length > 0));
    const hasAffectedSections = proposal.links.some((link) => link.linkType === "document_section");
    const hasAffectedNodes = proposal.links.some((link) => link.linkType === "brain_node");
    if (!hasSourceEvidence || !hasAffectedSections || (this.requireBrainNodeLinksForAcceptance(proposal) && !hasAffectedNodes)) {
      throw new AppError(
        422,
        "Proposal is missing provenance-critical links required for acceptance",
        "proposal_missing_provenance"
      );
    }
    await this.validatePersistedProposalLinks(projectId, proposal);

    const dispatch = await this.prisma.$transaction(async (tx) => {
      await lockProposalSnapshot(tx, proposal);
      const acceptedAt = new Date();
      const claimed = await tx.specChangeProposal.updateMany({
        where: {
          id: proposalId,
          projectId,
          status: proposal.status,
          ...(proposal.updatedAt ? { updatedAt: proposal.updatedAt } : {})
        },
        data: {
          status: "accepted",
          acceptedBy: actorUserId,
          acceptedAt
        }
      });
      if (claimed.count !== 1) {
        throw new AppError(409, "Proposal changed while it was being reviewed; reload before deciding", "proposal_state_changed");
      }
      const approval = await lockDecisionAuthority(tx, projectId, project.orgId, actorUserId);
      await assertProposalLineage(tx, projectId, actorUserId, proposal);
      let decisionRecordId = proposal.decisionRecordId;
      let promotionInputs: LineageRef[] = [];
      const { replacement, explicit: wording } = resolvedWording;
      if (proposal.proposalType === "decision_change") {
        if (decisionRecordId && proposal.decisionRecord?.status === "accepted") {
          // Preserve the independent historical approval. Its complete
          // identity is locked and checked above, including its attribution.
          if (!hasRecordedApproval(proposal.decisionRecord)) {
            throw new AppError(409, "Linked decision changed during review", "proposal_decision_changed");
          }
        } else if (decisionRecordId) {
          // An open candidate may depend on other proposals' sources. After
          // promotion its own record becomes independently readable, so keep
          // the original transitive inputs for the final authorization check.
          const candidate = await sealLineage(tx, projectId, actorUserId, [
            { kind: "proposal_decision", id: decisionRecordId }
          ]);
          promotionInputs = candidate.refs.filter(pin => pin.kind !== "proposal_decision" || pin.id !== decisionRecordId);
          const decision = await tx.decisionRecord.updateMany({
            where: {
              id: decisionRecordId,
              projectId,
              status: { in: ["open", "rejected"] },
              ...(proposal.decisionRecord ? { updatedAt: proposal.decisionRecord.updatedAt } : {})
            },
            data: {
              status: "accepted",
              ...(wording ? { statement: wording } : {}),
              acceptedBy: actorUserId,
              acceptedAt,
              sourceSummary:
                proposal.sourceMessageCount > 0
                  ? `Accepted from ${proposal.sourceMessageCount} linked communication messages`
                  : "Accepted from explicit external evidence refs"
            }
          });
          if (decision.count !== 1) {
            throw new AppError(409, "Linked decision changed during review", "proposal_decision_changed");
          }
        } else {
          const decision = await tx.decisionRecord.create({
            data: {
              projectId,
              title: proposal.title,
              statement: wording ?? proposal.summary,
              status: "accepted",
              sourceSummary:
                proposal.sourceMessageCount > 0
                  ? `Accepted from ${proposal.sourceMessageCount} linked communication messages`
                  : "Accepted from explicit external evidence refs",
              acceptedBy: actorUserId,
              acceptedAt
            }
          });
          decisionRecordId = decision.id;
        }
      }

      await tx.specChangeProposal.update({
        where: { id: proposalId },
        data: {
          decisionRecordId
        }
      });

      const approved = { ...proposal, decisionRecordId, decisionRecord: undefined };
      if (!(await applyDraftDecision(tx, approved, actorUserId, "accepted")) && replacement) {
        const current = await lockSectionOverlay(tx, projectId, actorUserId, replacement.id);
        requireReviewedSection(proposal, current);
        const { section, key, prior, createdAt } = current;
        const sources = proposalLineage(projectId, approved);
        if (!sources) throw unavailableEvidence();
        const pins = await sealShared(tx, projectId, actorUserId, [
          { kind: "document_section", id: section.id },
          { kind: "document_version", id: section.documentVersionId },
          ...(prior ? [prior.ref] : [{ kind: "document_passage", id: section.id }]), ...sources
        ]);
        promotionInputs.push(...pins.refs);
        const eventKey = "live-doc-proposal-accepted:" + proposalId;
        await tx.liveDocSectionRevision.upsert({
          where: { eventKey }, update: {},
          create: bindRevision({
            projectId, sectionKey: key, artifactVersionId: null, proposalId, actorUserId,
            eventType: "proposal_accepted", eventKey, lineageJson: { __lineage: pins },
            createdAt,
            previousContent: prior?.content ?? section.normalizedText, nextContent: replacement.text,
            changeSummary: `Accepted proposal for ${section.headingPath.join(" > ") || section.anchorId}`,
            sourceDocumentId: section.documentVersion.documentId, sourceDocumentVersionId: section.documentVersionId,
            documentSectionId: section.id, anchorId: section.anchorId
          })
        });
      }

      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "change_proposal_accepted",
        entityType: "spec_change_proposal",
        entityId: proposalId,
        payload: {
          acceptedByUserId: actorUserId,
          acceptedByAuthority: approval.authority,
          delegatedApproverGrantId: approval.delegatedApproverGrantId,
          proposalId,
          affectedDocumentSectionIds: linkRefIds(proposal, "document_section"),
          affectedBrainNodeIds: linkRefIds(proposal, "brain_node"),
          sourceMessageIds: linkRefIds(proposal, "message"),
          sourceThreadIds: linkRefIds(proposal, "thread")
        }
      });
      const send = this.shouldApplyAcceptedProposalToProductBrain(proposal)
        ? await stageDecisionProjection(tx, this.jobs, projectId, proposalId, false) : undefined;
      // The audit or local queue insert may have waited while a source was
      // withdrawn. Authority rows remain locked. Recheck the live session and
      // sources using fresh statements before allowing any effect to commit.
      if (effect) await effect(tx);
      else await resolveInboxState(tx, project.orgId, actorUserId, proposal, "accept");
      if (promotionInputs.length) await sealLineage(tx, projectId, actorUserId, promotionInputs);
      await assertProposalLineage(tx, projectId, actorUserId, approved);
      return send;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    await dispatch?.(this.prisma);

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "change_proposal_accepted");

    return this.get(projectId, proposalId, actorUserId);
  }

  async reject(projectId: string, proposalId: string, actorUserId: string, reviewedDigest?: string, effect?: DecisionEffect) {
    await this.projectService.ensureProjectTruthApprover(projectId, actorUserId);
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId } });

    const proposal = await this.prisma.specChangeProposal.findFirstOrThrow({
      where: { id: proposalId, projectId },
      include: { links: true, decisionRecord: true }
    });

    if (reviewedDigest !== undefined && reviewedDigest !== proposalReviewDigest(proposal)) throw reviewConflict();
    if (proposal.decisionRecord && proposal.decisionRecord.projectId !== projectId) {
      throw new AppError(409, "Linked decision changed during review", "proposal_decision_changed");
    }
    if (proposal.status === "accepted") {
      throw new AppError(409, "Accepted proposals cannot be rejected", "accepted_proposal_cannot_be_rejected");
    }

    if (proposal.status === "superseded") {
      throw new AppError(409, "Superseded proposal can no longer be rejected", "proposal_not_rejectable");
    }
    if (proposal.status === "rejected") {
      return this.get(projectId, proposalId, actorUserId);
    }

    await this.prisma.$transaction(async (tx) => {
      await lockProposalSnapshot(tx, proposal);
      const claimed = await tx.specChangeProposal.updateMany({
        where: {
          id: proposalId,
          projectId,
          status: proposal.status,
          ...(proposal.updatedAt ? { updatedAt: proposal.updatedAt } : {})
        },
        data: {
          status: "rejected"
        }
      });
      if (claimed.count !== 1) {
        throw new AppError(409, "Proposal changed while it was being reviewed; reload before deciding", "proposal_state_changed");
      }

      const approval = await lockDecisionAuthority(tx, projectId, project.orgId, actorUserId);
      await assertProposalLineage(tx, projectId, actorUserId, proposal);
      await applyDraftDecision(tx, proposal, actorUserId, "rejected");

      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "change_proposal_rejected",
        entityType: "spec_change_proposal",
        entityId: proposalId,
        payload: {
          rejectedByUserId: actorUserId,
          rejectedByAuthority: approval.authority,
          delegatedApproverGrantId: approval.delegatedApproverGrantId,
          proposalId,
          affectedDocumentSectionIds: linkRefIds(proposal, "document_section"),
          affectedBrainNodeIds: linkRefIds(proposal, "brain_node"),
          sourceMessageIds: linkRefIds(proposal, "message"),
          sourceThreadIds: linkRefIds(proposal, "thread")
        }
      });
      if (effect) await effect(tx);
      else await resolveInboxState(tx, project.orgId, actorUserId, proposal, "reject");
      await assertProposalLineage(tx, projectId, actorUserId, proposal);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "change_proposal_rejected");

    return this.get(projectId, proposalId, actorUserId);
  }

  async applyAcceptedProposal(projectId: string, proposalId: string, decision?: ApplyAttempt) {
    if (decision) {
      if (!this.jobs.enqueueProjection) throw unavailableEvidence();
      checkDecisionTarget(decision, projectId, proposalId);
    }
    const proposal = await this.prisma.specChangeProposal.findFirst({
      where: {
        id: proposalId,
        projectId,
        status: "accepted"
      },
      include: {
        links: true,
        decisionRecord: true
      }
    });

    if (!proposal) {
      throw new AppError(404, "Accepted proposal not found", "accepted_proposal_not_found");
    }
    if (!proposal.acceptedBy || !proposal.acceptedAt) {
      throw new AppError(409, "Proposal has no recorded approval", "proposal_approval_missing");
    }
    requireApprovalWording(proposal);
    if (!this.shouldApplyAcceptedProposalToProductBrain(proposal)) {
      await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "accepted_change_recorded", { decision });
      return proposal;
    }

    const checkSources = async () => {
      // Only shared, currently authorized evidence may reach a queued
      // projection. The original approver's membership is historical.
      const [permitted] = await authorizeProjectLineage(this.prisma, projectId, [proposalLineage(projectId, proposal)]);
      if (!permitted) throw unavailableEvidence();
    };
    // The shared handoff commits after graph and Product Brain publication.
    // Acquire the same ordered locks again, including on replay of a link.
    const lockHandoff = async (tx: Prisma.TransactionClient) => {
      if (!decision) return;
      await lockDecisionTrigger(tx, decision);
      await lockRefreshProject(tx, projectId);
      await lockDecisionAttempt(tx, decision);
    };
    const sendHandoff = async (send: Awaited<ReturnType<typeof stageDecisionProjection>>) => {
      if (!send) return;
      if (!decision) return send(this.prisma);
      // The child receipt has committed. Fence the bounded broker send
      // separately so an acknowledgment can never expose an absent row.
      const failure = await this.prisma.$transaction(async tx => {
        try { await send(tx); }
        catch (error) { return { error }; } // Keep a conditional dispatch failure receipt.
      }, { timeout: 30_000 });
      if (failure) throw failure.error;
    };
    if (proposal.acceptedBrainVersionId) {
      const existing = await this.prisma.artifactVersion.findFirst({
        where: { id: proposal.acceptedBrainVersionId, projectId, artifactType: "product_brain" }
      });
      if (!existing?.acceptedAt || !["accepted", "superseded"].includes(existing.status)) {
        throw new AppError(409, "Recorded projection is unavailable", "proposal_projection_mismatch");
      }
      await checkSources();
      requireProjectedChange(existing.payloadJson, proposal);
      if (this.jobs.enqueueProjection) {
        // A previous attempt may have committed the version and then lost its
        // Redis connection before publishing the durable follow-on job.
        const applied = { versionId: existing.id, acceptedBy: proposal.acceptedBy };
        const dispatch = decision ? await this.prisma.$transaction(async tx => {
          await lockHandoff(tx);
          return stageDecisionProjection(tx, this.jobs, projectId, proposalId, true, applied, decision);
        }) : await stageDecisionProjection(this.prisma, this.jobs, projectId, proposalId, true, applied);
        await sendHandoff(dispatch);
      }
      return existing;
    }

    await checkSources();
    const shouldRefreshGraph = proposal.links.some(
      (link) => link.linkType === "brain_node" || link.linkType === "document_section"
    );

    if (shouldRefreshGraph) {
      // The approval job owns this synchronous graph/product rebuild and
      // stages its proposal-specific Live Doc only after the version is linked.
      if (decision) await this.brainService.generateBrainGraph(projectId, undefined, undefined, "approval", decision);
      else await this.brainService.generateBrainGraph(projectId, undefined, undefined, "approval");
    }

    const productBrain = decision
      ? await this.brainService.generateProductBrain(projectId, undefined, proposalId, undefined, decision)
      : await this.brainService.generateProductBrain(projectId, undefined, proposalId);
    await checkSources();
    requireProjectedChange(productBrain.payloadJson, proposal);
    const link = async (tx: Prisma.TransactionClient) => {
      // On a shared worker the returned version can change between generation
      // and this SQL handoff. Hold the stored body stable through the link.
      const [stored] = await tx.$queryRaw<Array<{ payloadJson: Prisma.JsonValue }>>`
        SELECT payload_json AS "payloadJson" FROM artifact_versions
        WHERE id = ${productBrain.id}::uuid AND project_id = ${projectId}::uuid AND artifact_type = 'product_brain'
          AND status IN ('accepted', 'superseded') AND accepted_at IS NOT NULL FOR SHARE`;
      requireProjectedChange(stored?.payloadJson, proposal);
      const linked = await tx.specChangeProposal.updateMany({
        where: {
          id: proposalId,
          projectId,
          status: "accepted",
          acceptedBy: proposal.acceptedBy,
          acceptedAt: proposal.acceptedAt,
          updatedAt: proposal.updatedAt,
          acceptedBrainVersionId: null
        },
        // The link acknowledges the projected input revision. Advancing that
        // revision here would immediately invalidate the newly sealed artifact.
        data: { acceptedBrainVersionId: productBrain.id, updatedAt: proposal.updatedAt }
      });
      if (linked.count !== 1) {
        const alreadyApplied = await tx.specChangeProposal.findFirst({
          where: { id: proposalId, projectId, status: "accepted", acceptedBrainVersionId: productBrain.id },
          select: { id: true }
        });
        if (!alreadyApplied) throw new AppError(409, "Approval changed during application", "proposal_state_changed");
      }
      return linked.count === 1;
    };
    if (this.jobs.enqueueProjection) {
      // Commit both the pointer and the outbox before the shared worker can
      // observe either. Replaying this transaction cannot invent a second job.
      const applied = { versionId: productBrain.id, acceptedBy: proposal.acceptedBy };
      const dispatch = await this.prisma.$transaction(async tx => {
        await lockHandoff(tx);
        const created = await link(tx);
        return stageDecisionProjection(tx, this.jobs, projectId, proposalId, !created, applied, decision);
      });
      await sendHandoff(dispatch);
    } else {
      const { idempotencyKey: liveDocJobKey, payload } =
        liveDocProjection(projectId, proposalId, proposal.acceptedBy, productBrain.id);
      await this.prisma.jobRun.upsert({
        where: { idempotencyKey: liveDocJobKey },
        update: {},
        create: { jobType: JobNames.generateLiveDoc, status: "pending", idempotencyKey: liveDocJobKey, payloadJson: payload }
      });
      // The local worker encloses this entire projection in its effect transaction.
      await this.jobs.enqueue(JobNames.generateLiveDoc, payload, liveDocJobKey);
      await link(this.prisma);
    }

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "accepted_change_applied", { decision });

    return productBrain;
  }

  private async validateLinkTargets(
    projectId: string,
    input: {
      affectedDocumentSectionIds: string[];
      affectedBrainNodeIds: string[];
      communicationMessageIds: string[];
    }
  ) {
    const [sections, nodes, messages] = await Promise.all([
      input.affectedDocumentSectionIds.length
        ? this.prisma.documentSection.count({
            where: {
              projectId,
              id: {
                in: input.affectedDocumentSectionIds
              }
            }
          })
        : Promise.resolve(0),
      input.affectedBrainNodeIds.length
        ? this.prisma.brainNode.count({
            where: {
              projectId,
              id: {
                in: input.affectedBrainNodeIds
              }
            }
          })
        : Promise.resolve(0),
      input.communicationMessageIds.length
        ? this.prisma.communicationMessage.count({
            where: {
              projectId,
              id: {
                in: input.communicationMessageIds
              },
              isDeletedByProvider: false
            }
          })
        : Promise.resolve(0)
    ]);

    if (sections !== input.affectedDocumentSectionIds.length) {
      throw new AppError(422, "One or more document section links are invalid", "invalid_document_section_links");
    }

    if (nodes !== input.affectedBrainNodeIds.length) {
      throw new AppError(422, "One or more brain node links are invalid", "invalid_brain_node_links");
    }

    if (messages !== input.communicationMessageIds.length) {
      throw new AppError(422, "One or more communication message links are invalid", "invalid_message_links");
    }
  }

  private async validatePersistedProposalLinks(
    projectId: string,
    proposal: {
      sourceMessageCount: number;
      links: Array<{
        linkType: string;
        linkRefId: string;
      }>;
    }
  ) {
    const sectionIds = this.uniqueProposalLinkIds(proposal.links, "document_section");
    const nodeIds = this.uniqueProposalLinkIds(proposal.links, "brain_node");
    const messageIds = this.uniqueProposalLinkIds(proposal.links, "message");
    const threadIds = this.uniqueProposalLinkIds(proposal.links, "thread");

    if (proposal.sourceMessageCount > 0 && messageIds.length !== proposal.sourceMessageCount) {
      throw new AppError(422, "Proposal source message links do not match source message count", "proposal_source_links_invalid");
    }

    const [sections, nodes, messages, threads] = await Promise.all([
      this.countProjectRows("documentSection", projectId, sectionIds),
      this.countProjectRows("brainNode", projectId, nodeIds),
      this.countProjectRows("communicationMessage", projectId, messageIds),
      this.countProjectRows("communicationThread", projectId, threadIds)
    ]);

    if (sections !== sectionIds.length) {
      throw new AppError(422, "One or more accepted proposal document section links are invalid", "invalid_document_section_links");
    }
    if (nodeIds.length > 0 && nodes !== nodeIds.length) {
      throw new AppError(422, "One or more accepted proposal brain node links are invalid", "invalid_brain_node_links");
    }
    if (messages !== messageIds.length) {
      throw new AppError(422, "One or more accepted proposal source message links are invalid", "invalid_message_links");
    }
    if (threads !== threadIds.length) {
      throw new AppError(422, "One or more accepted proposal source thread links are invalid", "invalid_thread_links");
    }
  }

  private uniqueProposalLinkIds(links: Array<{ linkType: string; linkRefId: string }>, linkType: string) {
    return Array.from(new Set(links.filter((link) => link.linkType === linkType).map((link) => link.linkRefId)));
  }

  private async countProjectRows(
    modelName: "documentSection" | "brainNode" | "communicationMessage" | "communicationThread",
    projectId: string,
    ids: string[]
  ) {
    if (ids.length === 0) {
      return 0;
    }
    const where = {
      projectId,
      id: { in: ids }
    };
    switch (modelName) {
      case "documentSection":
        return this.prisma.documentSection.count({ where });
      case "brainNode":
        return this.prisma.brainNode.count({ where });
      case "communicationMessage":
        return this.prisma.communicationMessage.count({ where: { ...where, isDeletedByProvider: false } });
      case "communicationThread":
        return this.prisma.communicationThread.count({ where });
    }
  }

  private isCommunicationDerivedProposal(proposal: { sourceMessageCount?: number; links?: Array<{ linkType: string }> }) {
    return Boolean(proposal.sourceMessageCount && proposal.sourceMessageCount > 0) ||
      Boolean(proposal.links?.some((link) => link.linkType === "message" || link.linkType === "thread"));
  }

  private shouldApplyAcceptedProposalToProductBrain(proposal: { sourceMessageCount?: number; links?: Array<{ linkType: string }> }) {
    if (this.isCommunicationDerivedProposal(proposal) && this.env?.BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS === false) {
      return false;
    }
    if (this.env?.BETA_COMMUNICATION_AUTO_APPLY_ENABLED === false && this.isCommunicationDerivedProposal(proposal)) {
      return false;
    }
    return true;
  }

  private requireBrainNodeLinksForAcceptance(proposal: { sourceMessageCount?: number; links?: Array<{ linkType: string }> }) {
    return !(this.isCommunicationDerivedProposal(proposal) && this.env?.BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS === false);
  }
}
