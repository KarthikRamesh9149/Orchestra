import { lockBrainRefresh } from "../../lib/jobs/source-refresh.js";
import { JobNames, type ClaimedRefresh, type LiveDocAttempt } from "../../lib/jobs/types.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import { checkDecisionTarget, lockDecisionAttempt, lockDecisionTrigger } from "../../lib/jobs/decision-attempt.js";
import { projectionProposalSelect, requireProjectedChange } from "../brain/projection.js";
import { bindRevision, revisionRef } from "../../lib/retrieval/revision-identity.js";
import { withCommittedWorkerRead } from "../../lib/jobs/committed-read.js";
import { withAiDispatch } from "../../lib/ai/dispatch.js";
import { lockLiveDocWriter } from "./write-authority.js";
import { acceptedBySection, artifactInputs, assertLiveArtifact, commentRefs, draftRefs, draftSnapshotRefs,
  draftWritePredicate, lockLiveDocPublication, sealShared, visibleComments } from "./access.js";
import { proposalEvidenceText } from "../changes/approval-wording.js";
import { draftConflict, matchesDraft } from "../changes/decision-draft.js";
import { lineageDigest, proposalDigest } from "../../lib/retrieval/lineage-digest.js";
import { stableBodyHash } from "../../lib/communications/idempotency.js";
import { authorizeLineage, readLineage, unavailableEvidence, withoutLineage, type Lineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { filterLinked, readableVersions } from "../documents/access.js";
import { canReadCommunicationMessage, hasRecordedApproval, readableCommunicationSelect,
  readableCommunicationWhere } from "../../lib/retrieval/source-access.js";
import { createHash } from "node:crypto";
import type { ArtifactVersion, Prisma, PrismaClient, SpecChangeLink, SpecChangeProposal } from "@prisma/client";
import { z } from "zod";
import { AppError } from "../../app/errors.js";
import type { GenerationProvider } from "../../lib/ai/provider.js";
import { AuditService } from "../audit/service.js";
import { productBrainSchema } from "../brain/schemas.js";
import { ChangeProposalService } from "../changes/service.js";
import { ProjectService } from "../projects/service.js";
import { codingRequirementsPayloadSchema } from "../coding-requirements/schemas.js";
import {
  liveDocArtifactSchema,
  type LiveDocArtifact,
  type LiveDocSectionArtifact
} from "./schemas.js";

type InternalMemberRole = "manager" | "dev";
type RefreshOptions = { proposalId?: string | null; reason?: string | null; issued?: ClaimedRefresh; decision?: LiveDocAttempt };

type SourceRef = {
  refType: "document_section" | "brain_node" | "change_proposal" | "decision_record" | "message";
  refId: string;
  label: string;
  documentId?: string;
  documentVersionId?: string;
  anchorId?: string;
  pageNumber?: number;
};

type OverlayMarkerType =
  | "accepted_change"
  | "accepted_decision"
  | "superseded_change"
  | "pending_review_internal_only"
  | "conflict_detected_internal_only";

type OverlayMarker = {
  markerType: OverlayMarkerType;
  label: string;
  refType?: SourceRef["refType"];
  refId?: string;
  visibility: "internal" | "client_safe";
};

type PrdBackedSection = {
  id: string;
  documentVersionId: string;
  projectId: string;
  anchorId: string;
  headingPath: string[];
  pageNumber: number | null;
  normalizedText: string;
  orderIndex: number;
};

function effectiveSection(section: LiveDocSectionArtifact, accepted?: { content: string; proposalId: string; title: string }) {
  if (!accepted) return section;
  const ref = { refType: "change_proposal" as const, refId: accepted.proposalId, label: accepted.title };
  return { ...section, content: accepted.content,
    sourceRefs: unique([ref, ...section.sourceRefs], source => source.refType + ":" + source.refId) };
}

function proposalRefs(proposal: any, linkType: string): string[] {
  return Array.from(
    new Set<string>(
      (proposal?.links ?? []).filter((link: any) => link.linkType === linkType).map((link: any) => link.linkRefId)
    )
  );
}

function proposalOpenTargets(proposal: any) {
  return [
    {
      targetType: "change_proposal",
      targetRef: { proposalId: proposal.id }
    },
    ...proposalRefs(proposal, "message").map((messageId) => ({
      targetType: "message",
      targetRef: { messageId }
    })),
    ...proposalRefs(proposal, "thread").map((threadId) => ({
      targetType: "thread",
      targetRef: { threadId }
    }))
  ];
}

function unique<T>(items: T[], key: (item: T) => string) {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) continue;
    seen.add(value);
    output.push(item);
  }
  return output;
}

function toInitials(name?: string | null) {
  if (!name) return "SY";
  const parts = name
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 2);
  return parts.map((part) => part[0]!.toUpperCase()).join("") || "SY";
}

function tokenize(value: string) {
  return Array.from(
    new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 4)
        .slice(0, 16)
    )
  );
}

function buildContainsFilters(tokens: string[], field: string) {
  return tokens.map((token) => ({
    [field]: {
      contains: token,
      mode: "insensitive" as const
    }
  }));
}

function renderBulletList(values: string[]) {
  if (values.length === 0) return "None recorded.";
  return values.map((value) => `- ${value}`).join("\n");
}

function buildSectionContent(label: string, values: string[] | string) {
  if (typeof values === "string") {
    return values.trim();
  }
  return values.length > 0 ? renderBulletList(values) : `${label}: none recorded.`;
}

function buildOverlayMarkers(input: {
  section: LiveDocSectionArtifact;
  draft?: any | null;
  latestRevision?: any | null;
  linkedChanges?: any[];
}): OverlayMarker[] {
  const markers: OverlayMarker[] = [];
  for (const ref of input.section.sourceRefs) {
    if (ref.refType === "change_proposal") {
      markers.push({
        markerType: "accepted_change",
        label: ref.label,
        refType: ref.refType,
        refId: ref.refId,
        visibility: "client_safe"
      });
    }
    if (ref.refType === "decision_record") {
      markers.push({
        markerType: "accepted_decision",
        label: ref.label,
        refType: ref.refType,
        refId: ref.refId,
        visibility: "client_safe"
      });
    }
  }

  if (input.draft && (input.draft.status === "draft" || input.draft.status === "needs_review")) {
    markers.push({
      markerType: "pending_review_internal_only",
      label: input.draft.linkedProposal?.title ?? "Pending review",
      refType: "change_proposal",
      refId: input.draft.linkedProposalId ?? input.draft.linkedProposal?.id,
      visibility: "internal"
    });
  }

  const superseded = [
    ...(input.linkedChanges ?? []),
    input.draft?.linkedProposal,
    input.latestRevision?.proposal
  ].filter((proposal) => proposal?.status === "superseded");
  for (const proposal of superseded) {
    markers.push({
      markerType: "superseded_change",
      label: proposal.title ?? "Superseded change",
      refType: "change_proposal",
      refId: proposal.id,
      visibility: "internal"
    });
  }

  const conflict = [
    input.draft?.linkedProposal,
    ...(input.linkedChanges ?? [])
  ].find((proposal) => /conflict/i.test(`${proposal?.title ?? ""} ${proposal?.summary ?? ""}`));
  if (conflict) {
    markers.push({
      markerType: "conflict_detected_internal_only",
      label: conflict.title ?? "Conflict detected",
      refType: "change_proposal",
      refId: conflict.id,
      visibility: "internal"
    });
  }

  return unique(markers, (marker) => `${marker.markerType}:${marker.refType ?? ""}:${marker.refId ?? marker.label}`);
}

