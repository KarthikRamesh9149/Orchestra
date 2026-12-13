import { assertCommunicationInputs } from "./insight-authority.js";
import { sealProposalReview } from "../changes/manual-section-review.js";
import { readLineage, unavailableEvidence } from "../../lib/retrieval/lineage.js";
import type { PrismaClient, ProposalType } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import type { JobDispatcher } from "../../lib/jobs/types.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";

type ValidatedRefs = {
  documentSectionIds: string[];
  brainNodeIds: string[];
};

type InsightRecord = {
  id: string;
  projectId: string;
  threadId: string;
  summary: string;
  confidence: { toNumber(): number } | number;
  insightType: string;
  proposalType: ProposalType | null;
  shouldCreateProposal: boolean;
  shouldCreateDecision: boolean;
  oldUnderstandingJson: unknown;
  newUnderstandingJson: unknown;
  impactSummaryJson: unknown;
  uncertaintyJson: unknown;
  decisionStatement: string | null;
  generatedProposalId: string | null;
  generatedDecisionId: string | null;
  updatedAt?: Date;
};

export class CommunicationProposalsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly jobs: JobDispatcher,
    private readonly env?: Pick<AppEnv, "BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS">
  ) {}

  async createProposalFromMessageInsight(
    projectId: string,
    insightId: string,
    actorUserId: string | null,
    input: {
      insight: InsightRecord;
      messageId: string;
      sourceMessageIds?: string[];
      validatedRefs: ValidatedRefs;
      sourceKind?: "message" | "thread";
    }
  ) {
    if (actorUserId) {
      await this.ensureProposalMutation(projectId, actorUserId);
    }

    if (input.insight.projectId !== projectId || input.insight.id !== insightId) {
      throw new AppError(404, "Insight not found for project", "insight_not_found");
    }

    if (!input.insight.shouldCreateProposal && !input.insight.shouldCreateDecision) {
      throw new AppError(422, "Insight is not eligible for proposal generation", "insight_not_proposal_eligible");
    }

    const insightRef = { kind: input.sourceKind === "thread" ? "thread_insight" : "message_insight", id: insightId };
    // Only the conversion of this exact insight is idempotent. Two sources
    // can share a headline and affected sections without sharing authority.
    const origin = { some: { id: insightId, projectId } };
    const [existing] = await this.prisma.specChangeProposal.findMany({
      where: { projectId, ...(input.sourceKind === "thread"
        ? { generatedFromThreadInsights: origin } : { generatedFromMessageInsights: origin }) },
      select: { id: true, decisionRecordId: true, lineageJson: true }, take: 1
    });
    if (existing) {
      if (!readLineage(existing.lineageJson)?.some(pin => pin.kind === insightRef.kind && pin.id === insightId && pin.hash)) {
        throw unavailableEvidence();
      }
      await assertCommunicationInputs(this.prisma, projectId, actorUserId, [insightRef, { kind: "change_proposal", id: existing.id }]);
      return { proposalId: existing.id, decisionId: existing.decisionRecordId, deduped: true };
    }
    if (input.insight.generatedProposalId || input.insight.generatedDecisionId) throw unavailableEvidence();

    const proposalType = input.insight.proposalType ?? this.mapProposalType(input.insight.insightType);
    const sourceMessageIds = Array.from(new Set([...(input.sourceMessageIds ?? []), input.messageId].filter(Boolean)));
    const missingAffectedRefs =
      input.validatedRefs.documentSectionIds.length === 0 ||
      (this.requireBrainNodeRefs() && input.validatedRefs.brainNodeIds.length === 0);
    if (missingAffectedRefs) {
      throw new AppError(422, "Insight is missing validated affected refs", "insight_missing_validated_refs");
    }
    await this.validateProjectRefs(projectId, {
      sourceMessageIds,
      threadId: input.insight.threadId,
      documentSectionIds: input.validatedRefs.documentSectionIds,
      brainNodeIds: input.validatedRefs.brainNodeIds
    });

    await assertCommunicationInputs(this.prisma, projectId, actorUserId, [insightRef]);
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { orgId: true }
    });

    const created = await this.prisma.$transaction(async (tx) => {
      await assertCommunicationInputs(tx, projectId, actorUserId, [insightRef]);
      let decisionId: string | null = null;
      if (input.insight.shouldCreateDecision || input.insight.insightType === "decision" || input.insight.insightType === "approval") {
        const decision = await tx.decisionRecord.create({
          data: {
            projectId,
            title: input.insight.summary.slice(0, 180),
            statement: input.insight.decisionStatement ?? input.insight.summary,
            status: "open",
            sourceSummary: "Generated from communication insight review"
          }
        });
        decisionId = decision.id;
      }

      const refs = [
        insightRef,
        ...sourceMessageIds.map(id => ({ kind: "message", id })),
        { kind: "thread", id: input.insight.threadId },
        ...input.validatedRefs.documentSectionIds.map(id => ({ kind: "document_section", id })),
        ...input.validatedRefs.brainNodeIds.map(id => ({ kind: "brain_node", id }))
      ];
      const wording = {
        newUnderstandingJson: this.toJsonObject(input.insight.newUnderstandingJson),
        impactSummaryJson: this.toJsonObject(input.insight.impactSummaryJson)
      };
      const review = await sealProposalReview(tx, projectId, actorUserId, {
        ...wording,
        links: input.validatedRefs.documentSectionIds.map(linkRefId => ({ linkType: "document_section", linkRefId }))
      }, refs);
      // A classifier can paraphrase the old wording. Preserve that observation
      // separately from the exact passage presented for a replacement.
      const inferred = this.toJsonObject(input.insight.oldUnderstandingJson);
      const proposal = await tx.specChangeProposal.create({
        data: {
          projectId,
          title: input.insight.summary.slice(0, 180),
          summary: input.insight.summary,
          proposalType,
          status: "needs_review",
          sourceMessageCount: sourceMessageIds.length,
          lineageJson: review.lineageJson,
          oldUnderstandingJson: review.oldUnderstandingJson && inferred
            ? { ...review.oldUnderstandingJson, inferred } : review.oldUnderstandingJson ?? inferred,
          ...wording,
          externalEvidenceRefsJson: [],
          decisionRecordId: decisionId
        }
      });

      const links = [
        ...sourceMessageIds.map((messageId) => ({
          specChangeProposalId: proposal.id,
          projectId,
          linkType: "message" as const,
          linkRefId: messageId,
          relationship: "source" as const
        })),
        {
          specChangeProposalId: proposal.id,
          projectId,
          linkType: "thread" as const,
          linkRefId: input.insight.threadId,
          relationship: "evidence" as const
        },
        ...input.validatedRefs.documentSectionIds.map((sectionId) => ({
          specChangeProposalId: proposal.id,
          projectId,
          linkType: "document_section" as const,
          linkRefId: sectionId,
          relationship: "affected" as const
        })),
        ...input.validatedRefs.brainNodeIds.map((nodeId) => ({
          specChangeProposalId: proposal.id,
          projectId,
          linkType: "brain_node" as const,
          linkRefId: nodeId,
          relationship: "affected" as const
        }))
      ];
      await tx.specChangeLink.createMany({ data: links });

      // A second conversion that raced the lookup must roll back its own
      // proposal and decision instead of replacing the first conversion.
      const where = {
        id: insightId, projectId, generatedProposalId: null, generatedDecisionId: null,
        threadId: input.insight.threadId, updatedAt: input.insight.updatedAt,
        summary: input.insight.summary, decisionStatement: input.insight.decisionStatement,
        shouldCreateDecision: input.insight.shouldCreateDecision, shouldCreateProposal: input.insight.shouldCreateProposal
      };
      const data = {
        status: decisionId ? "converted_to_decision" as const : "converted_to_proposal" as const,
        generatedProposalId: proposal.id, generatedDecisionId: decisionId
      };
      const updated = input.sourceKind === "thread"
        ? await tx.threadInsight.updateMany({ where, data })
        : await tx.messageInsight.updateMany({ where: { ...where, messageId: input.messageId }, data });
      if (updated.count !== 1) throw unavailableEvidence();

      return { proposalId: proposal.id, decisionId };
    });

    await this.auditService.record({
      orgId: project.orgId,
      projectId,
      actorUserId: actorUserId ?? undefined,
      eventType: "communication_change_proposal_created",
      entityType: "spec_change_proposal",
      entityId: created.proposalId,
      payload: { insightId, decisionId: created.decisionId }
    });

    if (created.decisionId) {
      await this.auditService.record({
        orgId: project.orgId,
        projectId,
        actorUserId: actorUserId ?? undefined,
        eventType: "communication_decision_candidate_created",
        entityType: "decision_record",
        entityId: created.decisionId,
        payload: { insightId, proposalId: created.proposalId }
      });
    }

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "communication_proposal_created");

    return {
      proposalId: created.proposalId,
      decisionId: created.decisionId,
      deduped: false
    };
  }

  private async ensureProposalMutation(projectId: string, actorUserId: string) {
    if (typeof this.projectService.ensureProjectTruthApprover === "function") {
      return this.projectService.ensureProjectTruthApprover(projectId, actorUserId);
    }
    return this.projectService.ensureProjectManager(projectId, actorUserId);
  }

  private requireBrainNodeRefs() {
    return this.env?.BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS !== false;
  }

  private mapProposalType(insightType: string): ProposalType {
    switch (insightType) {
      case "decision":
      case "approval":
        return "decision_change";
      case "contradiction":
        return "contradiction_resolution";
      case "clarification":
        return "clarification";
      default:
        return "requirement_change";
    }
  }

  private toJsonObject(value: unknown) {
    return value && typeof value === "object" ? (value as object) : undefined;
  }

  private async validateProjectRefs(
    projectId: string,
    input: {
      sourceMessageIds: string[];
      threadId: string;
      documentSectionIds: string[];
      brainNodeIds: string[];
    }
  ) {
    const [messages, thread, sections, nodes] = await Promise.all([
      this.prisma.communicationMessage.count({
        where: {
          projectId,
          id: { in: input.sourceMessageIds },
          isDeletedByProvider: false
        }
      }),
      this.prisma.communicationThread.count({
        where: {
          projectId,
          id: input.threadId
        }
      }),
      this.prisma.documentSection.count({
        where: {
          projectId,
          id: { in: input.documentSectionIds }
        }
      }),
      this.prisma.brainNode.count({
        where: {
          projectId,
          id: { in: input.brainNodeIds }
        }
      })
    ]);

    if (messages !== input.sourceMessageIds.length) {
      throw new AppError(422, "One or more source message links are invalid", "invalid_message_links");
    }
    if (thread !== 1) {
      throw new AppError(422, "Source thread link is invalid", "invalid_thread_links");
    }
    if (sections !== input.documentSectionIds.length) {
      throw new AppError(422, "One or more affected document section links are invalid", "invalid_document_section_links");
    }
    if (nodes !== input.brainNodeIds.length) {
      throw new AppError(422, "One or more affected brain node links are invalid", "invalid_brain_node_links");
    }
  }
}
