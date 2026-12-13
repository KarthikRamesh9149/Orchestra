import { proposalEvidenceText } from "../changes/approval-wording.js";
import { draftRefs } from "../live-doc/access.js";
import { readDashboardEvidence } from "../../lib/retrieval/dashboard-evidence.js";
import { agentSourceRef, coversAgentSources, omittedCitation, omittedOpenTarget, safePackDiagnostics } from "../../lib/retrieval/agent-lineage.js";
import { authorizeLineage, authorizePackHistory, readLineage, sealLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import { observeAgentRead, publicAgentMetadata } from "./replay.js";
import { packReviewBinding } from "./run-approval.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lockInternalProjectActor } from "../changes/decision-authority.js";
import { assertTeamAccess } from "../projects/membership-authority.js";
import { authorizeDocumentEvidence, hasRecordedApproval, canReadCommunicationMessage, readableCommunicationSelect, readableCommunicationWhere } from "../../lib/retrieval/source-access.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";
import { safeAgentProjection, validateAgentContextCitation, validateAgentContextOpenTarget } from "./citations.js";
import { composeAgentContextPackSections, renderAgentContextBodyMarkdown } from "./composer.js";
import { AGENT_CONTEXT_EXPORT_FORMATS, renderAgentContextExport } from "./export-templates.js";
import { buildAgentContextLimitations } from "./limitations.js";
import type { AgentContextExportRequestInput, CreateAgentContextPackInput, ListAgentContextPacksQuery } from "./schemas.js";
import { agentMessageProviders, filterAgentContextEvidenceForMvp, isCurrentTruthEvidence, matchesSeed, rankAgentContextSources } from "./source-selection.js";
import { estimateAgentContextTokens } from "./token-estimator.js";
import type {
  AgentContextBuildInput,
  AgentContextEvidenceCandidate,
  AgentContextSeedReference,
  AgentContextVersionMetadata
} from "./types.js";

type Viewer = Awaited<ReturnType<ProjectService["ensureProjectAccess"]>>;
type PackWithSources = Prisma.AgentContextPackGetPayload<{ include: { sources: { orderBy: { sortOrder: "asc" } } } }>;

const unsupportedStoredOnlyStatuses = new Set(["pending", "processing", "failed"]);

export class AgentContextPackService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: AppEnv,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService
  ) {}

  async createPack(projectId: string, actorUserId: string, input: CreateAgentContextPackInput) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const project = await this.loadProject(projectId);
    const normalized = this.normalizeInput(input);
    await this.validateSeedReference(projectId, normalized);
    // Build from one consistent source snapshot, then recheck those exact
    // inputs in a fresh write transaction after every possible wait.
    const built = await this.prisma.$transaction(tx => this.buildPack(projectId, normalized, actorUserId, tx),
      { isolationLevel: "RepeatableRead" });
    return this.prisma.$transaction(async tx => {
      const now = new Date();
      const pack = await tx.agentContextPack.create({
        data: {
          orgId: project.orgId,
          projectId,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
          title: normalized.title ?? deriveTitle(normalized.taskPrompt),
          taskPrompt: normalized.taskPrompt,
          taskType: normalized.taskType,
          targetAgentJson: normalized.targetAgent ? (normalized.targetAgent as Prisma.InputJsonValue) : undefined,
          sourceMode: normalized.sourceMode,
          seedRefJson: normalized.seedReference ? (normalized.seedReference as Prisma.InputJsonValue) : undefined,
          visibility: normalized.visibility,
          budgetPreset: normalized.budgetPreset,
          maxTokenBudget: normalized.maxTokenBudget,
          tokenEstimate: built.tokenEstimate,
          tokenEstimateMethod: built.tokenEstimateMethod,
          sourceCount: built.sources.length,
          evidenceCount: built.sources.filter((source) => source.evidenceStatus !== "limitation").length,
          citationCount: built.citationCount,
          openTargetCount: built.openTargetCount,
          productBrainVersionId: built.versions.productBrainVersionId,
          liveDocVersionId: built.versions.liveDocVersionId,
          documentVersionId: built.versions.documentVersionId,
          artifactVersionId: built.versions.artifactVersionId,
          sectionsJson: built.sections as Prisma.InputJsonValue,
          bodyMarkdown: built.bodyMarkdown,
          limitationsJson: built.limitations as Prisma.InputJsonValue,
          warningsJson: built.warnings as Prisma.InputJsonValue,
          errorsJson: built.errors.length ? (built.errors as Prisma.InputJsonValue) : undefined,
          generatedAt: now,
          sources: { createMany: { data: built.sources.map((source) => toCreateMany(project.orgId, projectId, source)) } }
        },
        include: { sources: { orderBy: { sortOrder: "asc" } } }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId, projectId, actorUserId, eventType: "agent_context_pack_created",
        entityType: "agent_context_pack", entityId: pack.id,
        payload: { packId: pack.id, taskType: pack.taskType, sourceMode: pack.sourceMode, sourceCount: pack.sourceCount }
      });
      await this.pinViewer(tx, member, pack, actorUserId);
      await this.assertRecordedTruth(pack, actorUserId, false, tx);
      return this.toDto(pack);
    }, { isolationLevel: "ReadCommitted" });
  }

  async listPacks(projectId: string, actorUserId: string, query: ListAgentContextPacksQuery, mode: "inspect" | "current" = "inspect") {
    const member = await this.ensureAccess(projectId, actorUserId);
    const { page, pageSize } = query;
    const where: Prisma.AgentContextPackWhereInput = {
      projectId, orgId: member.project.orgId, deletedAt: null, NOT: { status: "deleted" },
      ...(query.status ? { status: query.status } : {}),
      ...(mode === "current" ? { status: "active", archivedAt: null, visibility: "internal" } : {}),
      ...(query.taskType ? { taskType: query.taskType } : {}),
      ...(query.sourceMode ? { sourceMode: query.sourceMode } : {})
    };
    const orderBy = [{ updatedAt: "desc" }, { id: "asc" }] satisfies Prisma.AgentContextPackOrderByWithRelationInput[];
    const project = async () => {
      const rows = await this.prisma.agentContextPack.findMany({
        where, orderBy, select: { id: true, orgId: true, sourceCount: true, sectionsJson: true,
          bodyMarkdown: true, warningsJson: true, limitationsJson: true, updatedAt: true, generatedAt: true,
          sources: { orderBy: { sortOrder: "asc" }, select: { id: true, sourceRefId: true, sourceRefType: true,
            projectId: true, orgId: true, provider: true } } }
      });
      const enabled = agentMessageProviders(this.env.MVP_ENABLED_COMMUNICATION_PROVIDERS);
      const groups = rows.map(row => {
        const refs = readLineage(row.sectionsJson);
        return safePackDiagnostics(row) && row.sources.length === row.sourceCount &&
          row.sources.every(s => s.projectId === projectId && s.orgId === row.orgId && (!s.provider || enabled.has(s.provider))) &&
          coversAgentSources(refs, row.sources) ? refs : null;
      });
      const current = await authorizeLineage(this.prisma, projectId, actorUserId, groups, enabled);
      // Historical visibility is evaluated last. A failed current check is
      // never, by itself, permission to display an older snapshot.
      const access = mode === "current" ? current : await authorizePackHistory(this.prisma, projectId, actorUserId, groups, enabled);
      return rows.flatMap((row, index) => access[index] ? [{ id: row.id, generatedAt: row.generatedAt, updatedAt: row.updatedAt,
        sourceIds: row.sources.map(source => source.id), requiresRefresh: !current[index] }] : []);
    };
    const prior = await project();
    const start = (page - 1) * pageSize;
    const ids = prior.slice(start, start + pageSize).map(row => row.id);
    const rows = ids.length ? await this.prisma.agentContextPack.findMany({
      where: { ...where, id: { in: ids } }, orderBy, take: pageSize,
      include: { sources: { orderBy: { sortOrder: "asc" } } }
    }) : [];
    const visible = await project();
    if (!isDeepStrictEqual(prior, visible) || rows.length !== ids.length || rows.some((row, index) => {
      const active = visible[start + index];
      return row.id !== active.id || !safePackDiagnostics(row) || !isDeepStrictEqual(row.generatedAt, active.generatedAt) ||
        !isDeepStrictEqual(row.updatedAt, active.updatedAt) || !isDeepStrictEqual(row.sources.map(source => source.id), active.sourceIds);
    })) throw unavailableEvidence();
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    const totalCount = visible.length;
    return observeAgentRead({
      items: rows.map((row, i) => ({ ...this.toListDto(row), ...(visible[start + i].requiresRefresh ? { requiresRefresh: true } : {}) })),
      meta: { page, pageSize, totalCount, totalPages: Math.max(1, Math.ceil(totalCount / pageSize)) }
    }, "agent_pack", rows, visible);
  }

  async getPack(projectId: string, packId: string, actorUserId: string, mode: "inspect" | "current" = "inspect") {
    const member = await this.ensureAccess(projectId, actorUserId);
    const pack = await this.loadPack(projectId, packId);
    if (mode === "current") this.requireCurrent(pack);
    const historical = await this.checkDelivery(pack, actorUserId, member, mode === "inspect");
    const view = this.toDto(pack);
    if (!historical) return observeAgentRead(view, "agent_pack", [pack]);
    const notice = "Historical snapshot. Project context has changed. Refresh this pack before reuse or export.";
    return { ...view, requiresRefresh: true, bodyMarkdown: notice + "\n\n" + view.bodyMarkdown,
      limitations: [notice, ...(Array.isArray(view.limitations) ? view.limitations : [])] };
  }

  // Native Preflight saves require the exact current internal pack. Inspection
  // can include a historical snapshot, so it cannot authorize a file handoff.
  async getPreflightExport(projectId: string, packId: string, actorUserId: string) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const pack = await this.loadPack(projectId, packId);
    const unavailable = () => new AppError(409, "Rebuild Preflight before saving this pack.", "preflight_export_unavailable");
    if (pack.status !== "active" || pack.archivedAt || pack.deletedAt || pack.visibility !== "internal" || !pack.bodyMarkdown.trim()) throw unavailable();
    await this.checkDelivery(pack, actorUserId, member);
    const exportBinding = createHash("sha256").update(JSON.stringify([
      actorUserId, member.id, member.projectRole, member.updatedAt, projectId, pack.id, pack.generatedAt, pack.refreshedAt,
      pack.updatedAt, pack.bodyMarkdown, pack.sectionsJson, pack.sources
    ])).digest("hex");
    return { id: pack.id, projectId, status: pack.status, requiresRefresh: false, exportBinding,
      bodyMarkdown: safeAgentProjection(pack.bodyMarkdown) };
  }

  // Reviews can retain source excerpts. Re-check the original authority on
  // reads as well as creation, and never relax a redacted pack for a report.
  async getReviewablePack(projectId: string, packId: string, actorUserId: string, reviewCreatedAt?: Date, expectedBinding?: unknown) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const pack = await this.loadPack(projectId, packId);
    // Refresh replaces source rows. Bind the exact generation even when two
    // writes share a millisecond or a refresh commits before the review insert.
    const reviewBinding = packReviewBinding(projectId, pack);
    const changed = expectedBinding != null ? expectedBinding !== reviewBinding :
      Boolean(reviewCreatedAt && (pack.refreshedAt || pack.generatedAt > reviewCreatedAt));
    if (pack.status !== "active" || pack.visibility !== "internal" || pack.archivedAt || pack.deletedAt || changed) {
      throw new AppError(409, "A current internal pack is required for this review.", "agent_context_review_unavailable");
    }
    await this.checkDelivery(pack, actorUserId, member);
    return { ...safeAgentProjection(pack), reviewBinding };
  }

  async refreshPack(projectId: string, packId: string, actorUserId: string) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const project = await this.loadProject(projectId);
    const existing = await this.loadPack(projectId, packId);
    if (existing.status !== "active" || existing.archivedAt) throw unavailableEvidence();
    const input: AgentContextBuildInput = {
      title: existing.title,
      taskPrompt: existing.taskPrompt,
      taskType: existing.taskType,
      sourceMode: existing.sourceMode,
      seedReference: parseSeedReference(existing.seedRefJson),
      targetAgent: parseRecord(existing.targetAgentJson),
      budgetPreset: existing.budgetPreset,
      maxTokenBudget: existing.maxTokenBudget ?? undefined,
      ...refreshScope(existing),
      visibility: existing.visibility
    };
    await this.validateSeedReference(projectId, input);
    const built = await this.prisma.$transaction(tx => this.buildPack(projectId, input, actorUserId, tx),
      { isolationLevel: "RepeatableRead" });
    return this.prisma.$transaction(async tx => {
      await this.lockGeneration(tx, existing);
      const now = new Date();
      await tx.agentContextPackSource.deleteMany({ where: { packId, projectId, orgId: project.orgId } });
      const pack = await tx.agentContextPack.update({
        where: { id: packId },
        data: {
          updatedByUserId: actorUserId,
          refreshedByUserId: actorUserId,
          tokenEstimate: built.tokenEstimate,
          tokenEstimateMethod: built.tokenEstimateMethod,
          sourceCount: built.sources.length,
          evidenceCount: built.sources.filter((source) => source.evidenceStatus !== "limitation").length,
          citationCount: built.citationCount,
          openTargetCount: built.openTargetCount,
          productBrainVersionId: built.versions.productBrainVersionId,
          liveDocVersionId: built.versions.liveDocVersionId,
          documentVersionId: built.versions.documentVersionId,
          artifactVersionId: built.versions.artifactVersionId,
          sectionsJson: built.sections as Prisma.InputJsonValue,
          bodyMarkdown: built.bodyMarkdown,
          limitationsJson: built.limitations as Prisma.InputJsonValue,
          warningsJson: built.warnings as Prisma.InputJsonValue,
          errorsJson: built.errors.length ? (built.errors as Prisma.InputJsonValue) : undefined,
          refreshedAt: now,
          generatedAt: now,
          sources: { createMany: { data: built.sources.map((source) => toCreateMany(project.orgId, projectId, source)) } }
        },
        include: { sources: { orderBy: { sortOrder: "asc" } } }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId, projectId, actorUserId, eventType: "agent_context_pack_refreshed",
        entityType: "agent_context_pack", entityId: pack.id, payload: { packId: pack.id, sourceCount: pack.sourceCount }
      });
      await this.pinViewer(tx, member, pack, actorUserId);
      await this.assertRecordedTruth(pack, actorUserId, false, tx);
      return this.toDto(pack);
    }, { isolationLevel: "ReadCommitted" });
  }

  async archivePack(projectId: string, packId: string, actorUserId: string) {
    const pack = await this.retirePack(projectId, packId, actorUserId, "archived");
    return { id: pack.id, status: pack.status, archivedAt: pack.archivedAt?.toISOString() ?? null };
  }

  async deletePack(projectId: string, packId: string, actorUserId: string) {
    const pack = await this.retirePack(projectId, packId, actorUserId, "deleted");
    return { ok: true, deletedId: pack.id, status: pack.status, deletedAt: pack.deletedAt };
  }

  private async retirePack(projectId: string, packId: string, actorUserId: string, status: "archived" | "deleted") {
    const member = await this.ensureAccess(projectId, actorUserId);
    const before = await this.loadPack(projectId, packId);
    if (status === "archived" && (before.archivedAt || before.status === "archived")) throw unavailableEvidence();
    return this.prisma.$transaction(async tx => {
      await this.lockGeneration(tx, before);
      const pack = await tx.agentContextPack.update({
        where: { id: packId },
        data: { status, ...(status === "deleted" ? { deletedAt: new Date() } : { archivedAt: new Date() }), updatedByUserId: actorUserId },
        select: { id: true, status: true, archivedAt: true, deletedAt: true }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: before.orgId, projectId, actorUserId, eventType: "agent_context_pack_" + status,
        entityType: "agent_context_pack", entityId: packId, payload: { packId, ...(status === "deleted" ? { softDeleted: true } : {}) }
      });
      await this.pinViewer(tx, member, before, actorUserId);
      return pack;
    }, { isolationLevel: "ReadCommitted" });
  }

  async listExportFormats(projectId: string, packId: string, actorUserId: string) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const pack = await this.loadPack(projectId, packId);
    if (pack.status !== "active" || pack.archivedAt) throw unavailableEvidence();
    await this.checkDelivery(pack, actorUserId, member);
    return AGENT_CONTEXT_EXPORT_FORMATS.map(format => ({ ...format, supportsPreview: true, supportsHistory: false }));
  }

  async previewExport(projectId: string, packId: string, actorUserId: string, input: AgentContextExportRequestInput) {
    return this.renderExport(projectId, packId, actorUserId, input, true);
  }

  async generateExport(projectId: string, packId: string, actorUserId: string, input: AgentContextExportRequestInput) {
    return this.renderExport(projectId, packId, actorUserId, input, false);
  }

  private async ensureAccess(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    if (member.projectRole === "client") {
      throw new AppError(403, "Client users cannot access internal Agent Context packs", "client_agent_context_access_forbidden");
    }
    return member;
  }

  private async renderExport(
    projectId: string,
    packId: string,
    actorUserId: string,
    input: AgentContextExportRequestInput,
    preview: boolean
  ) {
    const member = await this.ensureAccess(projectId, actorUserId);
    const project = await this.loadProject(projectId);
    const pack = await this.loadPack(projectId, packId);
    if (pack.status !== "active" || pack.archivedAt) throw unavailableEvidence();
    await this.assertRecordedTruth(pack, actorUserId);
    if (input.redactionMode === "client_safe") {
      await this.auditService.record({
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "agent_context_pack_export_denied",
        entityType: "agent_context_pack",
        entityId: packId,
        payload: { packId, format: input.format, redactionMode: input.redactionMode, reason: "client_safe_not_proven" }
      });
      throw new AppError(
        409,
        "Client-safe Agent Context exports are readiness-gated until a server-side projection is proven for this pack.",
        "agent_context_client_safe_export_unavailable"
      );
    }
    const result = renderAgentContextExport(safeAgentProjection(pack), input, {
      mvpMode: this.isMvpProviderGateEnabled(),
      enabledProviders: [...agentMessageProviders(this.env.MVP_ENABLED_COMMUNICATION_PROVIDERS)],
      preview
    });
    return this.prisma.$transaction(async tx => {
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: preview ? "agent_context_pack_export_previewed" : "agent_context_pack_export_generated",
        entityType: "agent_context_pack",
        entityId: packId,
        payload: {
          packId,
          format: input.format,
          redactionMode: input.redactionMode,
          budgetPreset: input.budgetPreset,
          sourceCount: result.sourceCount,
          warningCount: result.warnings.length,
          preview
        }
      });
      await this.lockGeneration(tx, pack);
      await this.pinViewer(tx, member, pack, actorUserId);
      await this.assertRecordedTruth(pack, actorUserId, false, tx);
      return result;
    }, { isolationLevel: "ReadCommitted" });
  }

  private async pinViewer(tx: Prisma.TransactionClient, member: Viewer, pack: PackWithSources, actor: string) {
    const grant = await lockInternalProjectActor(tx, pack.projectId, pack.orgId, actor);
    if (member.id !== grant.id || member.projectRole !== grant.projectRole || member.project.orgId !== pack.orgId) throw unavailableEvidence();
  }

  private requireCurrent(pack: PackWithSources) {
    if (pack.status !== "active" || pack.archivedAt || pack.deletedAt || pack.visibility !== "internal") throw unavailableEvidence();
  }

  private async checkDelivery(pack: PackWithSources, actor: string, member: Viewer, inspectHistory = false) {
    await this.assertRecordedTruth(pack, actor, inspectHistory);
    if (member.project.orgId !== pack.orgId ||
        !isDeepStrictEqual(pack, await this.loadPack(pack.projectId, pack.id))) throw unavailableEvidence();
    await assertTeamAccess(this.prisma, pack.projectId, actor, "internal");
    return this.assertRecordedTruth(pack, actor, inspectHistory);
  }

  private async lockGeneration(tx: Prisma.TransactionClient, before: PackWithSources) {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM agent_context_packs WHERE id = ${before.id}::uuid AND project_id = ${before.projectId}::uuid
        AND org_id = ${before.orgId}::uuid AND deleted_at IS NULL AND status <> 'deleted' FOR UPDATE`;
    if (!locked) throw unavailableEvidence();
    await tx.$queryRaw`SELECT id FROM agent_context_pack_sources WHERE pack_id = ${before.id}::uuid ORDER BY id FOR UPDATE`;
    if (!isDeepStrictEqual(before, await this.loadPack(before.projectId, before.id, tx))) throw unavailableEvidence();
  }

  private async loadProject(projectId: string) {
    const project = await this.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, orgId: true, name: true } });
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    return project;
  }

  private async loadPack(projectId: string, packId: string, db: Prisma.TransactionClient = this.prisma) {
    const pack = await db.agentContextPack.findFirst({
      where: { id: packId, projectId, deletedAt: null, status: { not: "deleted" } },
      include: { sources: { orderBy: { sortOrder: "asc" } } }
    });
    if (!pack || pack.deletedAt || pack.status === "deleted") throw new AppError(404, "Agent context pack not found", "agent_context_pack_not_found");
    return pack;
  }

  private async assertRecordedTruth(pack: PackWithSources, actorUserId: string, inspectHistory = false,
    db: Prisma.TransactionClient = this.prisma) {
    if (pack.sources.some((source) =>
      ["current_accepted_truth", "coding_requirement", "accepted_change", "accepted_decision"].includes(source.evidenceStatus)
      && !isCurrentTruthEvidence(source)
    )) {
      throw new AppError(409,
        "This context pack treated generated source context as accepted truth. Refresh the pack before retrieving or exporting it.",
        "agent_context_truth_refresh_required");
    }

    // Stored markdown and JSON are snapshots. Never return either one if a
    // referenced source has been withdrawn or changed since generation.
    const { projectId, generatedAt } = pack;
    const refs = (type: string) => pack.sources.filter(s => s.sourceRefType === type);
    const changed = () => {
      throw new AppError(409, "Source access or content changed. Refresh this pack before using it.",
        "agent_context_source_refresh_required");
    };
    const enabled = agentMessageProviders(this.env.MVP_ENABLED_COMMUNICATION_PROVIDERS);
    if (!safePackDiagnostics(pack) || pack.deletedAt || pack.status === "deleted" || pack.sources.length !== pack.sourceCount ||
        pack.sources.some(s => s.provider && !enabled.has(s.provider))) changed();
    const lineage = readLineage(pack.sectionsJson);
    if (!coversAgentSources(lineage, pack.sources) || pack.sources.some(row =>
      row.projectId !== projectId || row.orgId !== pack.orgId)) changed();
    const scope = (type: string) => ({ projectId, id: { in: refs(type).map(s => s.sourceRefId) } });
    const unchanged = { updatedAt: { lte: generatedAt } };
    const [decisions, proposals, messages, sections, contexts] = await Promise.all([
      refs("decision_record").length ? db.decisionRecord.findMany({
        where: { ...scope("decision_record"), ...unchanged, status: "accepted" }
      }) : [],
      refs("change_proposal").length ? db.specChangeProposal.findMany({
        where: { ...scope("change_proposal"), ...unchanged }
      }) : [],
      refs("communication_message").length ? db.communicationMessage.findMany({
        where: { ...scope("communication_message"), ...readableCommunicationWhere(projectId),
          revisions: { none: { createdAt: { gt: generatedAt } } } }, include: { thread: true, connector: readableCommunicationSelect.connector }
      }) : [],
      refs("document_section").length ? this.currentSections(projectId, scope("document_section").id.in, db) : [],
      refs("project_context").length ? db.projectContextEntry.findMany({
        where: { ...scope("project_context"), ...unchanged, status: "active" }
      }) : []
    ]);
    for (const source of pack.sources) {
      const id = source.sourceRefId;
      const matches = (title: string, text: string) => source.title === title && source.excerpt === text.slice(0, 2000);
      switch (source.sourceRefType) {
        case "decision_record":
          if (!decisions.some(d => d.id === id && hasRecordedApproval(d) && matches(d.title, d.statement))) changed();
          break;
        case "change_proposal":
          if (!proposals.some(p => {
            if (p.id !== id) return false;
            const body = proposalEvidenceText(p);
            return body !== null && matches(p.title, body) &&
              (hasRecordedApproval(p) ? source.evidenceStatus === "accepted_change" :
                ["needs_review", "detected"].includes(p.status) && source.evidenceStatus === "pending_suggestion");
          })) changed();
          break;
        case "communication_message":
          if (!messages.some(m => canReadCommunicationMessage(m) && m.id === id && m.provider === source.provider &&
            matches(m.thread.subject ?? `${m.provider} message`, m.bodyText))) changed();
          break;
        case "document_section":
          if (!sections.some(s => s.id === id && matches(sectionTitle(s), s.normalizedText))) changed();
          break;
        case "project_context":
          if (!contexts.some(c => c.id === id && matches(c.title, c.body))) changed();
          break;
      }
    }
    if ((await authorizeLineage(db, projectId, actorUserId, [lineage], enabled))[0]) return false;
    if (inspectHistory && (await authorizePackHistory(db, projectId, actorUserId, [lineage], enabled))[0]) return true;
    return changed();
  }

  private async currentSections(projectId: string, ids?: string[], db: Prisma.TransactionClient = this.prisma) {
    const sections = await db.documentSection.findMany({
      where: { projectId, ...(ids ? { id: { in: ids } } : {}),
        documentVersion: { projectId, status: { in: ["ready", "partial"] }, document: { projectId, archivedAt: null } } },
      include: { documentVersion: { include: { document: true } } },
      orderBy: [{ documentVersion: { createdAt: "desc" } }, { orderIndex: "asc" }],
      ...(ids ? {} : { take: 30 })
    });
    return authorizeDocumentEvidence(db, projectId, sections.filter(section =>
      section.documentVersion.document.currentVersionId === section.documentVersionId &&
      section.documentVersion.parseRevision === section.parseRevision), this.env.GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS);
  }

  private normalizeInput(input: CreateAgentContextPackInput): AgentContextBuildInput {
    return {
      ...input,
      budgetPreset: input.budgetPreset ?? "normal",
      visibility: input.visibility ?? "internal",
      seedReference: input.seedReference,
      targetAgent: input.targetAgent
    };
  }

  private async resolvePackSeed(db: Prisma.TransactionClient, projectId: string, actorUserId: string,
    seed: AgentContextBuildInput["seedReference"]): Promise<{seed: AgentContextBuildInput["seedReference"]; refs: LineageRef[]}> {
    if (seed?.type !== "live_doc_section") return { seed, refs: [] };
    const isId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(seed.id);
    const draft = await db.liveDocSectionDraft.findFirst({
      where: { projectId, status: "accepted", ...(isId ? { id: seed.id } : { sectionKey: seed.id }) },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: { sectionKey: true, artifactVersionId: true, documentSectionId: true,
        sourceDocumentVersionId: true, linkedProposalId: true, lineageJson: true }
    });
    // A direct artifact seed still has to match a current, authorized Live Doc below.
    if (!draft) return { seed, refs: [] };
    const refs = draftRefs(draft);
    const id = draft.documentSectionId ?? draft.artifactVersionId;
    if (!id || !refs || !(await authorizeLineage(db, projectId, actorUserId, [refs],
      agentMessageProviders(this.env.MVP_ENABLED_COMMUNICATION_PROVIDERS)))[0]) {
      throw new AppError(404, "The selected source is unavailable in this pack.", "agent_context_seed_not_found");
    }
    // The draft identifies the approved source. Its proposed text is never an approved excerpt.
    return { seed: { ...seed, type: draft.documentSectionId ? "document_section" : "live_doc_section", id }, refs };
  }

  private async buildPack(projectId: string, input: AgentContextBuildInput, actorUserId: string, db: Prisma.TransactionClient = this.prisma) {
    const resolved = await this.resolvePackSeed(db, projectId, actorUserId, input.seedReference);
    const collected = await this.collectCandidates(projectId, { ...input, seedReference: resolved.seed }, db);
    const enabled = agentMessageProviders(this.env.MVP_ENABLED_COMMUNICATION_PROVIDERS);
    const mvpFilter = filterAgentContextEvidenceForMvp(collected.candidates, {
      mvpMode: this.isMvpProviderGateEnabled(),
      enabledProviders: enabled
    });
    const access = await authorizeLineage(db, projectId, actorUserId, mvpFilter.allowed.map(source => [agentSourceRef(source)]), enabled);
    const eligible = mvpFilter.allowed.filter((_, index) => access[index]);
    const withValidatedRefs = eligible.map((candidate) => {
      const citationResult = validateAgentContextCitation(candidate.citation);
      const openTargetResult = validateAgentContextOpenTarget(candidate.openTarget);
      return {
        ...candidate,
        citation: citationResult.valid ? candidate.citation : null,
        openTarget: openTargetResult.valid ? candidate.openTarget : null
      };
    });
    const ranked = rankAgentContextSources(withValidatedRefs, {
      budgetPreset: input.budgetPreset,
      taskPrompt: input.taskPrompt,
      seedReference: resolved.seed
    });
    const requested = resolved.seed;
    if (requested && requested.type !== "other" && !ranked.some(candidate => matchesSeed(candidate, requested))) {
      throw new AppError(404, "The selected source is unavailable in this pack.", "agent_context_seed_not_found");
    }
    const has = (type: string) => ranked.some(row => row.sourceRefType === type);
    // Diagnostics are part of the exported content. They must be a function
    // only of rows actually selected and sealed, never of dropped candidates.
    const invalidReferenceWarnings = [
      ...(ranked.some(row => !row.citation) ? [omittedCitation] : []),
      ...(ranked.some(row => !row.openTarget) ? [omittedOpenTarget] : [])
    ];
    const limitations = buildAgentContextLimitations({
      hasProductBrain: has("product_brain"), hasLiveDoc: has("live_doc"),
      hasDocuments: has("document_section"), hasCodingRequirements: has("coding_requirements"),
      hasDiagrams: has("project_diagram"), hasResponsibilities: has("project_responsibility"),
      hasManualContext: has("project_context"), hasCommunicationEvidence: has("communication_message"),
      excludedProviders: [],
      invalidReferenceWarnings,
      candidates: ranked
    });
    const warnings = invalidReferenceWarnings;
    const sections = composeAgentContextPackSections({
      title: input.title,
      taskPrompt: input.taskPrompt,
      taskType: input.taskType,
      candidates: ranked,
      limitations,
      warnings,
      budgetPreset: input.budgetPreset
    });
    const bodyMarkdown = renderAgentContextBodyMarkdown(sections);
    const tokenEstimate = estimateAgentContextTokens(bodyMarkdown);
    const versions: AgentContextVersionMetadata = {
      productBrainVersionId: ranked.find(s => s.sourceRefType === "product_brain")?.sourceRefId ?? null,
      liveDocVersionId: ranked.find(s => s.sourceRefType === "live_doc")?.sourceRefId ?? null,
      documentVersionId: ranked.find(s => s.documentVersionId)?.documentVersionId ?? null,
      artifactVersionId: ranked.find(s => s.artifactVersionId)?.artifactVersionId ?? null
    };
    const lineage = await sealLineage(db, projectId, actorUserId, [...ranked.map(agentSourceRef), ...resolved.refs], enabled);
    return {
      sections: { ...sections, __lineage: lineage, sourceSelection: {
        include: input.includeEvidenceDomains ?? [], exclude: input.excludeEvidenceDomains ?? []
      } },
      bodyMarkdown,
      limitations,
      warnings,
      errors: [] as string[],
      sources: ranked,
      tokenEstimate: tokenEstimate.estimate,
      tokenEstimateMethod: tokenEstimate.method,
      citationCount: ranked.filter((candidate) => candidate.citation).length,
      openTargetCount: ranked.filter((candidate) => candidate.openTarget).length,
      versions
    };
  }

  private isMvpProviderGateEnabled() {
    return true;
  }

  private async validateSeedReference(projectId: string, input: AgentContextBuildInput) {
    const requiresSeed = !["task_prompt", "product_brain_area", "other"].includes(input.sourceMode);
    if (requiresSeed && !input.seedReference) {
      throw new AppError(400, "This Agent Context source mode requires a project-scoped seed reference", "agent_context_seed_required");
    }
    if (!input.seedReference) return;
    if (!seedTypeMatchesSourceMode(input.sourceMode, input.seedReference.type)) {
      throw new AppError(400, "Seed reference type does not match the requested Agent Context source mode", "agent_context_seed_type_mismatch");
    }
    const optionalPrisma = this.prisma as any;
    const seed = input.seedReference;
    let found: unknown = null;
    switch (seed.type) {
      case "product_brain":
      case "product_brain_area":
        found = await this.prisma.artifactVersion.findFirst({ where: { projectId, artifactType: "product_brain", status: "accepted", id: seed.id } });
        break;
      case "brain_node":
        found = await this.prisma.brainNode.findFirst({
          where: {
            projectId,
            id: seed.id,
            artifactVersion: { status: "accepted", artifactType: { in: ["brain_graph", "product_brain"] } }
          }
        });
        break;
      case "live_doc_section":
        // Resolve a draft and validate its complete source snapshot in buildPack.
        return;
      case "coding_requirement":
        if (!optionalPrisma.projectCodingRequirements) throw new AppError(400, "Coding requirement seeds are not supported in this branch", "agent_context_seed_type_unsupported");
        found = await optionalPrisma.projectCodingRequirements.findFirst({
          where: { projectId, id: seed.id, artifactVersion: { status: "accepted", artifactType: "engineering_requirements" } }
        });
        break;
      case "diagram":
        if (!optionalPrisma.projectDiagram) throw new AppError(400, "Diagram seeds are not supported in this branch", "agent_context_seed_type_unsupported");
        found = await optionalPrisma.projectDiagram.findFirst({ where: { projectId, id: seed.id, status: "active" } });
        break;
      case "document_section":
        const section = await this.prisma.documentSection.findFirst({ where: { projectId,
          ...(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(seed.id) ? { id: seed.id } : { sectionKey: seed.id }) } });
        found = section && (await this.currentSections(projectId, [section.id]))[0];
        if (found && section) input.seedReference = { ...seed, id: section.id };
        break;
      case "manual_context":
        if (!optionalPrisma.projectContextEntry) throw new AppError(400, "Manual context seeds are not supported in this branch", "agent_context_seed_type_unsupported");
        found = await optionalPrisma.projectContextEntry.findFirst({ where: { projectId, id: seed.id, status: "active" } });
        break;
      case "responsibility":
        if (!optionalPrisma.projectResponsibility) throw new AppError(400, "Responsibility seeds are not supported in this branch", "agent_context_seed_type_unsupported");
        found = await optionalPrisma.projectResponsibility.findFirst({ where: { projectId, id: seed.id } });
        break;
      case "change_proposal":
        found = await this.prisma.specChangeProposal.findFirst({ where: { projectId, id: seed.id } });
        break;
      case "decision_record":
        found = await this.prisma.decisionRecord.findFirst({ where: { projectId, id: seed.id } });
        break;
      case "dashboard": {
        const snapshot = await this.prisma.dashboardSnapshot.findFirst({ where: { projectId, scope: "project", id: seed.id } });
        found = snapshot && readDashboardEvidence(projectId, snapshot);
        break;
      }
      case "other":
        return;
      default:
        throw new AppError(400, "Unsupported Agent Context seed reference type", "agent_context_seed_type_unsupported");
    }
    if (!found) {
      throw new AppError(404, "Agent Context seed reference was not found in this project", "agent_context_seed_not_found");
    }
  }

  private async collectCandidates(projectId: string, input: AgentContextBuildInput, db: Prisma.TransactionClient) {
    const optionalPrisma = db as any;
    const [brain, nodes, liveDoc, documentSections, changes, decisions, contexts, messages, diagrams, coding, responsibilities, dashboard] =
      await Promise.all([
        db.artifactVersion.findFirst({ where: { projectId, artifactType: "product_brain", status: "accepted" }, orderBy: { versionNumber: "desc" } }),
        db.brainNode.findMany({ where: { projectId, status: { not: "deprecated" }, artifactVersion: { status: "accepted" } }, orderBy: [{ priority: "asc" }, { createdAt: "desc" }], take: 20 }),
        db.artifactVersion.findFirst({ where: { projectId, artifactType: "live_doc", status: "accepted" }, orderBy: { versionNumber: "desc" } }),
        this.currentSections(projectId, undefined, db),
        db.specChangeProposal.findMany({
          where: { projectId, status: { in: ["accepted", "needs_review", "detected"] } },
          orderBy: { updatedAt: "desc" },
          take: 20
        }),
        db.decisionRecord.findMany({ where: { projectId, status: "accepted" }, orderBy: { acceptedAt: "desc" }, take: 12 }),
        optionalPrisma.projectContextEntry
          ? optionalPrisma.projectContextEntry.findMany({ where: { projectId, status: "active" }, orderBy: [{ importance: "desc" }, { updatedAt: "desc" }], take: 16 })
          : Promise.resolve([]),
        db.communicationMessage.findMany({
          where: readableCommunicationWhere(projectId),
          include: { thread: true, connector: readableCommunicationSelect.connector },
          orderBy: { sentAt: "desc" },
          take: 16
        }),
        optionalPrisma.projectDiagram
          ? optionalPrisma.projectDiagram.findMany({ where: { projectId, status: "active" }, orderBy: { updatedAt: "desc" }, take: 12 })
          : Promise.resolve([]),
        optionalPrisma.projectCodingRequirements
          ? optionalPrisma.projectCodingRequirements.findMany({ where: { projectId, artifactVersion: { projectId, status: "accepted" } }, include: { artifactVersion: true, mermaidDiagram: true }, orderBy: { updatedAt: "desc" }, take: 5 })
          : Promise.resolve([]),
        optionalPrisma.projectResponsibility
          ? optionalPrisma.projectResponsibility.findMany({ where: { projectId, status: { not: "done" } }, orderBy: { updatedAt: "desc" }, take: 12 })
          : Promise.resolve([]),
        db.dashboardSnapshot.findFirst({ where: { projectId, scope: "project" }, orderBy: { computedAt: "desc" } })
      ]) as [any, any[], any, any[], any[], any[], any[], any[], any[], any[], any[], any];
    const seed = input.seedReference;
    if (seed?.type === "document_section" && !documentSections.some(section => section.id === seed.id)) {
      const [selected] = await this.currentSections(projectId, [seed.id], db);
      if (!selected) throw new AppError(404, "Selected section is unavailable.", "agent_context_seed_not_found");
      documentSections.unshift(selected);
    }
    const candidates: AgentContextEvidenceCandidate[] = [];
    if (brain) {
      candidates.push(candidate({
        id: brain.id,
        sourceType: "product_brain",
        sourceRefType: "product_brain",
        sourceRefId: brain.id,
        relationship: "derived_context",
        title: `Product Brain v${brain.versionNumber}`,
        excerpt: summarizeJson(brain.payloadJson),
        evidenceStatus: "manual_context",
        whyItMatters: "Generated Product Brain context; acceptance is established only by the specific recorded decisions below.",
        score: 70,
        artifactVersionId: brain.id,
        citation: { type: "product_brain", id: brain.id, label: `Product Brain v${brain.versionNumber}` },
        openTarget: { targetType: "product_brain", targetRef: { artifactVersionId: brain.id } }
      }));
    }
    for (const node of nodes) {
      candidates.push(candidate({
        id: node.id,
        sourceType: "brain_node",
        sourceRefType: "brain_node",
        sourceRefId: node.id,
        relationship: "derived_context",
        title: node.title,
        excerpt: node.summary,
        evidenceStatus: "manual_context",
        whyItMatters: "Generated graph summary of source material, not a recorded approval.",
        score: 62,
        artifactVersionId: node.artifactVersionId,
        citation: { type: "brain_node", id: node.id, label: node.title },
        openTarget: { targetType: "brain_node", targetRef: { brainNodeId: node.id } }
      }));
    }
    if (liveDoc) {
      candidates.push(candidate({
        id: liveDoc.id,
        sourceType: "live_doc_section",
        sourceRefType: "live_doc",
        sourceRefId: liveDoc.id,
        relationship: "derived_context",
        title: `Live Doc v${liveDoc.versionNumber}`,
        excerpt: summarizeJson(liveDoc.payloadJson),
        evidenceStatus: "manual_context",
        whyItMatters: "Derived Live Doc context; its lifecycle status does not approve every included statement.",
        score: 68,
        artifactVersionId: liveDoc.id,
        citation: { type: "live_doc_section", id: liveDoc.id, label: `Live Doc v${liveDoc.versionNumber}` },
        openTarget: { targetType: "live_doc_section", targetRef: { artifactVersionId: liveDoc.id } }
      }));
    }
    for (const section of documentSections) {
      const status = unsupportedStoredOnlyStatuses.has(section.documentVersion.status) ? "limitation" : "original_source";
      candidates.push(candidate({
        id: section.id,
        sourceType: "document_section",
        sourceRefType: "document_section",
        sourceRefId: section.id,
        relationship: "source_evidence",
        title: sectionTitle(section),
        excerpt: section.normalizedText,
        evidenceStatus: status,
        score: 58,
        documentVersionId: section.documentVersionId,
        citation: { type: "document_section", id: section.id, label: section.anchorText ?? section.sectionKey },
        openTarget: { targetType: "document_section", targetRef: { documentSectionId: section.id, anchorId: section.anchorId } }
      }));
    }
    for (const proposal of changes) {
      const accepted = hasRecordedApproval(proposal);
      if (!accepted && !["needs_review", "detected"].includes(proposal.status)) continue;
      const body = proposalEvidenceText(proposal);
      if (body === null) continue;
      candidates.push(candidate({
        id: proposal.id,
        sourceType: "change_proposal",
        sourceRefType: "change_proposal",
        sourceRefId: proposal.id,
        relationship: accepted ? "accepted_change" : "review_pressure",
        title: proposal.title,
        excerpt: body,
        evidenceStatus: accepted ? "accepted_change" : "pending_suggestion",
        score: accepted ? 86 : 25,
        isCurrentTruth: accepted,
        isPending: !accepted,
        citation: { type: "change_proposal", id: proposal.id, label: proposal.title },
        openTarget: { targetType: "change_proposal", targetRef: { proposalId: proposal.id } }
      }));
    }
    for (const decision of decisions) {
      if (!hasRecordedApproval(decision)) continue;
      candidates.push(candidate({
        id: decision.id,
        sourceType: "decision_record",
        sourceRefType: "decision_record",
        sourceRefId: decision.id,
        relationship: "accepted_decision",
        title: decision.title,
        excerpt: decision.statement,
        evidenceStatus: "accepted_decision",
        score: 84,
        isCurrentTruth: true,
        citation: { type: "decision_record", id: decision.id, label: decision.title },
        openTarget: { targetType: "decision_record", targetRef: { decisionRecordId: decision.id } }
      }));
    }
    for (const context of contexts) {
      candidates.push(candidate({
        id: context.id,
        sourceType: "project_context",
        sourceRefType: "project_context",
        sourceRefId: context.id,
        relationship: "manual_context",
        title: context.title,
        excerpt: context.body,
        evidenceStatus: context.type === "manual_transcript" ? "transcript_evidence" : "manual_context",
        score: context.importance === "high" ? 72 : 52,
        provider: context.source === "imported" && /fireflies/i.test(context.title) ? "fireflies_ai" : null,
        citation: { type: "project_context", id: context.id, label: context.title },
        openTarget: { targetType: "project_context", targetRef: { contextId: context.id } }
      }));
    }
    for (const message of messages.filter(canReadCommunicationMessage)) {
      candidates.push(candidate({
        id: message.id,
        sourceType: "communication_message",
        sourceRefType: "communication_message",
        sourceRefId: message.id,
        relationship: "communication_evidence",
        title: message.thread.subject ?? `${message.provider} message`,
        excerpt: message.bodyText,
        evidenceStatus: message.provider === "fireflies_ai" ? "transcript_evidence" : "communication_evidence",
        score: 46,
        provider: message.provider,
        sourceDomain: "communication_messages",
        citation: { type: "message", id: message.id, label: message.thread.subject ?? message.senderLabel },
        openTarget: { targetType: "communication_message", targetRef: { messageId: message.id, threadId: message.threadId } }
      }));
    }
    for (const diagram of diagrams) {
      candidates.push(candidate({
        id: diagram.id,
        sourceType: "project_diagram",
        sourceRefType: "project_diagram",
        sourceRefId: diagram.id,
        relationship: "diagram",
        title: diagram.title,
        excerpt: `${diagram.description ?? ""}\n${diagram.mermaidSource}`.trim(),
        evidenceStatus: "diagram",
        score: 63,
        artifactVersionId: diagram.linkedArtifactVersionId,
        citation: { type: "project_diagram", id: diagram.id, label: diagram.title },
        openTarget: { targetType: "project_diagram", targetRef: { diagramId: diagram.id } }
      }));
    }
    for (const requirement of coding) {
      candidates.push(candidate({
        id: requirement.id,
        sourceType: "coding_requirements",
        sourceRefType: "coding_requirements",
        sourceRefId: requirement.id,
        relationship: "coding_requirement",
        title: `Coding requirements ${requirement.artifactVersion.versionNumber}`,
        excerpt: summarizeJson(requirement.artifactVersion.payloadJson),
        evidenceStatus: "manual_context",
        whyItMatters: "Generated coding guidance; verify it against recorded accepted decisions before implementation.",
        score: 80,
        artifactVersionId: requirement.artifactVersionId,
        citation: { type: "coding_requirements", id: requirement.id, label: "Coding requirements" },
        openTarget: { targetType: "coding_requirements", targetRef: { codingRequirementsId: requirement.id } }
      }));
    }
    for (const responsibility of responsibilities) {
      candidates.push(candidate({
        id: responsibility.id,
        sourceType: "project_responsibility",
        sourceRefType: "project_responsibility",
        sourceRefId: responsibility.id,
        relationship: "responsibility_task",
        title: responsibility.title,
        excerpt: responsibility.description ?? `${responsibility.area} is ${responsibility.status}`,
        evidenceStatus: "responsibility_task",
        score: 45,
        citation: { type: "project_responsibility", id: responsibility.id, label: responsibility.title },
        openTarget: { targetType: "project_responsibility", targetRef: { responsibilityId: responsibility.id } }
      }));
    }
    const dashboardEvidence = dashboard && readDashboardEvidence(projectId, dashboard);
    if (dashboardEvidence) {
      candidates.push(candidate({
        id: dashboard.id,
        sourceType: "dashboard_snapshot",
        sourceRefType: "dashboard_snapshot",
        sourceRefId: dashboard.id,
        relationship: "dashboard_signal",
        title: "Project dashboard snapshot",
        excerpt: summarizeJson(dashboardEvidence),
        evidenceStatus: "dashboard_signal",
        score: 36,
        citation: { type: "dashboard_snapshot", id: dashboard.id, label: "Project dashboard" },
        openTarget: { targetType: "dashboard_snapshot", targetRef: { dashboardSnapshotId: dashboard.id } }
      }));
    }
    return { candidates: applyDomainFilters(candidates, input) };
  }

  private toDto(pack: PackWithSources) {
    const publicSections = publicAgentMetadata(pack.sectionsJson);
    const sections = pack.visibility === "redacted" ? redactPackSections(publicSections) : publicSections;
    return safeAgentProjection({
      id: pack.id,
      status: pack.status,
      title: pack.title,
      taskPrompt: pack.taskPrompt,
      taskType: pack.taskType,
      sourceMode: pack.sourceMode,
      seedReference: pack.seedRefJson,
      targetAgent: pack.targetAgentJson,
      budgetPreset: pack.budgetPreset,
      visibility: pack.visibility,
      sections,
      bodyMarkdown: pack.visibility === "redacted" ? renderAgentContextBodyMarkdown(sections as any) : pack.bodyMarkdown,
      citations: pack.sources.map((source) => source.citationJson).filter(Boolean),
      openTargets: pack.sources.map((source) => source.openTargetJson).filter(Boolean),
      sources: pack.sources.map((source) => ({
        id: source.id,
        sourceType: source.sourceType,
        sourceRefType: source.sourceRefType,
        sourceRefId: source.sourceRefId,
        relationship: source.relationship,
        title: source.title,
        excerpt: pack.visibility === "redacted" ? null : source.excerpt,
        summary: pack.visibility === "redacted" ? null : source.summary,
        whyItMatters: source.whyItMatters,
        citation: source.citationJson,
        openTarget: source.openTargetJson,
        evidenceStatus: source.evidenceStatus,
        confidence: source.confidence,
        sortOrder: source.sortOrder,
        provider: pack.visibility === "redacted" ? null : source.provider,
        sourceDomain: pack.visibility === "redacted" ? null : source.sourceDomain
      })),
      sourceCount: pack.sourceCount,
      evidenceCount: pack.evidenceCount,
      citationCount: pack.citationCount,
      openTargetCount: pack.openTargetCount,
      tokenEstimate: pack.tokenEstimate,
      tokenEstimateMethod: pack.tokenEstimateMethod,
      productBrainVersionId: pack.productBrainVersionId,
      liveDocVersionId: pack.liveDocVersionId,
      documentVersionId: pack.documentVersionId,
      artifactVersionId: pack.artifactVersionId,
      limitations: pack.limitationsJson,
      warnings: pack.warningsJson,
      errors: pack.errorsJson,
      generatedAt: pack.generatedAt.toISOString(),
      refreshedAt: pack.refreshedAt?.toISOString() ?? null,
      archivedAt: pack.archivedAt?.toISOString() ?? null,
      deletedAt: pack.deletedAt?.toISOString() ?? null,
      createdByUserId: pack.createdByUserId,
      updatedByUserId: pack.updatedByUserId,
      createdAt: pack.createdAt.toISOString(),
      updatedAt: pack.updatedAt.toISOString()
    });
  }

  private toListDto(pack: Prisma.AgentContextPackGetPayload<Record<string, never>>) {
    const limitations = toStringArray(pack.limitationsJson);
    const warnings = toStringArray(pack.warningsJson);
    return safeAgentProjection({
      id: pack.id,
      title: pack.title,
      taskType: pack.taskType,
      sourceMode: pack.sourceMode,
      status: pack.status,
      budgetPreset: pack.budgetPreset,
      tokenEstimate: pack.tokenEstimate,
      sourceCount: pack.sourceCount,
      evidenceCount: pack.evidenceCount,
      productBrainVersionId: pack.productBrainVersionId,
      createdByUserId: pack.createdByUserId,
      createdAt: pack.createdAt.toISOString(),
      refreshedAt: pack.refreshedAt?.toISOString() ?? null,
      archivedAt: pack.archivedAt?.toISOString() ?? null,
      limitationsSummary: limitations.slice(0, 3),
      warningSummary: warnings.slice(0, 3)
    });
  }
}

function sectionTitle(section: { documentVersion: { document: { title: string } }; headingPath: string[]; sectionKey: string }) {
  return `${section.documentVersion.document.title}: ${section.headingPath.join(" > ") || section.sectionKey}`;
}

function candidate(input: Partial<AgentContextEvidenceCandidate> & Pick<AgentContextEvidenceCandidate, "id" | "sourceType" | "sourceRefType" | "sourceRefId" | "relationship" | "title" | "evidenceStatus" | "score">): AgentContextEvidenceCandidate {
  return {
    excerpt: null,
    summary: null,
    whyItMatters: whyItMattersFor(input.evidenceStatus),
    citation: null,
    openTarget: null,
    confidence: Math.max(0.1, Math.min(0.99, input.score / 100)),
    sortOrder: 0,
    provider: null,
    sourceDomain: input.sourceType,
    isCurrentTruth: false,
    isPending: false,
    visibility: "internal",
    ...input
  };
}

function toCreateMany(orgId: string, projectId: string, source: AgentContextEvidenceCandidate) {
  return {
    orgId,
    projectId,
    sourceType: source.sourceType,
    sourceRefType: source.sourceRefType,
    sourceRefId: source.sourceRefId,
    relationship: source.relationship,
    title: source.title,
    excerpt: source.excerpt?.slice(0, 2000) ?? null,
    summary: source.summary?.slice(0, 1000) ?? null,
    whyItMatters: source.whyItMatters?.slice(0, 1000) ?? null,
    citationJson: source.citation ? (source.citation as Prisma.InputJsonValue) : undefined,
    openTargetJson: source.openTarget ? (source.openTarget as Prisma.InputJsonValue) : undefined,
    evidenceStatus: source.evidenceStatus as any,
    confidence: source.confidence ?? null,
    sortOrder: source.sortOrder,
    visibility: source.visibility ?? "internal",
    provider: source.provider ?? null,
    sourceDomain: source.sourceDomain ?? null
  };
}

function summarizeJson(value: unknown) {
  if (typeof value === "string") return value.slice(0, 3000);
  if (!value || typeof value !== "object") return "";
  const strings: string[] = [];
  const visit = (item: unknown) => {
    if (strings.join(" ").length > 3000) return;
    if (typeof item === "string") {
      if (item.trim()) strings.push(item.trim());
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item.slice(0, 12)) visit(child);
      return;
    }
    if (item && typeof item === "object") {
      for (const child of Object.entries(item).filter(([key]) => key !== "__lineage").slice(0, 12).map(([, child]) => child)) visit(child);
    }
  };
  visit(value);
  return strings.join("; ").slice(0, 3000);
}

function deriveTitle(taskPrompt: string) {
  return taskPrompt.replace(/\s+/g, " ").trim().slice(0, 80) || "Agent context pack";
}

// Legacy snapshots did not persist domain restrictions. Keep refresh within
// their already-selected domains instead of silently widening the request.
export function refreshScope(pack: Pick<PackWithSources, "sectionsJson" | "sources">) {
  const sections = pack.sectionsJson;
  const scope = sections && typeof sections === "object" && !Array.isArray(sections) ? sections.sourceSelection : null;
  if (scope && typeof scope === "object" && !Array.isArray(scope) && Array.isArray(scope.include) && Array.isArray(scope.exclude)) {
    return { includeEvidenceDomains: toStringArray(scope.include), excludeEvidenceDomains: toStringArray(scope.exclude) };
  }
  const domains = [...new Set(pack.sources.map(source => source.sourceDomain ?? source.sourceType))];
  return { includeEvidenceDomains: domains.length ? domains : ["__empty_legacy_selection__"] };
}

function parseSeedReference(value: unknown): AgentContextSeedReference | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.type === "string" && typeof record.id === "string") {
    return { type: record.type, id: record.id, label: typeof record.label === "string" ? record.label : undefined };
  }
  return undefined;
}

function parseRecord(value: unknown): { name?: string; kind?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return {
    name: typeof record.name === "string" ? record.name : undefined,
    kind: typeof record.kind === "string" ? record.kind : undefined
  };
}

function toStringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function redactPackSections(value: unknown) {
  const clone = JSON.parse(JSON.stringify(value ?? {})) as Record<string, any>;
  if (clone.currentAcceptedTruth && Array.isArray(clone.currentAcceptedTruth.items)) {
    clone.currentAcceptedTruth.items = clone.currentAcceptedTruth.items.map(() => "Current accepted truth summary redacted for this pack response.");
  }
  if (clone.relevantSourceEvidence && Array.isArray(clone.relevantSourceEvidence.items)) {
    clone.relevantSourceEvidence.items = clone.relevantSourceEvidence.items.map((item: Record<string, unknown>) => ({
      ...item,
      excerpt: "[redacted]",
      summary: undefined,
      provider: undefined,
      sourceDomain: undefined
    }));
  }
  delete clone.sourceSelection;
  return clone;
}

function applyDomainFilters(candidates: AgentContextEvidenceCandidate[], input: AgentContextBuildInput) {
  const include = new Set(input.includeEvidenceDomains ?? []);
  const exclude = new Set(input.excludeEvidenceDomains ?? []);
  return candidates.filter((candidate) => {
    const domain = candidate.sourceDomain ?? candidate.sourceType;
    if (include.size > 0 && !include.has(domain)) return false;
    return !exclude.has(domain);
  });
}

function seedTypeMatchesSourceMode(sourceMode: string, seedType: string) {
  const allowedByMode: Record<string, string[]> = {
    task_prompt: ["other"],
    product_brain_node: ["brain_node"],
    product_brain_area: ["product_brain", "product_brain_area", "brain_node", "other"],
    live_doc_section: ["live_doc_section"],
    coding_requirement: ["coding_requirement"],
    diagram: ["diagram"],
    document_section: ["document_section"],
    manual_context: ["manual_context"],
    responsibility_or_task: ["responsibility"],
    other: ["other", "change_proposal", "decision_record"]
  };
  return (allowedByMode[sourceMode] ?? ["other"]).includes(seedType);
}

function whyItMattersFor(status: string) {
  switch (status) {
    case "current_accepted_truth":
      return "Accepted current truth for this project.";
    case "accepted_change":
      return "Accepted change that updates current project truth.";
    case "accepted_decision":
      return "Accepted decision that constrains implementation.";
    case "original_source":
      return "Original source evidence for provenance.";
    case "pending_suggestion":
      return "Pending review pressure only; not current truth.";
    default:
      return "Relevant evidence selected by the deterministic context-pack builder.";
  }
}