export class LiveDocService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly generationProvider: GenerationProvider,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly changeProposalService: ChangeProposalService
  ) {}

  async getCurrent(projectId: string, actorUserId: string, options?: { forceRefresh?: boolean; readOnly?: boolean }) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId } });
    const prdBacked = await this.getPrdBackedCurrent(projectId, actorUserId, project.name);
    if (prdBacked) {
      return prdBacked;
    }

    const artifact = await this.ensureCurrentArtifact(projectId, actorUserId, options?.forceRefresh ?? false, options?.readOnly);
    const parsed = liveDocArtifactSchema.parse(withoutLineage(artifact.payloadJson));
    const [rawDrafts, rawComments, rawRevisions, rawEmbeds, rawCoding, accepted] = await Promise.all([
      this.prisma.liveDocSectionDraft.findMany({
        where: { projectId },
        include: {
          creator: true,
          linkedProposal: true
        }
      }),
      this.prisma.liveDocComment.findMany({
        where: { projectId },
        include: {
          author: true
        },
        orderBy: { createdAt: "desc" },
        take: 50
      }),
      this.prisma.liveDocSectionRevision.findMany({
        where: { projectId },
        include: {
          actor: true,
          proposal: true
        },
        orderBy: { createdAt: "desc" },
        take: 25
      }),
      this.prisma.liveDocSectionDiagram.findMany({
        where: {
          projectId,
          diagram: { status: "active" }
        },
        include: { diagram: true },
        orderBy: [{ sectionKey: "asc" }, { sortOrder: "asc" }, { embeddedAt: "asc" }]
      }),
      this.prisma.projectCodingRequirements.findFirst({
        where: {
          projectId,
          artifactVersion: { artifactType: "engineering_requirements", status: "accepted" }
        },
        include: { artifactVersion: true, mermaidDiagram: true },
        orderBy: { createdAt: "desc" }
      }),
      acceptedBySection(this.prisma, projectId, actorUserId, parsed.sections.map(s => s.sectionKey), null)
    ]);

    const [drafts, comments, revisions, diagramEmbeds, [codingRequirements]] = await Promise.all([
      filterLinked(this.prisma, projectId, actorUserId, rawDrafts, draftRefs),
      visibleComments(this.prisma, projectId, actorUserId, rawComments),
      filterLinked(this.prisma, projectId, actorUserId, rawRevisions, row => [revisionRef(row)]),
      filterLinked(this.prisma, projectId, actorUserId, rawEmbeds, row => [{ kind: "diagram", id: row.diagram.id }]),
      filterLinked(this.prisma, projectId, actorUserId, rawCoding ? [rawCoding] : [],
        row => [{ kind: "coding_requirement", id: row.id }])
    ]);
    const status = this.computeStatus(drafts);
    const latestRevisionBySection = new Map(
      unique(revisions, (revision) => revision.sectionKey).map((revision) => [revision.sectionKey, revision])
    );
    const draftBySection = new Map(drafts.map((draft) => [draft.sectionKey, draft]));
    const diagramsBySection = new Map<string, typeof diagramEmbeds>();
    for (const embed of diagramEmbeds) {
      const existing = diagramsBySection.get(embed.sectionKey) ?? [];
      existing.push(embed);
      diagramsBySection.set(embed.sectionKey, existing);
    }

    // Source labels are navigation aids. Rehydrate approved bodies from
    // the same pinned revisions before exposing them as change summaries.
    const changeIds = [...new Set(parsed.sections.flatMap(section =>
      section.sourceRefs.flatMap(ref => ref.refType === "change_proposal" ? [ref.refId] : [])))];
    const changes = changeIds.length ? await this.prisma.specChangeProposal.findMany({
      where: { projectId, id: { in: changeIds }, status: "accepted" },
      include: { links: { orderBy: { id: "asc" },
        select: { linkType: true, linkRefId: true, relationship: true, projectId: true } } }
    }) : [];
    const pins = new Map(readLineage(artifact.payloadJson)?.filter(pin =>
      pin.kind === "change_proposal").map(pin => [pin.id, pin.hash]));
    const approvedText = new Map<string, string>();
    for (const change of changes) {
      const text = proposalEvidenceText(change);
      if (text && hasRecordedApproval(change) && pins.get(change.id) === proposalDigest(change, change.links))
        approvedText.set(change.id, text);
    }
    for (const edit of accepted.values()) approvedText.set(edit.proposalId, edit.content);

    const baseSections = parsed.sections.map((original) => {
      const section = effectiveSection(original, accepted.get(original.sectionKey));
      const draft = draftBySection.get(section.sectionKey);
      const latestRevision = latestRevisionBySection.get(section.sectionKey);
      const actor = draft?.creator ?? latestRevision?.actor ?? null;
      return {
        id: section.sectionKey,
        anchorId: section.anchorId,
        sectionLabel: section.sectionLabel,
        type: section.type,
        content: draft?.status === "draft" || draft?.status === "needs_review" ? draft.proposedContent : section.content,
        highlight: section.highlight ?? null,
        sourceIds: unique(section.sourceRefs, (ref) => `${ref.refType}:${ref.refId}`).map((ref) => ref.refId),
        openTargets: section.sourceRefs.map((ref) => this.mapSourceRefToOpenTarget(ref)),
        hasPendingDraft: Boolean(draft && (draft.status === "draft" || draft.status === "needs_review")),
        acceptedChangeSummaries: section.sourceRefs.flatMap(ref => {
          const text = ref.refType === "change_proposal" && approvedText.get(ref.refId);
          return text ? [text] : [];
        }),
        overlayMarkers: buildOverlayMarkers({ section, draft, latestRevision }),
        diagrams: (diagramsBySection.get(section.sectionKey) ?? []).map((embed) => ({
          id: embed.diagram.id,
          title: embed.diagram.title,
          description: embed.diagram.description,
          diagramType: embed.diagram.diagramType,
          mermaidSource: embed.diagram.mermaidSource,
          source: embed.diagram.source,
          embeddedAt: embed.embeddedAt.toISOString(),
          sortOrder: embed.sortOrder
        })),
        lastEditedAt: latestRevision?.createdAt ?? draft?.updatedAt ?? null,
        lastEditedBy: actor
          ? {
              userId: actor.id,
              displayName: actor.displayName,
              initials: toInitials(actor.displayName)
            }
          : null,
        hasHistory: revisions.some((revision) => revision.sectionKey === section.sectionKey)
      };
    });
    const derivedCodingSections = codingRequirements
      ? buildCodingRequirementLiveDocSections(codingRequirements)
      : [];

    return {
      projectName: project.name,
      docType: "LIVE_DOC",
      sourceStatus: "no_primary_prd",
      source: null,
      version: {
        artifactVersionId: artifact.id,
        versionNumber: artifact.versionNumber,
        generatedAt: artifact.acceptedAt ?? artifact.createdAt
      },
      status,
      sections: [...baseSections, ...derivedCodingSections],
      comments: comments.map((comment) => ({
        id: comment.id,
        authorInitials: toInitials(comment.author?.displayName ?? comment.sourceLabel ?? "System"),
        authorName: comment.author?.displayName ?? comment.sourceLabel ?? "System",
        time: comment.createdAt.toISOString(),
        date: comment.createdAt.toISOString(),
        content: comment.bodyText,
        source: comment.commentType,
        linkedSectionId: comment.sectionKey,
        commentType: comment.commentType
      })),
      recentEdits: revisions.map((revision) => ({
        revisionId: revision.id,
        sectionKey: revision.sectionKey,
        sectionLabel: parsed.sections.find((section) => section.sectionKey === revision.sectionKey)?.sectionLabel ?? revision.sectionKey,
        actor: revision.actor
          ? {
              userId: revision.actor.id,
              displayName: revision.actor.displayName,
              initials: toInitials(revision.actor.displayName)
            }
          : null,
        eventType: revision.eventType,
        timestamp: revision.createdAt,
        changeSummary: revision.changeSummary
      }))
    };
  }

  async getPrimarySource(projectId: string, actorUserId: string) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const source = await this.loadPrimarySource(projectId, actorUserId);
    if (!source) {
      return { sourceStatus: "missing" as const };
    }
    return this.toSourcePayload(source);
  }

  async listReviewItems(projectId: string, actorUserId: string, query?: { sectionKey?: string }) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const documentSectionId = query?.sectionKey?.startsWith("doc:") ? query.sectionKey.slice(4) : null;
    const rawProposals = await this.prisma.specChangeProposal.findMany({
      where: {
        projectId,
        status: { in: ["detected", "needs_review"] },
        ...(documentSectionId
          ? {
              links: {
                some: {
                  linkType: "document_section",
                  linkRefId: documentSectionId
                }
              }
            }
          : {})
      },
      include: {
        links: true,
        decisionRecord: true
      },
      orderBy: { createdAt: "desc" }
    });

    const proposals = await filterLinked(this.prisma, projectId, actorUserId, rawProposals,
      row => [{ kind: "change_proposal", id: row.id }]);
    return proposals.map((proposal: any) => {
      const documentSectionIds = proposalRefs(proposal, "document_section");
      const brainNodeIds = proposalRefs(proposal, "brain_node");
      return {
        proposalId: proposal.id,
        title: proposal.title,
        summary: proposal.summary,
        status: proposal.status,
        proposalType: proposal.proposalType,
        sectionKeys: documentSectionIds.map((sectionId) => `doc:${sectionId}`),
        affectedDocumentSectionIds: documentSectionIds,
        linkedBrainNodeIds: brainNodeIds,
        linkedMessageRefs: proposalRefs(proposal, "message").map((messageId) => ({ messageId })),
        linkedThreadRefs: proposalRefs(proposal, "thread").map((threadId) => ({ threadId })),
        markerType: "pending_review_internal_only",
        openTargets: [
          ...documentSectionIds.map((sectionId) => ({
            targetType: "live_doc_section",
            targetRef: { sectionKey: `doc:${sectionId}`, documentSectionId: sectionId }
          })),
          ...proposalOpenTargets(proposal)
        ],
        createdAt: proposal.createdAt,
        updatedAt: proposal.updatedAt
      };
    });
  }

  async listChangeMarkers(projectId: string, actorUserId: string) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const [rawRevisions, rawMarkers] = await Promise.all([
      this.prisma.liveDocSectionRevision.findMany({
        where: {
          projectId,
          proposalId: { not: null },
          eventType: { in: ["proposal_accepted", "proposal_rejected", "proposal_created"] }
        },
        include: {
          actor: true,
          proposal: {
            include: {
              links: true,
              accepter: true
            }
          }
        },
        orderBy: { createdAt: "desc" },
        take: 100
      }),
      this.prisma.specChangeProposal.findMany({
        where: {
          projectId,
          OR: [
            { status: "needs_review", links: { some: { linkType: { in: ["message", "thread"] } } } },
            // A decision can affect a section without editing its content.
            // Keep the accepted marker and the actual approval attribution.
            { status: "accepted", acceptedAt: { not: null }, acceptedBy: { not: null },
              links: { some: { linkType: "document_section", projectId } },
              liveDocRevisions: { none: { eventType: "proposal_accepted" } } }
          ]
        },
        include: {
          links: true,
          accepter: true
        },
        orderBy: { createdAt: "desc" },
        take: 100
      })
    ]);

    const [revisions, markerProposals] = await Promise.all([
      filterLinked(this.prisma, projectId, actorUserId, rawRevisions, row => [revisionRef(row)]),
      filterLinked(this.prisma, projectId, actorUserId, rawMarkers, row => [{ kind: "change_proposal", id: row.id }])
    ]);
    const proposalIdsWithRevisions = new Set(revisions.map((revision) => revision.proposalId).filter(Boolean));
    const sourceMessages = await this.reviewedMessages(projectId, actorUserId, [
      ...revisions.flatMap(row => row.proposal ? [row.proposal] : []), ...markerProposals
    ], revisions.map(revisionRef));
    const messageById = new Map(sourceMessages.map((message) => [message.id, message]));

    const proposalMarkers = markerProposals
      .filter((proposal) => !proposalIdsWithRevisions.has(proposal.id))
      .map((proposal) => this.mapProposalMarker(proposal, hasRecordedApproval(proposal) ? "accepted" : "pending", messageById));

    const revisionMarkers = revisions.map((revision) => {
      const proposal = revision.proposal;
      const approved = revision.eventType === "proposal_accepted" && hasRecordedApproval(proposal ?? undefined);
      return {
        markerId: revision.id,
        proposalId: revision.proposalId,
        status: approved ? "accepted" : revision.eventType === "proposal_rejected" ? "rejected" :
          revision.eventType === "proposal_created" && proposal?.status === "needs_review" ? "needs_review" : "historical",
        markerType: revision.eventType,
        sectionKey: revision.sectionKey,
        documentSectionId: revision.documentSectionId,
        sourceDocumentId: revision.sourceDocumentId,
        sourceDocumentVersionId: revision.sourceDocumentVersionId,
        anchorId: revision.anchorId,
        title: proposal?.title ?? revision.changeSummary ?? "LiveDoc change",
        summary: approved && proposal ? proposalEvidenceText(proposal) ?? "" : proposal?.summary ?? revision.changeSummary ?? "",
        oldUnderstanding: revision.previousContent ?? proposal?.oldUnderstandingJson,
        newUnderstanding: approved && proposal ? proposalEvidenceText(proposal) : revision.nextContent ?? proposal?.newUnderstandingJson,
        changeSummary: revision.changeSummary,
        acceptedBy: approved && proposal?.accepter && proposal.accepter.id === proposal.acceptedBy
          ? { userId: proposal.accepter.id, displayName: proposal.accepter.displayName } : null,
        acceptedAt: approved ? proposal?.acceptedAt ?? null : null,
        createdAt: revision.createdAt,
        sourceMessages: proposal ? this.mapProposalSourceMessages(proposal, messageById) : []
      };
    });

    return [...proposalMarkers, ...revisionMarkers].sort(
      (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()
    );
  }

  async acceptReviewItem(projectId: string, proposalId: string, actorUserId: string, reviewedDigest: string) {
    const proposal = await this.changeProposalService.accept(projectId, proposalId, actorUserId, reviewedDigest);
    return {
      proposal,
      reviewStatus: "accepted",
      openTargets: [{ targetType: "change_proposal", targetRef: { proposalId } }]
    };
  }

  async rejectReviewItem(projectId: string, proposalId: string, actorUserId: string, reviewedDigest: string) {
    const proposal = await this.changeProposalService.reject(projectId, proposalId, actorUserId, reviewedDigest);
    return {
      proposal,
      reviewStatus: "rejected",
      openTargets: [{ targetType: "change_proposal", targetRef: { proposalId } }]
    };
  }

  async setPrimarySource(projectId: string, actorUserId: string, documentId: string) {
    const member = await this.ensureInternalAccess(projectId, actorUserId);
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, projectId, archivedAt: null },
      include: { project: true }
    });
    if (!document) {
      throw new AppError(404, "Document was not found in this project", "document_not_found");
    }
    if (document.kind !== "prd" && document.kind !== "srs") {
      throw new AppError(422, "Only PRD or SRS documents can be the primary Live Doc source", "invalid_live_doc_source_kind");
    }

    const version = document.currentVersionId ? await this.prisma.documentVersion.findFirst({
      where: { projectId, documentId, id: document.currentVersionId }
    }) : null;
    if (document.currentVersionId && (!version ||
        !(await readableVersions(this.prisma, projectId, actorUserId, [version])).length)) throw this.sourceRefreshRequired();
    const generated = version?.sourceLabel === "generated_by_socrates";
    const sourceKind = `${generated ? "generated" : "uploaded"}_${document.kind}` as const;
    const data = { documentId, documentVersionId: document.currentVersionId, sourceKind, setByUserId: actorUserId };
    return this.prisma.$transaction(async tx => {
      await tx.projectLiveDocSource.upsert({
        where: { projectId },
        create: { ...data, orgId: document.project.orgId, projectId },
        update: data
      });
      await this.auditService.recordWithClient(tx, {
        orgId: document.project.orgId, projectId, actorUserId,
        eventType: "live_doc_primary_source_set", entityType: "document", entityId: documentId,
        payload: { documentId, documentVersionId: document.currentVersionId, sourceKind }
      });
      const verifyExpiry = await lockLiveDocWriter(tx, projectId, actorUserId, member);
      const selected = await this.confirmPrimary(tx, projectId, actorUserId, { ...data, documentVersion: version });
      if (!selected || selected.orgId !== member.project.orgId || selected.document.kind !== document.kind ||
          selected.sourceKind !== sourceKind || selected.setByUserId !== actorUserId) throw this.sourceRefreshRequired();
      verifyExpiry();
      return this.toSourcePayload(selected);
    }, { isolationLevel: "ReadCommitted", timeout: 15_000 });
  }

  async patchSection(
    projectId: string,
    sectionKey: string,
    actorUserId: string,
    input: { content: string; comment?: string }
  ) {
    const member = await this.ensureInternalAccess(projectId, actorUserId);
    const normalizedContent = input.content.trim();
    if (!normalizedContent) throw new AppError(422, "Section content cannot be empty", "live_doc_empty_section");

    const prd = await this.resolvePrdBackedSection(projectId, actorUserId, sectionKey);
    // The response also reads the primary source. A stale selection must
    // fail before an edit can commit, including for generated sections.
    const primary = prd?.source ?? await this.loadPrimarySource(projectId, actorUserId);
    const artifact = prd ? null : await this.ensureCurrentArtifact(projectId, actorUserId, false);
    const label = prd && (prd.section.headingPath.at(-1) ?? prd.section.anchorId);
    const original = prd ? {
      sectionKey, sectionLabel: label!, content: prd.section.normalizedText,
      anchorId: prd.section.anchorId, type: "body" as const,
      sourceRefs: [{ refType: "document_section" as const, refId: prd.section.id, label: label!,
        documentId: prd.source.documentId, documentVersionId: prd.documentVersionId,
        anchorId: prd.section.anchorId, pageNumber: prd.section.pageNumber ?? undefined }]
    } : liveDocArtifactSchema.parse(withoutLineage(artifact!.payloadJson)).sections.find(s => s.sectionKey === sectionKey);
    if (!original) throw new AppError(404, "Live doc section not found", "live_doc_section_not_found");

    const [prior, project, approved] = await Promise.all([
      this.prisma.liveDocSectionDraft.findUnique({
        where: { projectId_sectionKey: { projectId, sectionKey } }, include: { linkedProposal: true }
      }),
      this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { orgId: true } }),
      acceptedBySection(this.prisma, projectId, actorUserId, [sectionKey], prd?.documentVersionId ?? null)
    ]);
    const base = approved.get(sectionKey);
    const section = effectiveSection(original, base);
    const impact = await this.resolveImpact(projectId, actorUserId, section, normalizedContent);
    const documentIds = Array.from(new Set([...(prd ? [prd.section.id] : []), ...impact.affectedDocumentSectionIds]));
    const review = documentIds.length > 0 && impact.affectedBrainNodeIds.length > 0;
    const binding = {
      artifactVersionId: artifact?.id ?? null,
      sourceDocumentId: prd?.source.documentId ?? null,
      sourceDocumentVersionId: prd?.documentVersionId ?? null,
      documentSectionId: prd?.section.id ?? null,
      anchorId: prd?.section.anchorId ?? null
    };
    const status = review ? "needs_review" as const : "draft" as const;
    const pending = await this.prisma.$transaction(async tx => {
      const priorInputs = prior?.lineageJson ? draftSnapshotRefs(prior) : null;
      const canCarry = prior && priorInputs && (!prior.linkedProposalId ||
          (prior.linkedProposal && matchesDraft(prior.linkedProposal, prior))) &&
        (await authorizeLineage(tx, projectId, actorUserId, [draftRefs(prior)]))[0];
      const source = prd ? [
        { kind: "document_section", id: prd.section.id, hash: prd.documentVersionId },
        { kind: "document_version", id: prd.documentVersionId, revision: prd.source.documentVersion?.parseRevision }
      ] : [{ kind: "artifact", id: artifact!.id, hash: lineageDigest(artifact!.payloadJson) }];
      const pins = await sealShared(tx, projectId, actorUserId, [
        ...source, ...(base ? [base.ref] : []), ...(review ? [
          ...documentIds.map(id => ({ kind: "document_section", id })),
          ...impact.affectedBrainNodeIds.map(id => ({ kind: "brain_node", id })),
          ...impact.communicationMessageIds.map(id => ({ kind: "message", id }))
        ] : [])
      ]);
      const understanding = { sectionKey, sectionLabel: section.sectionLabel, ...(prd ? { documentSectionId: prd.section.id } : {}) };
      const staged = review ? await this.changeProposalService.stageSystemProposal(tx, projectId, project.orgId, actorUserId, {
        existingProposalId: canCarry ? prior.linkedProposalId : null,
        title: `Live doc update: ${section.sectionLabel}`,
        summary: `Proposed live doc update for ${section.sectionLabel}`,
        proposalType: this.proposalTypeForSection(sectionKey),
        oldUnderstanding: { ...understanding, content: section.content },
        newUnderstanding: { ...understanding, content: normalizedContent },
        impactSummary: {
          liveDocSectionKey: sectionKey, changeSource: "live_doc_edit", actorRole: member.projectRole,
          affectedBrainNodeCount: impact.affectedBrainNodeIds.length, affectedDocumentSectionCount: documentIds.length
        },
        affectedDocumentSectionIds: documentIds,
        affectedBrainNodeIds: impact.affectedBrainNodeIds,
        communicationMessageIds: impact.communicationMessageIds,
        externalEvidenceRefs: [`live_doc:${projectId}:${sectionKey}`, ...(prd ? [`document_section:${prd.section.id}`] : [])]
      // A proposal can itself generate the next Product Brain and Live Doc.
      // Bind it to their transitive evidence, never to the replaceable output.
      }, pins.refs.filter(ref => ref.kind !== "artifact"),
      canCarry && prior.linkedProposalId ? prior : undefined) : null;
      const proposalId = staged?.id ?? null;
      const data = {
        ...binding, sectionLabel: section.sectionLabel, baseContent: section.content, proposedContent: normalizedContent,
        status, createdBy: actorUserId, linkedProposalId: proposalId, lineageJson: { __lineage: pins }
      };
      if (prior) {
        const changed = await tx.liveDocSectionDraft.updateMany({ where: draftWritePredicate(prior), data });
        if (changed.count !== 1) throw draftConflict();
      }
      // A simultaneous first save must conflict on the unique section key.
      // An upsert here could otherwise replace an already-decided draft.
      const draft = prior ? await tx.liveDocSectionDraft.findUniqueOrThrow({ where: { id: prior.id } })
        : await tx.liveDocSectionDraft.create({ data: { ...data, projectId, sectionKey } });

      // A blocked write can resume after an input changed. Revalidate the
      // exact source pins, including both sides of a retained historical edit.
      const revisionPins = await sealShared(tx, projectId, actorUserId,
        [...pins.refs, ...(canCarry && priorInputs ? priorInputs : [])]);
      const revision = {
        ...binding, projectId, sectionKey, draftId: draft.id, proposalId, actorUserId,
        nextContent: normalizedContent
      };
      await tx.liveDocSectionRevision.create({ data: bindRevision({
        ...revision, lineageJson: { __lineage: revisionPins },
        eventType: prior ? "draft_updated" : "draft_created",
        previousContent: prior ? (canCarry ? prior.proposedContent : base?.content ?? null) : section.content,
        changeSummary: `${prior ? "Updated" : "Created"} draft for ${section.sectionLabel}`
      }) });
      if (proposalId && proposalId !== prior?.linkedProposalId) {
        await tx.liveDocSectionRevision.create({ data: bindRevision({
          ...revision, lineageJson: { __lineage: pins }, eventType: "proposal_created",
          previousContent: section.content, changeSummary: `Opened review proposal for ${section.sectionLabel}`,
          eventKey: `live-doc-proposal-created:${proposalId}`
        }) });
      }
      const comment = input.comment?.trim() ? await tx.liveDocComment.create({
        data: { projectId, sectionKey, draftId: draft.id, lineageJson: { __lineage: pins },
          commentType: "review", bodyText: input.comment.trim(), authorUserId: actorUserId },
        include: { author: true }
      }) : null;
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId, projectId, actorUserId, eventType: "live_doc_section_saved",
        entityType: "live_doc_section", entityId: sectionKey, payload: {
          sectionKey, sectionLabel: section.sectionLabel, documentSectionId: binding.documentSectionId,
          linkedProposalId: proposalId, status
        }
      });
      const verifyExpiry = await lockLiveDocWriter(tx, projectId, actorUserId, member);
      await this.confirmPrimary(tx, projectId, actorUserId, primary);
      const latest = (await acceptedBySection(tx, projectId, actorUserId, [sectionKey], binding.sourceDocumentVersionId)).get(sectionKey);
      if (latest?.id !== base?.id || latest?.content !== base?.content) throw draftConflict();
      await sealShared(tx, projectId, actorUserId, revisionPins.refs);
      verifyExpiry();
      return { draft, staged, comment };
    }, { isolationLevel: "ReadCommitted", timeout: 15_000 });

    const { draft, staged, comment } = pending;
    const linkedProposal = staged ? await this.changeProposalService.finishSystemProposal(projectId, actorUserId, staged) : null;
    if (prd) return {
      draft: { id: draft.id, status: draft.status, sectionKey, updatedAt: draft.updatedAt },
      linkedProposal, current: await this.getCurrent(projectId, actorUserId)
    };
    const latestHistory = await this.getSectionHistory(projectId, sectionKey, actorUserId);
    const current = await this.getCurrent(projectId, actorUserId);
    return {
      draft: { id: draft.id, sectionKey, sectionLabel: draft.sectionLabel, status: draft.status,
        proposedContent: draft.proposedContent, linkedProposalId: draft.linkedProposalId, updatedAt: draft.updatedAt },
      linkedProposal, latestHistory: latestHistory.revisions[0] ?? null,
      comment: comment ? {
        id: comment.id, authorName: comment.author?.displayName ?? "System",
        authorInitials: toInitials(comment.author?.displayName ?? "System"),
        content: comment.bodyText, createdAt: comment.createdAt
      } : null,
      status: current.status
    };
  }

  async listComments(projectId: string, actorUserId: string, query?: { sectionKey?: string }) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const rawComments = await this.prisma.liveDocComment.findMany({
      where: {
        projectId,
        ...(query?.sectionKey ? { sectionKey: query.sectionKey } : {})
      },
      include: {
        author: true,
        draft: {
          select: {
            status: true,
            sectionLabel: true
          }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    const comments = await visibleComments(this.prisma, projectId, actorUserId, rawComments);
    return comments.map((comment) => ({
      id: comment.id,
      sectionKey: comment.sectionKey,
      draftId: comment.draftId,
      commentType: comment.commentType,
      bodyText: comment.bodyText,
      sourceLabel: comment.sourceLabel,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      author: comment.author
        ? {
            userId: comment.author.id,
            displayName: comment.author.displayName,
            initials: toInitials(comment.author.displayName)
          }
        : null,
      draft: comment.draft
    }));
  }

  async createComment(
    projectId: string,
    actorUserId: string,
    input: { sectionKey: string; draftId?: string; bodyText: string }
  ) {
    const member = await this.ensureInternalAccess(projectId, actorUserId);
    let artifactId: string | undefined;
    if (!input.sectionKey.startsWith("doc:")) {
      const artifact = await this.ensureCurrentArtifact(projectId, actorUserId, false);
      const parsed = liveDocArtifactSchema.parse(withoutLineage(artifact.payloadJson));
      if (!parsed.sections.some(row => row.sectionKey === input.sectionKey)) throw unavailableEvidence();
      artifactId = artifact.id;
    }
    const refs = await commentRefs(this.prisma, projectId, input.sectionKey, input.draftId ?? null, artifactId);
    const lineageJson = { __lineage: await sealShared(this.prisma, projectId, actorUserId, refs) };
    const comment = await this.prisma.$transaction(async tx => {
      const created = await tx.liveDocComment.create({
        data: {
          projectId,
          sectionKey: input.sectionKey,
          lineageJson,
          draftId: input.draftId ?? null,
          commentType: "review",
          bodyText: input.bodyText.trim(),
          authorUserId: actorUserId
        },
        include: {
          author: true
        }
      });
      const verifyExpiry = await lockLiveDocWriter(tx, projectId, actorUserId, member);
      if (input.draftId) {
        await tx.$queryRaw`SELECT id FROM live_doc_section_drafts
          WHERE project_id = ${projectId}::uuid AND id = ${input.draftId}::uuid FOR SHARE`;
        const current = await commentRefs(tx, projectId, input.sectionKey, input.draftId, artifactId);
        if (lineageDigest(current) !== lineageDigest(refs)) throw draftConflict();
      }
      await sealShared(tx, projectId, actorUserId, lineageJson.__lineage.refs);
      verifyExpiry();
      return created;
    }, { isolationLevel: "ReadCommitted", timeout: 15_000 });

    return {
      id: comment.id,
      sectionKey: comment.sectionKey,
      draftId: comment.draftId,
      bodyText: comment.bodyText,
      commentType: comment.commentType,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      author: comment.author
        ? {
            userId: comment.author.id,
            displayName: comment.author.displayName,
            initials: toInitials(comment.author.displayName)
          }
        : null
    };
  }

  async getSectionHistory(projectId: string, sectionKey: string, actorUserId: string, readOnly = false) {
    await this.ensureInternalAccess(projectId, actorUserId);
    // A proposal can reference any current source section, including an
    // attached PRD that is not the primary generated Live Doc artifact.
    let section: Pick<LiveDocSectionArtifact, "sectionKey" | "sectionLabel" | "anchorId" | "content"> | undefined;
    let versionId: string | null = null;
    if (sectionKey.startsWith("doc:")) {
      const id = sectionKey.slice(4);
      if (z.string().guid().safeParse(id).success) {
        const row = await this.prisma.documentSection.findFirst({
          where: { id, projectId, documentVersion: { projectId, status: { in: ["ready", "partial"] }, document: { projectId, archivedAt: null } } },
          include: { documentVersion: { include: { document: true } } }
        });
        if (row && row.documentVersionId === row.documentVersion.document.currentVersionId &&
            row.parseRevision === row.documentVersion.parseRevision &&
            (await readableVersions(this.prisma, projectId, actorUserId, [row.documentVersion])).length) {
          versionId = row.documentVersionId;
          section = { sectionKey, sectionLabel: row.headingPath.at(-1) ?? row.anchorId, anchorId: row.anchorId, content: row.normalizedText };
        }
      }
    } else {
      const artifact = await this.ensureCurrentArtifact(projectId, actorUserId, false, readOnly);
      section = liveDocArtifactSchema.parse(withoutLineage(artifact.payloadJson)).sections.find(candidate => candidate.sectionKey === sectionKey);
    }
    if (!section) {
      throw new AppError(404, "Live doc section not found", "live_doc_section_not_found");
    }

    const rawRevisions = await this.prisma.liveDocSectionRevision.findMany({
      where: {
        projectId,
        sectionKey
      },
      include: {
        actor: true,
        proposal: true
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }]
    });
    const revisions = await filterLinked(this.prisma, projectId, actorUserId, rawRevisions, row => [revisionRef(row)]);
    const effective = (await acceptedBySection(this.prisma, projectId, actorUserId, [sectionKey], versionId)).get(sectionKey);

    return {
      section: {
        sectionKey: section.sectionKey,
        sectionLabel: section.sectionLabel,
        anchorId: section.anchorId,
        currentContent: effective?.content ?? section.content
      },
      revisions: revisions.map((revision) => ({
        revisionId: revision.id,
        actor: revision.actor
          ? {
              userId: revision.actor.id,
              displayName: revision.actor.displayName,
              initials: toInitials(revision.actor.displayName)
            }
          : null,
        eventType: revision.eventType,
        timestamp: revision.createdAt,
        previousContent: revision.previousContent,
        nextContent: revision.nextContent,
        changeSummary: revision.changeSummary,
        proposal: revision.proposal
          ? {
              proposalId: revision.proposal.id,
              title: revision.proposal.title,
              status: revision.proposal.status
            }
          : null
      }))
    };
  }

  async getSectionProvenance(projectId: string, sectionKey: string, actorUserId: string, readOnly = false) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const artifact = await this.ensureCurrentArtifact(projectId, actorUserId, false, readOnly);
    const parsed = liveDocArtifactSchema.parse(withoutLineage(artifact.payloadJson));
    const original = parsed.sections.find(candidate => candidate.sectionKey === sectionKey);
    if (!original) throw new AppError(404, "Live doc section not found", "live_doc_section_not_found");
    const accepted = await acceptedBySection(this.prisma, projectId, actorUserId, [sectionKey], null);
    const section = effectiveSection(original, accepted.get(sectionKey));

    const documentSectionIds = section.sourceRefs
      .filter((ref) => ref.refType === "document_section")
      .map((ref) => ref.refId);
    const changeProposalIds = section.sourceRefs
      .filter((ref) => ref.refType === "change_proposal")
      .map((ref) => ref.refId);
    const decisionIds = section.sourceRefs
      .filter((ref) => ref.refType === "decision_record")
      .map((ref) => ref.refId);

    const [rawSections, rawChanges, rawDecisions] = await Promise.all([
      documentSectionIds.length
        ? this.prisma.documentSection.findMany({
            where: {
              id: { in: documentSectionIds },
              projectId,
              documentVersion: { projectId, status: { in: ["ready", "partial"] }, document: { projectId, archivedAt: null } }
            },
            include: {
              documentVersion: {
                include: {
                  document: true
                }
              }
            }
          })
        : Promise.resolve([]),
      this.prisma.specChangeProposal.findMany({
        where: {
          projectId,
          OR: [
            ...(changeProposalIds.length ? [{ id: { in: changeProposalIds } }] : []),
            ...(documentSectionIds.length
              ? [
                  {
                    links: {
                      some: {
                        linkType: "document_section" as const,
                        linkRefId: { in: documentSectionIds }
                      }
                    }
                  }
                ]
              : [])
          ]
        },
        include: {
          links: true
        },
        orderBy: { acceptedAt: "desc" }
      }),
      decisionIds.length
        ? this.prisma.decisionRecord.findMany({
            where: {
              projectId,
              id: { in: decisionIds }
            }
          })
        : Promise.resolve([])
    ]);

    const [supportingSections, linkedChanges, linkedDecisions] = await Promise.all([
      filterLinked(this.prisma, projectId, actorUserId, rawSections, row => [{ kind: "document_section", id: row.id }]),
      filterLinked(this.prisma, projectId, actorUserId, rawChanges, row => [{ kind: "change_proposal", id: row.id }]),
      filterLinked(this.prisma, projectId, actorUserId, rawDecisions, row => [{ kind: "decision_record", id: row.id }])
    ]);
    const linkedMessages = await this.reviewedMessages(projectId, actorUserId, linkedChanges, [
      { kind: "artifact", id: artifact.id, hash: lineageDigest(artifact.payloadJson) },
      ...supportingSections.map(row => ({ kind: "document_section", id: row.id })),
      ...linkedDecisions.map(row => ({ kind: "decision_record", id: row.id })),
      ...[...accepted.values()].map(row => row.ref)
    ]);
    const overlayMarkers = buildOverlayMarkers({ section, linkedChanges });

    return {
      section: {
        sectionKey: section.sectionKey,
        sectionLabel: section.sectionLabel,
        content: section.content
      },
      currentInterpretation: section.content,
      overlayMarkers,
      suggestedPrompts: [
        `Show source evidence for ${section.sectionLabel}`,
        `List accepted changes for ${section.sectionLabel}`,
        `Explain current truth for ${section.sectionLabel}`
      ],
      conflicts: overlayMarkers.filter((marker) => marker.markerType === "conflict_detected_internal_only"),
      supportingSections: supportingSections.map((candidate) => ({
        sectionId: candidate.id,
        documentId: candidate.documentVersion.documentId,
        documentVersionId: candidate.documentVersionId,
        title: candidate.documentVersion.document.title,
        anchorId: candidate.anchorId,
        pageNumber: candidate.pageNumber,
        excerpt: candidate.normalizedText.slice(0, 320)
      })),
      linkedChanges: linkedChanges.map((proposal) => ({
        proposalId: proposal.id,
        title: proposal.title,
        summary: proposalEvidenceText(proposal) ?? "",
        status: proposal.status
      })),
      linkedDecisions: linkedDecisions.map((decision) => ({
        decisionId: decision.id,
        title: decision.title,
        statement: decision.statement,
        status: decision.status
      })),
      linkedMessageRefs: linkedMessages.map((message) => ({
        messageId: message.id,
        threadId: message.threadId,
        senderLabel: message.senderLabel,
        sentAt: message.sentAt,
        excerpt: message.bodyText.slice(0, 280)
      })),
      openTargets: {
        section: {
          targetType: "live_doc_section",
          targetRef: { sectionKey: section.sectionKey }
        },
        supportingSections: supportingSections.map((candidate) => ({
          targetType: "document_section",
          targetRef: {
            documentId: candidate.documentVersion.documentId,
            documentVersionId: candidate.documentVersionId,
            anchorId: candidate.anchorId,
            ...(candidate.pageNumber ? { pageNumber: candidate.pageNumber } : {})
          }
        })),
        messages: linkedMessages.map((message) => ({
          targetType: "message",
          targetRef: {
            messageId: message.id,
            threadId: message.threadId
          }
        })),
        changes: linkedChanges.map((proposal) => ({
          targetType: "change_proposal",
          targetRef: {
            proposalId: proposal.id
          }
        }))
      }
    };
  }

  async generateDiagram(
    projectId: string,
    actorUserId: string,
    input: { kind: "system" | "usecase" | "flowchart" | "sequence" }
  ) {
    await this.ensureInternalAccess(projectId, actorUserId);
    const artifact = await this.ensureCurrentArtifact(projectId, actorUserId, false);
    const parsed = liveDocArtifactSchema.parse(withoutLineage(artifact.payloadJson));
    const sections = parsed.sections.slice(0, 8);
    const keys = sections.map(section => section.sectionKey);
    const accepted = await acceptedBySection(this.prisma, projectId, actorUserId, keys, null);
    const prompt = [
      `Generate a ${input.kind} mermaid diagram for this live doc.`,
      "Use only the supplied current-truth sections.",
      JSON.stringify(sections.map(section => effectiveSection(section, accepted.get(section.sectionKey))), null, 2)
    ].join("\n\n");

    const fallback = {
      mermaid: [
        "flowchart TD",
        '  overview["Product Overview"]',
        '  flows["Main Flows"]',
        '  constraints["Constraints"]',
        '  integrations["Integrations"]',
        "  overview --> flows",
        "  flows --> constraints",
        "  flows --> integrations"
      ].join("\n")
    };

    const check = async () => {
      await assertLiveArtifact(this.prisma, projectId, actorUserId, artifact, parsed);
      const current = await acceptedBySection(this.prisma, projectId, actorUserId, keys, null);
      if (lineageDigest([...current]) !== lineageDigest([...accepted])) throw unavailableEvidence();
    };
    await check();
    const result = await withAiDispatch(check, () => this.generationProvider.generateObject({
      prompt,
      schema: z.object({ mermaid: z.string().min(1) }),
      fallback: () => fallback
    }));
    await check();
    const citedSections = parsed.sections.slice(0, Math.min(3, parsed.sections.length));
    return {
      kind: input.kind,
      mermaid: result.mermaid,
      generatedFromArtifactVersionId: artifact.id,
      citations: citedSections.map((section) => ({
        type: "live_doc_section",
        refId: section.sectionKey,
        label: section.sectionLabel
      })),
      openTargets: citedSections.map((section) => ({
        targetType: "live_doc_section",
        targetRef: {
          sectionKey: section.sectionKey
        }
      }))
    };
  }

  private mapProposalMarker(
    proposal: {
      id: string;
      title: string;
      summary: string;
      status: string;
      oldUnderstandingJson: unknown;
      newUnderstandingJson: unknown;
      createdAt: Date;
      acceptedAt?: Date | null;
      acceptedBy?: string | null;
      accepter?: { id: string; displayName: string } | null;
      links: Array<{ linkType: string; linkRefId: string }>;
    },
    status: "pending" | "accepted" | "rejected",
    messageById: Map<string, { id: string; threadId: string; senderLabel: string; sentAt: Date; bodyText: string; providerPermalink?: string | null }>
  ) {
    const ids = [...new Set(proposalRefs(proposal, "document_section"))];
    const target = ids.length === 1 ? ids[0] : null;
    const recorded = status === "accepted" && hasRecordedApproval(proposal);
    const summary = recorded ? proposalEvidenceText(proposal) ?? "" : proposal.summary;
    return {
      markerId: `proposal:${proposal.id}`,
      proposalId: proposal.id,
      status,
      markerType: "proposal_marker",
      sectionKey: target ? `doc:${target}` : null,
      documentSectionId: target,
      title: proposal.title,
      summary,
      oldUnderstanding: proposal.oldUnderstandingJson,
      newUnderstanding: recorded ? summary : proposal.newUnderstandingJson,
      changeSummary: summary,
      acceptedBy: recorded && proposal.accepter && proposal.accepter.id === proposal.acceptedBy
        ? { userId: proposal.accepter.id, displayName: proposal.accepter.displayName } : null,
      acceptedAt: recorded ? proposal.acceptedAt ?? null : null,
      createdAt: proposal.createdAt,
      sourceMessages: this.mapProposalSourceMessages(proposal, messageById)
    };
  }

  private mapProposalSourceMessages(
    proposal: { links: Array<{ linkType: string; linkRefId: string }> },
    messageById: Map<string, { id: string; threadId: string; senderLabel: string; sentAt: Date; bodyText: string; providerPermalink?: string | null }>
  ) {
    return proposalRefs(proposal, "message")
      .map((messageId) => messageById.get(messageId))
      .filter((message): message is NonNullable<typeof message> => Boolean(message))
      .map((message) => ({
        messageId: message.id,
        threadId: message.threadId,
        senderLabel: message.senderLabel,
        sentAt: message.sentAt,
        excerpt: message.bodyText.slice(0, 320),
        providerPermalink: message.providerPermalink ?? null
      }));
  }

  private primarySourceInclude() {
    return {
      document: true,
      documentVersion: true,
      setter: true
    } as const;
  }

  private async loadPrimarySource(projectId: string, actorUserId: string, db: Prisma.TransactionClient = this.prisma) {
    const source = await db.projectLiveDocSource.findUnique({
      where: { projectId },
      include: this.primarySourceInclude()
    });
    if (!source) return null;
    const { document, documentVersion: version } = source;
    if (document.archivedAt || document.projectId !== projectId ||
        source.documentVersionId !== document.currentVersionId ||
        (source.documentVersionId && (!version || version.projectId !== projectId ||
          version.documentId !== document.id || !(await readableVersions(db, projectId, actorUserId, [version])).length))) {
      throw this.sourceRefreshRequired();
    }
    return source;
  }

  private async confirmPrimary(
    tx: Prisma.TransactionClient, projectId: string, actorUserId: string,
    expected: { documentId: string; documentVersionId: string | null;
      documentVersion: { parseRevision: number; checksumSha256: string; sourceLabel: string | null } | null } | null
  ) {
    // Re-read in a separate READ COMMITTED statement after acquiring each
    // potentially contended lock. Check the actual source, even for a save
    // whose response will show the selected PRD beside a generated section.
    await tx.$queryRaw`SELECT id FROM project_live_doc_sources WHERE project_id = ${projectId}::uuid FOR SHARE`;
    if (expected) {
      await tx.$queryRaw`SELECT id FROM documents
        WHERE id = ${expected.documentId}::uuid AND project_id = ${projectId}::uuid FOR SHARE`;
      if (expected.documentVersionId) await tx.$queryRaw`SELECT id FROM document_versions
        WHERE id = ${expected.documentVersionId}::uuid AND project_id = ${projectId}::uuid FOR SHARE`;
    }
    const current = await this.loadPrimarySource(projectId, actorUserId, tx);
    if (current?.documentId !== expected?.documentId || current?.documentVersionId !== expected?.documentVersionId ||
        current?.documentVersion?.parseRevision !== expected?.documentVersion?.parseRevision ||
        current?.documentVersion?.checksumSha256 !== expected?.documentVersion?.checksumSha256 ||
        current?.documentVersion?.sourceLabel !== expected?.documentVersion?.sourceLabel) throw this.sourceRefreshRequired();
    return current;
  }

  private sourceRefreshRequired() {
    return new AppError(409, "Primary document changed or access was withdrawn. Select a current source.", "live_doc_source_refresh_required");
  }

  private async readableMessages(projectId: string, ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.prisma.communicationMessage.findMany({
      where: { ...readableCommunicationWhere(projectId), id: { in: ids } },
      select: { ...readableCommunicationSelect, id: true, threadId: true, senderLabel: true, sentAt: true,
        bodyText: true, bodyHtml: true, bodyHash: true, providerPermalink: true }
    });
    return rows.filter(row => canReadCommunicationMessage(row) &&
      stableBodyHash(row.bodyText, row.bodyHtml) === row.bodyHash);
  }

  private async reviewedMessages(projectId: string, actorUserId: string,
    proposals: Array<SpecChangeProposal & { links: SpecChangeLink[] }>, roots: LineageRef[]) {
    // An ID lookup after filtering a proposal is a second observation. Bind
    // excerpts to the proposal as read, never to a newer body or channel.
    const hashes = new Map<string, string>();
    for (const proposal of proposals) {
      const links = [...proposal.links].sort((a, b) => a.id.localeCompare(b.id));
      const pinned = readLineage(proposal.lineageJson);
      for (const link of links) {
        if (link.linkType !== "message") continue;
        const id = link.linkRefId;
        const hash = pinned?.find(ref => ref.kind === "message" && ref.id === id)?.hash;
        if (!hash || (hashes.has(id) && hashes.get(id) !== hash)) throw unavailableEvidence();
        hashes.set(id, hash);
      }
      roots.push({ kind: "change_proposal", id: proposal.id, hash: proposalDigest(proposal,
        links.map(({ linkType, linkRefId, relationship, projectId }) => ({ linkType, linkRefId, relationship, projectId }))) });
    }
    if (!hashes.size) return [];
    const messages = await this.readableMessages(projectId, [...hashes.keys()]);
    if (messages.length !== hashes.size || messages.some(m => m.bodyHash !== hashes.get(m.id))) throw unavailableEvidence();
    // Include all displayed sources and the signed reader after fetching
    // the bodies. A revoked channel, changed review or logout invalidates
    // the response, including its embedded summaries and open targets.
    await sealShared(this.prisma, projectId, actorUserId, [
      ...roots, ...messages.map(m => ({ kind: "message", id: m.id, hash: m.bodyHash }))
    ]);
    // Graph traversal can itself wait after checking the session.
    if (!(await authorizeLineage(this.prisma, projectId, actorUserId, [[]]))[0]) throw unavailableEvidence();
    return messages;
  }

  private toSourcePayload(source: any) {
    const version = source.documentVersion ?? null;
    const sourceStatus =
      !source.document
        ? "missing"
        : !version
          ? "processing"
          : version.status === "ready" || version.status === "partial"
            ? "ready"
            : version.status === "failed"
              ? "not_viewable"
              : "processing";
    return {
      sourceStatus,
      documentId: source.documentId,
      documentVersionId: source.documentVersionId,
      documentKind: source.document?.kind ?? null,
      title: source.document?.title ?? null,
      parseStatus: version?.status ?? null,
      sourceKind: source.sourceKind,
      setAt: source.updatedAt?.toISOString?.() ?? source.createdAt?.toISOString?.() ?? null,
      setByUserId: source.setByUserId
    };
  }

  private async getPrdBackedCurrent(projectId: string, actorUserId: string, projectName: string) {
    const source = await this.loadPrimarySource(projectId, actorUserId);
    if (!source) return null;
    const sourcePayload = this.toSourcePayload(source);
    if (sourcePayload.sourceStatus !== "ready") {
      return {
        projectName,
        docType: "LIVE_DOC",
        sourceStatus: sourcePayload.sourceStatus,
        source: sourcePayload,
        version: null,
        status: "draft",
        sections: [],
        comments: []
      };
    }

    const documentVersionId = source.documentVersionId ?? source.document.currentVersionId;
    if (!documentVersionId) return null;
    const parseRevision = source.documentVersion?.parseRevision ?? 1;
    const sections = await this.prisma.documentSection.findMany({
      where: { projectId, documentVersionId, parseRevision },
      orderBy: { orderIndex: "asc" }
    });
    const [rawDrafts, rawRevisions, rawChanges, rawComments, rawEmbeds, effective] = await Promise.all([
      this.prisma.liveDocSectionDraft.findMany({
        where: { projectId },
        include: { creator: true, linkedProposal: true }
      }),
      this.prisma.liveDocSectionRevision.findMany({
        where: { projectId },
        include: { actor: true, proposal: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100
      }),
      this.prisma.specChangeLink.findMany({
        where: {
          projectId,
          linkType: "document_section",
          linkRefId: { in: sections.map((section: PrdBackedSection) => section.id) }
        },
        include: {
          proposal: {
            include: { links: true }
          }
        }
      }),
      this.prisma.liveDocComment.findMany({
        where: { projectId },
        include: { author: true },
        orderBy: { createdAt: "desc" },
        take: 50
      }),
      this.prisma.liveDocSectionDiagram.findMany({
        where: {
          projectId,
          diagram: { status: "active" }
        },
        include: { diagram: true },
        orderBy: [{ sectionKey: "asc" }, { sortOrder: "asc" }, { embeddedAt: "asc" }]
      }),
      acceptedBySection(this.prisma, projectId, actorUserId, sections.map(s => "doc:" + s.id), documentVersionId)
    ]);

    const sectionKeys = new Set(sections.map(section => "doc:" + section.id));
    const [drafts, revisions, linkedChanges, comments, diagramEmbeds] = await Promise.all([
      filterLinked(this.prisma, projectId, actorUserId, rawDrafts.filter(row => sectionKeys.has(row.sectionKey)), draftRefs),
      filterLinked(this.prisma, projectId, actorUserId, rawRevisions.filter(row => sectionKeys.has(row.sectionKey)),
        row => [revisionRef(row)]),
      filterLinked(this.prisma, projectId, actorUserId, rawChanges,
        row => [{ kind: "change_proposal", id: row.proposal.id }]),
      visibleComments(this.prisma, projectId, actorUserId, rawComments.filter(row => sectionKeys.has(row.sectionKey))),
      filterLinked(this.prisma, projectId, actorUserId, rawEmbeds.filter(row => sectionKeys.has(row.sectionKey)),
        row => [{ kind: "diagram", id: row.diagram.id }])
    ]);
    const draftBySection = new Map(drafts.map((draft: any) => [draft.sectionKey, draft]));
    const latestRevisionBySection = new Map(
      unique(revisions, (revision: any) => revision.sectionKey).map((revision: any) => [revision.sectionKey, revision])
    );
    const acceptedLinksBySection = new Map<string, any[]>();
    const pendingLinksBySection = new Map<string, any[]>();
    for (const link of linkedChanges) {
      if (!link.proposal) continue;
      const target =
        hasRecordedApproval(link.proposal)
          ? acceptedLinksBySection
          : link.proposal.status === "detected" || link.proposal.status === "needs_review"
            ? pendingLinksBySection
            : null;
      if (!target) continue;
      const existing = target.get(link.linkRefId) ?? [];
      existing.push(link.proposal);
      target.set(link.linkRefId, existing);
    }
    const diagramsBySection = new Map<string, typeof diagramEmbeds>();
    for (const embed of diagramEmbeds) {
      const existing = diagramsBySection.get(embed.sectionKey) ?? [];
      existing.push(embed);
      diagramsBySection.set(embed.sectionKey, existing);
    }

    return {
      projectName,
      docType: "LIVE_DOC",
      sourceStatus: "ready",
      source: sourcePayload,
      version: {
        artifactVersionId: null,
        versionNumber: null,
        generatedAt: source.documentVersion?.processedAt ?? source.updatedAt
      },
      status: this.computeStatus(drafts),
      sections: sections.map((section: PrdBackedSection) => {
        const sectionKey = `doc:${section.id}`;
        const draft = draftBySection.get(sectionKey);
        const latestRevision = latestRevisionBySection.get(sectionKey);
        const accepted = (acceptedLinksBySection.get(section.id) ?? []).sort((a, b) =>
          b.acceptedAt.getTime() - a.acceptedAt.getTime() || b.id.localeCompare(a.id));
        const approvedWording = accepted.flatMap(proposal => {
          const body = proposalEvidenceText(proposal);
          return body === null ? [] : [body];
        });
        const pending = pendingLinksBySection.get(section.id) ?? [];
        const acceptedRevision = effective.get(sectionKey);
        const currentText = acceptedRevision?.content ?? section.normalizedText;
        const hasPendingReview =
          Boolean(draft && (draft.status === "draft" || draft.status === "needs_review")) ||
          pending.some((proposal) => proposal?.status === "detected" || proposal?.status === "needs_review");
        const documentTarget = {
          targetType: "document_section",
          targetRef: {
            documentId: source.documentId,
            documentVersionId,
            anchorId: section.anchorId,
            pageNumber: section.pageNumber
          }
        };
        return {
          id: sectionKey,
          sectionKey,
          anchorId: section.anchorId,
          sectionLabel: section.headingPath.at(-1) ?? section.anchorId,
          type: "body",
          sourceDocumentId: source.documentId,
          sourceDocumentVersionId: documentVersionId,
          documentSectionId: section.id,
          pageNumber: section.pageNumber,
          headingPath: section.headingPath,
          originalText: section.normalizedText,
          currentText,
          effectiveText: currentText,
          content: currentText,
          currentTruthSummary: approvedWording,
          hasCurrentTruthOverlay: Boolean(acceptedRevision),
          hasPendingReview,
          acceptedChangeSummaries: approvedWording,
          overlayMarkers: accepted.map((proposal) => ({
            markerType: "accepted_change",
            label: proposal?.title ?? "Accepted change",
            refType: "change_proposal",
            refId: proposal?.id,
            visibility: "client_safe",
            status: proposal?.status,
            acceptedBy: proposal?.acceptedBy ?? null,
            acceptedAt: proposal?.acceptedAt ?? null,
            openTargets: proposal ? proposalOpenTargets(proposal) : []
          })),
          pendingMarkers: [
            ...(draft && (draft.status === "draft" || draft.status === "needs_review")
              ? [
                  {
                    markerType: "pending_review_internal_only",
                    label: draft.linkedProposal?.title ?? "Pending review",
                    refType: "change_proposal",
                    refId: draft.linkedProposalId ?? draft.linkedProposal?.id,
                    visibility: "internal",
                    status: draft.status,
                    proposalId: draft.linkedProposalId ?? draft.linkedProposal?.id ?? null,
                    affectedDocumentSectionId: section.id,
                    linkedMessageRefs: proposalRefs(draft.linkedProposal, "message").map((messageId) => ({ messageId })),
                    linkedThreadRefs: proposalRefs(draft.linkedProposal, "thread").map((threadId) => ({ threadId })),
                    linkedBrainNodeIds: proposalRefs(draft.linkedProposal, "brain_node"),
                    openTargets: draft.linkedProposal ? proposalOpenTargets(draft.linkedProposal) : []
                  }
                ]
              : []),
            ...pending.map((proposal) => ({
              markerType: "pending_review_internal_only",
              label: proposal?.title ?? "Pending review",
              refType: "change_proposal",
              refId: proposal?.id,
              visibility: "internal",
              status: proposal?.status,
              proposalId: proposal?.id,
              affectedDocumentSectionId: section.id,
              summary: proposal?.summary ?? null,
              linkedMessageRefs: proposalRefs(proposal, "message").map((messageId) => ({ messageId })),
              linkedThreadRefs: proposalRefs(proposal, "thread").map((threadId) => ({ threadId })),
              linkedBrainNodeIds: proposalRefs(proposal, "brain_node"),
              openTargets: proposal ? proposalOpenTargets(proposal) : []
            }))
          ],
          linkedMessageRefs: unique(
            [...accepted, ...pending].flatMap((proposal) =>
              proposalRefs(proposal, "message").map((messageId) => ({ messageId }))
            ),
            (ref) => ref.messageId
          ),
          linkedDecisionIds: accepted.map((proposal) => proposal?.decisionRecordId).filter(Boolean),
          linkedBrainNodeIds: Array.from(new Set([...accepted, ...pending].flatMap((proposal) => proposalRefs(proposal, "brain_node")))),
          citations: [
            {
              citationType: "document_section",
              refId: section.id,
              label: section.headingPath.join(" > ") || "Source section"
            }
          ],
          openTargets: [
            documentTarget,
            {
              targetType: "live_doc_section",
              targetRef: {
                sectionKey,
                documentSectionId: section.id
              }
            }
          ],
          provenanceOpenTarget: documentTarget,
          diagrams: (diagramsBySection.get(sectionKey) ?? []).map((embed) => ({
            id: embed.diagram.id,
            title: embed.diagram.title,
            description: embed.diagram.description,
            diagramType: embed.diagram.diagramType,
            mermaidSource: embed.diagram.mermaidSource,
            source: embed.diagram.source,
            embeddedAt: embed.embeddedAt.toISOString(),
            sortOrder: embed.sortOrder
          })),
          lastEditedAt: latestRevision?.createdAt ?? draft?.updatedAt ?? null,
          lastEditedBy: null,
          hasHistory: Boolean(acceptedRevision || latestRevision)
        };
      }),
      comments: comments.map((comment: any) => ({
        id: comment.id,
        authorInitials: toInitials(comment.author?.displayName ?? comment.sourceLabel ?? "System"),
        authorName: comment.author?.displayName ?? comment.sourceLabel ?? "System",
        time: comment.createdAt.toISOString(),
        date: comment.createdAt.toISOString(),
        content: comment.bodyText,
        source: comment.commentType,
        sectionKey: comment.sectionKey
      }))
    };
  }

  private async resolvePrdBackedSection(projectId: string, actorUserId: string, sectionKey: string) {
    if (!sectionKey.startsWith("doc:")) return null;
    const documentSectionId = sectionKey.slice(4);
    const source = await this.loadPrimarySource(projectId, actorUserId);
    if (!source) return null;
    const documentVersionId = source.documentVersionId ?? source.document.currentVersionId;
    if (!documentVersionId || (source.documentVersion?.status !== "ready" && source.documentVersion?.status !== "partial")) return null;
    const sections = await this.prisma.documentSection.findMany({
      where: {
        projectId,
        id: documentSectionId,
        documentVersionId,
        parseRevision: source.documentVersion?.parseRevision ?? 1
      },
      take: 1
    });
    const section = sections[0] as PrdBackedSection | undefined;
    return section ? { source, documentVersionId, section } : null;
  }

  refreshCurrentArtifact(projectId: string, actorUserId?: string | null,
    options?: RefreshOptions & { issued?: undefined }): Promise<ArtifactVersion>;
  refreshCurrentArtifact(projectId: string, actorUserId: string | null | undefined,
    options: RefreshOptions): Promise<ArtifactVersion | null>;
  async refreshCurrentArtifact(projectId: string, actorUserId?: string | null, options?: RefreshOptions) {
    const issued = options?.issued;
    if (issued && (actorUserId || options.proposalId || issued.name !== JobNames.generateLiveDoc ||
        issued.payload.projectId !== projectId || options.reason !== "product_brain_accepted" ||
        issued.payload.reason !== options.reason)) {
      throw new AppError(409, "Source refresh identity mismatch", "source_refresh_mismatch");
    }
    const decision = options?.decision;
    if (decision) {
      if (actorUserId || options.issued || options.reason !== decision.payload.reason) throw unavailableEvidence();
      checkDecisionTarget(decision, projectId, options.proposalId);
    }
    const member = actorUserId ? await this.ensureInternalAccess(projectId, actorUserId) : null;
    const primary = actorUserId ? await this.loadPrimarySource(projectId, actorUserId) : null;
    let trigger: Lineage | undefined;
    const proposal = options?.proposalId ? await this.prisma.specChangeProposal.findFirst({
      where: { id: options.proposalId, projectId }, select: projectionProposalSelect
    }) : null;
    if (options?.proposalId) {
      if (!hasRecordedApproval(proposal ?? undefined)) throw unavailableEvidence();
      trigger = await sealShared(this.prisma, projectId, actorUserId, [{ kind: "change_proposal", id: options.proposalId }]);
    }
    const currentBrain = {
      where: { projectId, artifactType: "product_brain", status: "accepted" },
      orderBy: { versionNumber: "desc" }
    } as const;
    const productBrainArtifact = await this.prisma.artifactVersion.findFirst(currentBrain);
    if (!productBrainArtifact) {
      throw new AppError(409, "Live doc is not ready until Product Brain is accepted", "live_doc_not_ready");
    }
    // Ordinary source publication belongs to one Brain. Its successor has
    // a separate receipt. The proposal outbox below follows its approval.
    if (issued && issued.idempotencyKey !== jobKeys.generateLiveDoc(projectId, productBrainArtifact.id + ":product_brain_accepted")) {
      return null;
    }

    // A later accepted Brain may legitimately supersede the linked version.
    // Publish from that snapshot only if it still carries the exact approval.
    if (proposal) requireProjectedChange(productBrainArtifact.payloadJson, proposal);
    const productBrain = productBrainSchema.parse(withoutLineage(productBrainArtifact.payloadJson));
    const input = await sealShared(this.prisma, projectId, actorUserId, [
      { kind: "artifact", id: productBrainArtifact.id, hash: lineageDigest(productBrainArtifact.payloadJson) },
      ...productBrain.recentAcceptedChanges.map(change => ({ kind: "change_proposal", id: change.proposalId })),
      ...productBrain.acceptedDecisions.map(item => ({ kind: "decision_record", id: item.decisionId }))
    ]);
    const compiled = await this.compileSections(projectId, productBrain, input);
    // Retrieval and Preflight read the persisted artifact directly. Publish
    // the same approved wording as the UI and bind it to the exact proposal.
    const keys = compiled.map(section => section.sectionKey);
    const accepted = await acceptedBySection(this.prisma, projectId, actorUserId, keys, null);
    const sections = compiled.map(section => effectiveSection(section, accepted.get(section.sectionKey)));
    const payload = {
      generatedFromProductBrainId: productBrainArtifact.id,
      sections,
      sourceRefs: unique(sections.flatMap((section) => section.sourceRefs), (ref) => `${ref.refType}:${ref.refId}`)
    } satisfies LiveDocArtifact;
    const lineage = await sealShared(this.prisma, projectId, actorUserId, [...input.refs, ...artifactInputs(payload)]);
    const sealed = { ...payload, __lineage: lineage };
    const signature = this.computeSignature(productBrainArtifact.id, sealed);

    return this.prisma.$transaction(async tx => {
      // Serialize even a first publication, when there is no row to lock.
      // A second reader must use the winner's version and history.
      if (decision) await lockDecisionTrigger(tx, decision);
      await lockLiveDocPublication(tx, projectId);
      if (decision) await lockDecisionAttempt(tx, decision);
      await lockBrainRefresh(tx, options?.issued);
      const latestLiveDocArtifact = await tx.artifactVersion.findFirst({
        where: { projectId, artifactType: "live_doc", status: "accepted" },
        orderBy: { versionNumber: "desc" }
      });
      const confirmInputs = async () => {
        // The revision and audit writes can both wait. Lock the request's
        // current grant and the Brain only after those waits, up to commit.
        const verifyExpiry = member && actorUserId ? await lockLiveDocWriter(tx, projectId, actorUserId, member) : null;
        if (actorUserId) await this.confirmPrimary(tx, projectId, actorUserId, primary);
        await tx.$queryRaw`SELECT id FROM artifact_versions
          WHERE id = ${productBrainArtifact.id}::uuid AND project_id = ${projectId}::uuid FOR SHARE`;
        // The worker runs inside an existing Serializable transaction. Its
        // earlier view cannot establish that a source is still authorized.
        await withCommittedWorkerRead(tx, async db => {
          const head = await db.artifactVersion.findFirst({ ...currentBrain, select: { id: true } });
          if (head?.id !== productBrainArtifact.id) throw unavailableEvidence();
          const current = await acceptedBySection(db, projectId, actorUserId, keys, null);
          if (lineageDigest([...current]) !== lineageDigest([...accepted])) throw draftConflict();
          if (trigger) await sealShared(db, projectId, actorUserId, trigger.refs);
          const checked = await sealShared(db, projectId, actorUserId, lineage.refs);
          if (lineageDigest(checked) !== lineageDigest(lineage)) throw unavailableEvidence();
        });
        verifyExpiry?.();
      };
      if (latestLiveDocArtifact?.changeSummary === signature &&
          lineageDigest(latestLiveDocArtifact.payloadJson) === lineageDigest(sealed)) {
        await confirmInputs();
        return latestLiveDocArtifact;
      }

      // Previous text is safe only if its complete original evidence
      // remains present at exactly the same revision.
      const oldRefs = readLineage(latestLiveDocArtifact?.payloadJson);
      const previous = (() => {
        if (!latestLiveDocArtifact || !oldRefs?.some(ref =>
          ref.kind === "artifact" && ref.id === productBrainArtifact.id && ref.hash)) return null;
        const currentPins = new Set(lineage.refs.map(ref => lineageDigest(ref)));
        if (!oldRefs.every(ref => currentPins.has(lineageDigest(ref)))) return null;
        return liveDocArtifactSchema.safeParse(withoutLineage(latestLiveDocArtifact.payloadJson)).data;
      })();
      const latestAny = await tx.artifactVersion.findFirst({
        where: { projectId, artifactType: "live_doc" },
        orderBy: { versionNumber: "desc" },
        select: { id: true, versionNumber: true }
      });
      await tx.artifactVersion.updateMany({
        where: { projectId, artifactType: "live_doc", status: "accepted" },
        data: { status: "superseded" }
      });
      const created = await tx.artifactVersion.create({
        data: {
          projectId,
          artifactType: "live_doc",
          versionNumber: (latestAny?.versionNumber ?? 0) + 1,
          parentVersionId: latestAny?.id ?? null,
          status: "accepted",
          payloadJson: sealed as object,
          sourceRefsJson: payload.sourceRefs as object,
          changeSummary: signature,
          createdBy: actorUserId ?? null,
          acceptedAt: new Date()
        }
      });

      // The draft retains the exact base its author reviewed. Supersession,
      // publication, all changed sections and the audit commit together.
      // Each refresh revision refers to this exact publication. Its digest
      // covers the complete sealed manifest. Readers follow that edge and
      // verify every input without copying the project into every section.
      await this.recordPublishedRefreshRevisions(tx, projectId, previous ?? null, payload, created.id,
        actorUserId ?? null, { v: 1, refs: [{ kind: "artifact", id: created.id, hash: lineageDigest(sealed) }] });
      const project = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { orgId: true } });
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId: actorUserId ?? null,
        eventType: "live_doc_generated",
        entityType: "artifact_version",
        entityId: created.id,
        payload: {
          reason: options?.reason ?? "refresh",
          generatedFromProductBrainId: productBrainArtifact.id
        }
      });
      await confirmInputs();
      return created;
    }, { isolationLevel: "ReadCommitted", timeout: 15_000 });
  }

  private async ensureCurrentArtifact(projectId: string, actorUserId: string, forceRefresh: boolean, readOnly = false) {
    if (forceRefresh) {
      if (readOnly) throw unavailableEvidence();
      return this.refreshCurrentArtifact(projectId, actorUserId, { reason: "forced_read_refresh" });
    }

    const [productBrainArtifact, liveDocArtifact] = await Promise.all([
      this.prisma.artifactVersion.findFirst({
        where: {
          projectId,
          artifactType: "product_brain",
          status: "accepted"
        },
        orderBy: { versionNumber: "desc" }
      }),
      this.prisma.artifactVersion.findFirst({
        where: {
          projectId,
          artifactType: "live_doc",
          status: "accepted"
        },
        orderBy: { versionNumber: "desc" }
      })
    ]);

    if (!productBrainArtifact) {
      throw new AppError(409, "Live doc is not ready until Product Brain is accepted", "live_doc_not_ready");
    }

    if (!liveDocArtifact || !liveDocArtifact.changeSummary?.includes(productBrainArtifact.id)) {
      if (readOnly) throw unavailableEvidence();
      return this.refreshCurrentArtifact(projectId, actorUserId, { reason: "stale_or_missing" });
    }

    const parsed = liveDocArtifactSchema.parse(withoutLineage(liveDocArtifact.payloadJson));
    if (parsed.generatedFromProductBrainId !== productBrainArtifact.id) throw unavailableEvidence();
    await assertLiveArtifact(this.prisma, projectId, actorUserId, liveDocArtifact, parsed);
    return liveDocArtifact;
  }

  private async ensureInternalAccess(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    if (member.projectRole === "client") {
      throw new AppError(403, "Clients cannot access the live doc surface", "live_doc_access_denied");
    }
    return member as typeof member & { projectRole: InternalMemberRole };
  }

  private computeStatus(drafts: Array<{ status: string }>) {
    if (drafts.some((draft) => draft.status === "draft")) {
      return "draft";
    }
    if (drafts.some((draft) => draft.status === "needs_review")) {
      return "review";
    }
    return "accepted";
  }

  private mapSourceRefToOpenTarget(ref: SourceRef) {
    switch (ref.refType) {
      case "document_section":
        return {
          targetType: "document_section",
          targetRef: {
            ...(ref.documentId ? { documentId: ref.documentId } : {}),
            ...(ref.documentVersionId ? { documentVersionId: ref.documentVersionId } : {}),
            ...(ref.anchorId ? { anchorId: ref.anchorId } : {}),
            ...(ref.pageNumber ? { pageNumber: ref.pageNumber } : {})
          }
        };
      case "message":
        return {
          targetType: "message",
          targetRef: {
            messageId: ref.refId
          }
        };
      case "brain_node":
        return {
          targetType: "brain_node",
          targetRef: {
            nodeId: ref.refId
          }
        };
      case "change_proposal":
        return {
          targetType: "change_proposal",
          targetRef: {
            proposalId: ref.refId
          }
        };
      case "decision_record":
        return {
          targetType: "decision_record",
          targetRef: {
            decisionId: ref.refId
          }
        };
    }
  }

  private proposalTypeForSection(sectionKey: string) {
    return sectionKey === "accepted-decisions" ? "decision_change" : "clarification";
  }

  private computeSignature(productBrainArtifactId: string, payload: LiveDocArtifact) {
    return createHash("sha256")
      .update(JSON.stringify({ productBrainArtifactId, payload }))
      .digest("hex")
      .slice(0, 24) + `:${productBrainArtifactId}`;
  }

  private async compileSections(
    projectId: string,
    productBrain: ReturnType<typeof productBrainSchema.parse>,
    input: Lineage
  ): Promise<LiveDocSectionArtifact[]> {
    const evidenceRefs = productBrain.evidenceRefs ?? [];
    const sourceSectionIds = unique(
      evidenceRefs
        .map((ref) => ref.sectionId)
        .filter((value): value is string => Boolean(value)),
      (value) => value
    );

    const [sourceSections, acceptedChanges, acceptedDecisions] = await Promise.all([
      sourceSectionIds.length
        ? this.prisma.documentSection.findMany({
            where: {
              projectId,
              id: { in: sourceSectionIds }
            },
            include: {
              documentVersion: {
                include: {
                  document: true
                }
              }
            }
          })
        : Promise.resolve([]),
      productBrain.recentAcceptedChanges.length
        ? this.prisma.specChangeProposal.findMany({
            where: {
              projectId,
              id: { in: productBrain.recentAcceptedChanges.map((item) => item.proposalId) }
            },
            include: {
              links: true
            }
          })
        : Promise.resolve([]),
      productBrain.acceptedDecisions.length
        ? this.prisma.decisionRecord.findMany({
            where: {
              projectId,
              id: { in: productBrain.acceptedDecisions.map((item) => item.decisionId) }
            }
          })
        : Promise.resolve([])
    ]);

    const sourceMessages = await this.readableMessages(projectId,
      acceptedChanges.flatMap(proposal => proposalRefs(proposal, "message")));
    // A body changed and then restored between the two seals must not leave
    // the intervening text embedded in the published source label.
    const hashes = new Map(input.refs.filter(pin => pin.kind === "message").map(pin => [pin.id, pin.hash]));
    if (sourceMessages.some(row => hashes.get(row.id) !== row.bodyHash)) throw unavailableEvidence();

    const sourceRefLookup = new Map<string, SourceRef>();
    for (const section of sourceSections) {
      sourceRefLookup.set(section.id, {
        refType: "document_section",
        refId: section.id,
        label: `${section.documentVersion.document.title} / ${section.anchorId}`,
        documentId: section.documentVersion.documentId,
        documentVersionId: section.documentVersionId,
        anchorId: section.anchorId,
        ...(section.pageNumber ? { pageNumber: section.pageNumber } : {})
      });
    }

    for (const proposal of acceptedChanges) {
      sourceRefLookup.set(`change:${proposal.id}`, {
        refType: "change_proposal",
        refId: proposal.id,
        label: proposal.title
      });
      for (const link of proposal.links.filter((link) => link.linkType === "message")) {
        const message = sourceMessages.find((candidate) => candidate.id === link.linkRefId);
        if (!message) continue;
        sourceRefLookup.set(`message:${message.id}`, {
          refType: "message",
          refId: message.id,
          label: `${message.senderLabel}: ${message.bodyText.slice(0, 80)}`
        });
      }
    }

    for (const decision of acceptedDecisions) {
      sourceRefLookup.set(`decision:${decision.id}`, {
        refType: "decision_record",
        refId: decision.id,
        label: decision.title
      });
    }

    const docRefs = unique(
      evidenceRefs
        .map((ref) => (ref.sectionId ? sourceRefLookup.get(ref.sectionId) : null))
        .filter((value): value is SourceRef => Boolean(value)),
      (ref) => `${ref.refType}:${ref.refId}`
    );

    const sections: LiveDocSectionArtifact[] = [
      {
        sectionKey: "overview",
        anchorId: "overview",
        sectionLabel: "Product Overview",
        type: "highlighted",
        content: buildSectionContent("Product Overview", productBrain.whatTheProductIs),
        highlight: "Current accepted product truth",
        sourceRefs: docRefs
      },
      {
        sectionKey: "audience",
        anchorId: "audience",
        sectionLabel: "Who It Is For",
        type: "body",
        content: buildSectionContent("Audience", productBrain.whoItIsFor),
        highlight: null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "main-flows",
        anchorId: "main-flows",
        sectionLabel: "Main Flows",
        type: "body",
        content: buildSectionContent("Main Flows", productBrain.mainFlows),
        highlight: null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "modules",
        anchorId: "modules",
        sectionLabel: "Modules",
        type: "body",
        content: buildSectionContent("Modules", productBrain.modules),
        highlight: null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "constraints",
        anchorId: "constraints",
        sectionLabel: "Constraints",
        type: "body",
        content: buildSectionContent("Constraints", productBrain.constraints),
        highlight: null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "integrations",
        anchorId: "integrations",
        sectionLabel: "Integrations",
        type: "body",
        content: buildSectionContent("Integrations", productBrain.integrations),
        highlight: null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "unresolved",
        anchorId: "unresolved",
        sectionLabel: "Unresolved Areas",
        type: "body",
        content: buildSectionContent("Unresolved Areas", productBrain.unresolvedAreas),
        highlight: productBrain.unresolvedAreas.length > 0 ? "Needs review" : null,
        sourceRefs: docRefs
      },
      {
        sectionKey: "accepted-decisions",
        anchorId: "accepted-decisions",
        sectionLabel: "Accepted Decisions",
        type: "body",
        content: buildSectionContent(
          "Accepted Decisions",
          productBrain.acceptedDecisions.map((decision) => `${decision.title}: ${decision.statement}`)
        ),
        highlight: null,
        sourceRefs: unique(
          productBrain.acceptedDecisions
            .map((decision) => sourceRefLookup.get(`decision:${decision.decisionId}`))
            .filter((value): value is SourceRef => Boolean(value)),
          (ref) => `${ref.refType}:${ref.refId}`
        )
      },
      {
        sectionKey: "recent-changes",
        anchorId: "recent-changes",
        sectionLabel: "Recent Accepted Changes",
        type: "body",
        content: buildSectionContent(
          "Recent Accepted Changes",
          productBrain.recentAcceptedChanges.map((proposal) => `${proposal.title}: ${proposal.summary}`)
        ),
        highlight: null,
        sourceRefs: unique(
          [
            ...productBrain.recentAcceptedChanges
              .map((proposal) => sourceRefLookup.get(`change:${proposal.proposalId}`))
              .filter((value): value is SourceRef => Boolean(value)),
            ...Array.from(sourceRefLookup.values()).filter((ref) => ref.refType === "message")
          ],
          (ref) => `${ref.refType}:${ref.refId}`
        )
      }
    ];

    return sections;
  }

  private async resolveImpact(projectId: string, actorUserId: string, section: LiveDocSectionArtifact, proposedContent: string) {
    // A populated decisions section can consume the entire token window
    // before a single word of the proposed change. Give both texts a bounded
    // independent window so a new source can still trigger review.
    const tokens = Array.from(new Set([...tokenize(proposedContent),
      ...tokenize([section.sectionLabel, section.content].join("\n"))]));
    const directDocumentIds = section.sourceRefs
      .filter((ref) => ref.refType === "document_section")
      .map((ref) => ref.refId);

    const [rawSections, rawNodes] = await Promise.all([
      this.prisma.documentSection.findMany({
        where: {
          projectId,
          OR: [
            ...(directDocumentIds.length ? [{ id: { in: directDocumentIds } }] : []),
            ...(tokens.length ? buildContainsFilters(tokens, "normalizedText") : [])
          ]
        },
        orderBy: { createdAt: "desc" },
        take: 6
      }),
      this.prisma.brainNode.findMany({
        where: {
          projectId,
          artifactVersion: {
            artifactType: "brain_graph",
            status: "accepted"
          },
          ...(tokens.length
            ? {
                OR: [...buildContainsFilters(tokens, "title"), ...buildContainsFilters(tokens, "summary")]
              }
            : {})
        },
        orderBy: { createdAt: "desc" },
        take: 4
      })
    ]);

    const [candidateSections, candidateBrainNodes] = await Promise.all([
      filterLinked(this.prisma, projectId, actorUserId, rawSections, row => [{ kind: "document_section", id: row.id }]),
      filterLinked(this.prisma, projectId, actorUserId, rawNodes, row => [{ kind: "brain_node", id: row.id }])
    ]);
    return {
      affectedDocumentSectionIds: unique(candidateSections, (candidate) => candidate.id).map((candidate) => candidate.id),
      affectedBrainNodeIds: unique(candidateBrainNodes, (candidate) => candidate.id).map((candidate) => candidate.id),
      communicationMessageIds: unique(
        section.sourceRefs.filter((ref) => ref.refType === "message"),
        (ref) => ref.refId
      ).map((ref) => ref.refId)
    };
  }

  private async recordPublishedRefreshRevisions(
    tx: Prisma.TransactionClient,
    projectId: string,
    previousArtifact: LiveDocArtifact | null,
    nextArtifact: LiveDocArtifact,
    artifactVersionId: string,
    actorUserId: string | null,
    lineage: Lineage
  ) {
    const previousBySection = new Map(
      (previousArtifact?.sections ?? []).map((section) => [section.sectionKey, section])
    );

    for (const section of nextArtifact.sections) {
      const previous = previousBySection.get(section.sectionKey);
      if (previous && previous.content === section.content) {
        continue;
      }

      await tx.liveDocSectionRevision.upsert({
        where: {
          eventKey: `live-doc-published:${artifactVersionId}:${section.sectionKey}`
        },
        update: {},
        create: bindRevision({
          projectId,
          sectionKey: section.sectionKey,
          artifactVersionId,
          actorUserId,
          eventType: "published_refresh",
          lineageJson: { __lineage: lineage },
          previousContent: previous?.content ?? null,
          nextContent: section.content,
          changeSummary: `Published current truth for ${section.sectionLabel}`,
          eventKey: `live-doc-published:${artifactVersionId}:${section.sectionKey}`
        })
      });
    }
  }
}

function buildCodingRequirementLiveDocSections(row: {
  id: string;
  projectId: string;
  artifactVersionId: string;
  mermaidDiagramId: string | null;
  createdAt: Date;
  artifactVersion: { payloadJson: unknown };
  mermaidDiagram: {
    id: string;
    title: string;
    description: string | null;
    diagramType: string;
    mermaidSource: string;
    source: string;
    status: string;
  } | null;
}) {
  const payload = codingRequirementsPayloadSchema.parse(withoutLineage(row.artifactVersion.payloadJson));
  const activeDiagram =
    row.mermaidDiagram?.status === "active" && row.mermaidDiagram.diagramType === "coding_flow"
      ? row.mermaidDiagram
      : null;
  const base = {
    sourceIds: [row.artifactVersionId],
    openTargets: [
      {
        targetType: "coding_requirements",
        targetRef: { projectId: row.projectId, codingRequirementsId: row.id, artifactVersionId: row.artifactVersionId }
      }
    ],
    hasPendingDraft: false,
    acceptedChangeSummaries: [],
    overlayMarkers: [],
    lastEditedAt: row.createdAt,
    lastEditedBy: null,
    hasHistory: false
  };
  return [
    {
      id: "coding_requirements",
      anchorId: "coding_requirements",
      sectionLabel: "Coding Requirements",
      type: "body",
      content: payload.summary,
      highlight: null,
      diagrams: [],
      ...base
    },
    {
      id: "main_coding_flowchart",
      anchorId: "main_coding_flowchart",
      sectionLabel: "Main Coding Flowchart",
      type: "body",
      content: "Derived main coding flowchart for frontend Mermaid rendering.",
      highlight: null,
      diagrams: activeDiagram
        ? [
            {
              id: activeDiagram.id,
              title: activeDiagram.title,
              description: activeDiagram.description,
              diagramType: activeDiagram.diagramType,
              mermaidSource: activeDiagram.mermaidSource,
              source: activeDiagram.source,
              embeddedAt: row.createdAt.toISOString(),
              sortOrder: 0
            }
          ]
        : [],
      ...base
    },
    {
      id: "module_breakdown",
      anchorId: "module_breakdown",
      sectionLabel: "Module Breakdown",
      type: "body",
      content: payload.modules.map((module) => `${module.name}: ${module.purpose}`).join("\n"),
      highlight: null,
      diagrams: [],
      ...base
    },
    {
      id: "implementation_unknowns",
      anchorId: "implementation_unknowns",
      sectionLabel: "Implementation Unknowns",
      type: "body",
      content: payload.unknowns.length ? payload.unknowns.join("\n") : "No global implementation unknowns were generated.",
      highlight: null,
      diagrams: [],
      ...base
    }
  ];
}
