import { authorizeLineage, sealLineage, readLineage, withoutLineage } from "../../lib/retrieval/lineage.js";
import type { Prisma, PrismaClient, SocratesAction, SocratesActionType } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import type { JobDispatcher } from "../../lib/jobs/types.js";
import type { AuditService } from "../audit/service.js";
import type { ProjectDocumentGenerationService } from "../documents/document-generation.service.js";
import type { ProjectContextService } from "../projects/context.service.js";
import type { ProjectDiagramService } from "../diagrams/service.js";
import type { CodingRequirementsService } from "../coding-requirements/service.js";
import type { ProjectResponsibilitiesService } from "../projects/responsibilities.service.js";
import type { ProjectOpsService } from "../project-ops/service.js";
import type { ProjectService } from "../projects/service.js";
import {
  type CreateActionBodyInput,
  type ListActionsQueryInput,
  type RejectActionBodyInput,
  type SocratesActionTypeInput,
  type SuggestedActionInput,
  parseActionPayload
} from "./actions.schemas.js";

type ActionResult = {
  entityType: string;
  entityId?: string | null;
  openTargets?: unknown[];
  data?: unknown;
};

type StoredActionResult = {
  entityType: string;
  entityId: string | null;
  openTargets: unknown[];
  summary: {
    hasDomainResult: boolean;
  };
};

// Shared documents cannot retain a private conversation as an authority.
// Keep independently authored document requests available.
function assertDocumentOrigin(actionType: SocratesActionType, messageId?: string | null) {
  if (messageId && (actionType === "generate_prd" || actionType === "generate_srs")) {
    throw new AppError(409, "A private answer cannot generate a shared document. Start an independent document request.",
      "socrates_private_document_origin");
  }
}

export class SocratesActionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly jobs: JobDispatcher,
    private readonly documentGenerationService: ProjectDocumentGenerationService,
    private readonly projectContextService: ProjectContextService,
    private readonly projectDiagramService: ProjectDiagramService,
    private readonly codingRequirementsService: CodingRequirementsService,
    private readonly projectResponsibilitiesService: ProjectResponsibilitiesService,
    private readonly projectOpsService: ProjectOpsService
  ) {}

  async createAction(projectId: string, sessionId: string, actorUserId: string, input: CreateActionBodyInput) {
    await this.projectService.ensureProjectMemberCanManageTeamContext(projectId, actorUserId);
    const project = await this.loadProject(projectId);
    await this.ensureSession(projectId, sessionId, actorUserId);
    if (input.proposedByMessageId) {
      await this.ensureMessage(projectId, sessionId, input.proposedByMessageId, actorUserId);
    }
    assertDocumentOrigin(input.actionType, input.proposedByMessageId);
    const payload = this.parsePayload(input.actionType, input.payload);
    await this.validateActionReferences(projectId, input.actionType, payload);

    const lineage = input.proposedByMessageId ? await sealLineage(this.prisma, projectId, actorUserId,
      [{ kind: "socrates_message", id: input.proposedByMessageId }]) : null;
    const row = await this.prisma.socratesAction.create({
      data: {
        orgId: project.orgId,
        projectId,
        sessionId,
        proposedByMessageId: input.proposedByMessageId ?? null,
        actionType: input.actionType,
        label: input.label,
        payloadJson: lineage ? { ...(payload as object), __lineage: lineage } : payload as Prisma.InputJsonValue,
        status: "proposed",
        createdByUserId: actorUserId
      }
    });

    await this.audit(row, actorUserId, "socrates_action_created", {
      ...this.baseAuditPayload(row, actorUserId),
      createdByUserId: actorUserId
    });
    return this.toDto(row);
  }

  async createActionsFromSocratesAnswer(input: {
    projectId: string;
    sessionId: string;
    messageId: string;
    actorUserId: string;
    suggestedActions: SuggestedActionInput[];
  }) {
    const created = [];
    for (const suggested of input.suggestedActions.slice(0, 5)) {
      try {
        const row = await this.createAction(input.projectId, input.sessionId, input.actorUserId, {
          actionType: suggested.type,
          label: suggested.label,
          payload: suggested.payload,
          proposedByMessageId: input.messageId
        });
        created.push({
          actionId: row.id,
          type: row.actionType,
          label: row.label,
          payload: row.payload,
          status: row.status,
          confidence: suggested.confidence ?? null,
          requiresConfirmation: true
        });
      } catch {
        // Suggestions are optional; invalid or unauthorized suggestions must not
        // break the answer stream or become executable.
      }
    }
    return created;
  }

  async listActions(projectId: string, actorUserId: string, query: ListActionsQueryInput) {
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const page = Math.max(query.page, 1);
    const pageSize = Math.min(Math.max(query.pageSize, 1), 100);
    const where: Prisma.SocratesActionWhereInput = {
      projectId,
      createdByUserId: actorUserId, session: { projectId, userId: actorUserId },
      ...(query.status ? { status: query.status } : {}),
      ...(query.actionType ? { actionType: query.actionType } : {}),
      ...(query.sessionId ? { sessionId: query.sessionId } : {})
    };
    // A hidden action must not affect pagination or disclose its existence.
    // Keep only one bounded batch and the requested page in memory.
    const offset = (page - 1) * pageSize;
    const items: ReturnType<SocratesActionService["toDto"]>[] = [];
    let totalCount = 0;
    let cursor: string | undefined;
    for (;;) {
      const rows: SocratesAction[] = await this.prisma.socratesAction.findMany({
        where, take: 128, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
      });
      const allowed = await authorizeLineage(this.prisma, projectId, actorUserId, rows.map(row => this.actionParents(row)));
      rows.forEach((row, i) => {
        if (!allowed[i] || row.createdByUserId !== actorUserId) return;
        if (totalCount >= offset && items.length < pageSize) items.push(this.toDto(row));
        totalCount++;
      });
      if (rows.length < 128) break;
      cursor = rows[rows.length - 1].id;
    }
    return {
      items,
      meta: { page, pageSize, totalCount, totalPages: Math.max(1, Math.ceil(totalCount / pageSize)) }
    };
  }

  async getAction(projectId: string, actionId: string, actorUserId: string) {
    await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const row = await this.loadAction(this.prisma, projectId, actionId, actorUserId);
    return this.toDto(row);
  }

  async applyAction(projectId: string, actionId: string, actorUserId: string) {
    await this.projectService.ensureProjectMemberCanManageTeamContext(projectId, actorUserId);
    const claim = await this.claimActionForApply(projectId, actionId, actorUserId);
    if (claim.kind === "already_applied") {
      return this.toDto(claim.row);
    }

    const row = claim.row;
    let payload: unknown;
    try {
      payload = this.parsePayload(row.actionType, withoutLineage(row.payloadJson));
      await this.validateActionReferences(projectId, row.actionType, payload);
    } catch (error) {
      const outcome = await this.finalizeFailedAction(projectId, row.id, actorUserId, error);
      await this.invalidateSuggestions(projectId, outcome.row.sessionId);
      await this.audit(outcome.row, actorUserId, outcome.auditType, outcome.auditPayload);
      return this.toDto(outcome.row);
    }

    let result: ActionResult;
    try {
      result = await this.executeAction(projectId, actorUserId, row.actionType, payload, row);
    } catch (error) {
      const outcome = await this.finalizeFailedAction(projectId, row.id, actorUserId, error);
      await this.invalidateSuggestions(projectId, outcome.row.sessionId);
      await this.audit(outcome.row, actorUserId, outcome.auditType, outcome.auditPayload);
      return this.toDto(outcome.row);
    }

    const storedResult = this.toStoredResult(result);
    const outcome = await this.finalizeAppliedAction(projectId, row.id, actorUserId, storedResult);
    await this.invalidateSuggestions(projectId, outcome.row.sessionId);
    await this.refreshDashboard(projectId, `socrates_action_applied_${outcome.row.actionType}`);
    await this.audit(outcome.row, actorUserId, outcome.auditType, outcome.auditPayload);
    return this.toDto(outcome.row);
  }

  async rejectAction(projectId: string, actionId: string, actorUserId: string, input: RejectActionBodyInput) {
    await this.projectService.ensureProjectMemberCanManageTeamContext(projectId, actorUserId);
    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.lockActionRow(tx, projectId, actionId, actorUserId);
      const row = await this.loadAction(tx, projectId, actionId, actorUserId);
      if (row.status === "applied") {
        throw new AppError(409, "Applied Socrates actions cannot be rejected", "socrates_action_already_applied");
      }
      if (row.status === "applying") {
        throw new AppError(409, "Socrates action is already being applied", "socrates_action_applying");
      }
      if (row.status === "rejected") {
        return { row, audit: false as const, auditPayload: null as unknown };
      }
      const updated = await tx.socratesAction.update({
        where: { id: row.id },
        data: {
          status: "rejected",
          failureReason: input.reason ?? null,
          rejectedByUserId: actorUserId,
          rejectedAt: new Date()
        }
      });
      return {
        row: updated,
        audit: true as const,
        auditPayload: {
          ...this.baseAuditPayload(updated, actorUserId),
          rejectedByUserId: actorUserId,
          reason: input.reason ?? null
        }
      };
    });
    if (outcome.audit) {
      await this.invalidateSuggestions(projectId, outcome.row.sessionId);
      await this.audit(outcome.row, actorUserId, "socrates_action_rejected", outcome.auditPayload);
    }
    return this.toDto(outcome.row);
  }

  async validateActionReferences(projectId: string, actionType: SocratesActionTypeInput, payload: unknown) {
    if (actionType === "generate_prd" || actionType === "generate_srs") {
      const contextIds = (payload as { contextIds?: string[] }).contextIds ?? [];
      for (const ref of contextIds) {
        await this.ensureDocumentGenerationContextRef(projectId, ref);
      }
    }
    if (actionType === "create_context_note") {
      const linkedMemberId = (payload as { linkedMemberId?: string | null }).linkedMemberId;
      if (linkedMemberId) await this.ensureActiveProjectMember(projectId, linkedMemberId);
    }
    if (actionType === "create_diagram") {
      await this.ensureDiagramPayloadReferences(projectId, payload as Record<string, unknown>);
    }
    if (actionType === "embed_diagram_in_live_doc") {
      const diagramId = (payload as { diagramId: string }).diagramId;
      await this.ensureActiveDiagram(projectId, diagramId);
    }
    if (actionType === "generate_coding_requirements") {
      const sourceRefs = (payload as { sourceRefs?: Array<{ type: string; id: string }> }).sourceRefs ?? [];
      for (const ref of sourceRefs) {
        await this.ensureCodingRequirementsSourceRef(projectId, ref);
      }
    }
    if (actionType === "update_team_member_responsibility") {
      const responsibilityId = (payload as { responsibilityId: string }).responsibilityId;
      await this.ensureResponsibility(projectId, responsibilityId);
      const memberId = (payload as { memberId?: string | null }).memberId;
      if (memberId) await this.ensureActiveProjectMember(projectId, memberId);
    }
    if (actionType === "create_responsibility" || actionType === "assign_task") {
      const memberId = (payload as { memberId?: string | null }).memberId;
      if (memberId) await this.ensureActiveProjectMember(projectId, memberId);
    }
    if (actionType === "create_calendar_event") {
      const attendeeMemberIds = (payload as { attendeeMemberIds?: string[] }).attendeeMemberIds ?? [];
      for (const memberId of attendeeMemberIds) {
        await this.ensureActiveProjectMember(projectId, memberId);
      }
    }
  }

  private async executeAction(
    projectId: string,
    actorUserId: string,
    actionType: SocratesActionType,
    payload: unknown,
    row: SocratesAction
  ): Promise<ActionResult> {
    // A referenced payload can change while validating the action. Preserve
    // the original pins instead of rebinding the action to a replacement.
    const origin = row.proposedByMessageId ? { lineage: await sealLineage(this.prisma, projectId, actorUserId,
      [{ kind: "socrates_message", id: row.proposedByMessageId }, ...(readLineage(row.payloadJson) ?? [])]) } : undefined;
    switch (actionType) {
      case "generate_prd": {
        const input = payload as { prompt: string; template: "basic_mvp"; title?: string; includeCodingHints: boolean; contextIds: string[]; rebuildBrain: boolean };
        const result = await this.documentGenerationService.generateDocument(projectId, actorUserId, {
          kind: "prd",
          template: input.template,
          prompt: input.prompt,
          title: input.title,
          includeCodingHints: input.includeCodingHints,
          contextIds: input.contextIds,
          rebuildBrain: input.rebuildBrain,
          tone: "plain"
        });
        return { entityType: "document", entityId: result.documentId, data: result, openTargets: [{ targetType: "document", targetRef: { projectId, documentId: result.documentId, documentVersionId: result.documentVersionId } }] };
      }
      case "generate_srs": {
        const input = payload as { prompt: string; template: "basic_srs"; title?: string; includeCodingHints: boolean; contextIds: string[]; rebuildBrain: boolean };
        const result = await this.documentGenerationService.generateDocument(projectId, actorUserId, {
          kind: "srs",
          template: input.template,
          prompt: input.prompt,
          title: input.title,
          includeCodingHints: input.includeCodingHints,
          contextIds: input.contextIds,
          rebuildBrain: input.rebuildBrain,
          tone: "plain"
        });
        return { entityType: "document", entityId: result.documentId, data: result, openTargets: [{ targetType: "document", targetRef: { projectId, documentId: result.documentId, documentVersionId: result.documentVersionId } }] };
      }
      case "create_context_note": {
        const result = origin
          ? await this.projectContextService.createContext(projectId, actorUserId, payload as never, origin)
          : await this.projectContextService.createContext(projectId, actorUserId, payload as never);
        return { entityType: "project_context", entityId: result.id, data: result, openTargets: [{ targetType: "project_context", targetRef: { projectId, contextId: result.id } }] };
      }
      case "create_diagram": {
        const input = payload as { mode: "generate" | "save" };
        const result = input.mode === "generate"
          ? await this.projectDiagramService.generateDiagram(projectId, actorUserId, { ...(payload as object), save: true } as never, origin)
          : await this.projectDiagramService.createDiagram(projectId, actorUserId, { ...(payload as object), source: "socrates_generated" } as never, origin);
        if (!("id" in result)) {
          throw new AppError(500, "Diagram action did not persist a diagram", "socrates_action_diagram_not_persisted");
        }
        return { entityType: "project_diagram", entityId: result.id, data: result, openTargets: [{ targetType: "project_diagram", targetRef: { projectId, diagramId: result.id } }] };
      }
      case "embed_diagram_in_live_doc": {
        const input = payload as { diagramId: string; sectionKey: string; sortOrder: number };
        const result = await this.projectDiagramService.embedDiagramInLiveDoc(projectId, input.sectionKey, input.diagramId, actorUserId, { sortOrder: input.sortOrder });
        return { entityType: "live_doc_section_diagram", entityId: input.diagramId, data: result, openTargets: [{ targetType: "live_doc_section", targetRef: { sectionKey: input.sectionKey, diagramId: input.diagramId } }] };
      }
      case "generate_coding_requirements": {
        const result = await this.codingRequirementsService.generate(projectId, actorUserId, payload as never, origin);
        return { entityType: "coding_requirements", entityId: result.id, data: result, openTargets: [{ targetType: "coding_requirements", targetRef: { projectId, codingRequirementsId: result.id, artifactVersionId: result.artifactVersionId } }] };
      }
      case "create_responsibility": {
        const result = await this.projectResponsibilitiesService.createResponsibility(projectId, actorUserId, { ...(payload as object), source: "socrates" } as never, origin);
        return { entityType: "project_responsibility", entityId: result.id, data: result, openTargets: [{ targetType: "project_responsibility", targetRef: { projectId, responsibilityId: result.id } }] };
      }
      case "assign_task": {
        const input = payload as { taskTitle: string; taskDescription?: string | null };
        const result = await this.projectResponsibilitiesService.createResponsibility(projectId, actorUserId, {
          ...(payload as object),
          title: input.taskTitle,
          description: input.taskDescription ?? null,
          source: "socrates"
        } as never, origin);
        return { entityType: "project_responsibility", entityId: result.id, data: result, openTargets: [{ targetType: "project_responsibility", targetRef: { projectId, responsibilityId: result.id } }] };
      }
      case "update_team_member_responsibility": {
        const input = payload as { responsibilityId: string };
        const { responsibilityId, ...update } = input;
        const result = await this.projectResponsibilitiesService.updateResponsibility(projectId, responsibilityId, actorUserId, update as never, origin);
        return { entityType: "project_responsibility", entityId: result.id, data: result, openTargets: [{ targetType: "project_responsibility", targetRef: { projectId, responsibilityId: result.id } }] };
      }
      case "create_calendar_event": {
        const input = payload as { title: string; description?: string; startsAt: string; endsAt?: string; location?: string; source: "manual" | "socrates" };
        const result = await this.projectOpsService.createMeetingFromSocratesAction(projectId, actorUserId, {
          title: input.title,
          description: [input.description, input.location ? `Location: ${input.location}` : null].filter(Boolean).join("\n\n") || null,
          eventType: "meeting",
          startsAt: input.startsAt,
          endsAt: input.endsAt ?? null,
          source: "manual",
          ...(origin ? { linkedRefType: "socrates_action" } : {})
        }, origin);
        return { entityType: "project_event", entityId: result.id, data: result, openTargets: [{ targetType: "project_event", targetRef: { projectId, eventId: result.id } }] };
      }
    }
  }

  private parsePayload(actionType: SocratesActionTypeInput, payload: unknown) {
    const parsed = parseActionPayload(actionType, payload);
    if (!parsed.success) {
      throw new AppError(400, "Invalid Socrates action payload", "invalid_socrates_action_payload", parsed.error.flatten());
    }
    return parsed.data;
  }

  private async loadProject(projectId: string) {
    const project = await this.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, orgId: true } });
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    return project;
  }

  private actionParents(row: SocratesAction) {
    const pinned = readLineage(row.payloadJson);
    if (!row.sessionId || (pinned && !row.proposedByMessageId)) return null;
    return row.proposedByMessageId
      ? [{ kind: "socrates_message", id: row.proposedByMessageId }, ...(pinned ?? [])] : [];
  }

  private async loadAction(tx: Prisma.TransactionClient, projectId: string, actionId: string, actorUserId: string) {
    const row = await tx.socratesAction.findFirst({ where: {
      id: actionId, projectId, createdByUserId: actorUserId, session: { projectId, userId: actorUserId }
    } });
    if (!row || row.createdByUserId !== actorUserId ||
        !(await authorizeLineage(tx, projectId, actorUserId, [this.actionParents(row)]))[0]) {
      throw new AppError(404, "Socrates action not found", "socrates_action_not_found");
    }
    return row;
  }

  private async lockActionRow(tx: Prisma.TransactionClient, projectId: string, actionId: string, actorUserId: string) {
    await tx.$queryRaw`SELECT a.id FROM socrates_actions a
      JOIN socrates_sessions s ON s.id=a.session_id AND s.project_id=a.project_id AND s.user_id=a.created_by_user_id
      WHERE a.id=${actionId}::uuid AND a.project_id=${projectId}::uuid AND s.user_id=${actorUserId}::uuid
      FOR UPDATE OF a FOR SHARE OF s`;
  }

  private async claimActionForApply(projectId: string, actionId: string, actorUserId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockActionRow(tx, projectId, actionId, actorUserId);
      const row = await this.loadAction(tx, projectId, actionId, actorUserId);
      if (row.status === "applied") {
        return { kind: "already_applied" as const, row };
      }
      if (row.status === "rejected") {
        throw new AppError(409, "Socrates action has already been rejected", "socrates_action_rejected");
      }
      if (row.status === "failed") {
        throw new AppError(409, "Socrates action has failed; create a new action to retry", "socrates_action_failed");
      }
      if (row.status === "applying") {
        throw new AppError(409, "Socrates action is already being applied", "socrates_action_applying");
      }

      // Existing proposals predate the creation-time guard. Block them before
      // claiming or invoking the document generator.
      assertDocumentOrigin(row.actionType, row.proposedByMessageId);
      const claimed = await tx.socratesAction.update({
        where: { id: row.id },
        data: {
          status: "applying",
          failureReason: null,
          appliedByUserId: actorUserId
        }
      });
      return { kind: "claimed" as const, row: claimed };
    });
  }

  private async finalizeAppliedAction(
    projectId: string,
    actionId: string,
    actorUserId: string,
    storedResult: StoredActionResult
  ) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockActionRow(tx, projectId, actionId, actorUserId);
      const row = await this.loadAction(tx, projectId, actionId, actorUserId);
      if (row.status !== "applying") {
        throw new AppError(409, "Socrates action is no longer applying", `socrates_action_${row.status}`);
      }
      const updated = await tx.socratesAction.update({
        where: { id: row.id },
        data: {
          status: "applied",
          resultJson: storedResult as Prisma.InputJsonValue,
          failureReason: null,
          appliedByUserId: actorUserId,
          appliedAt: new Date()
        }
      });
      return {
        row: updated,
        auditType: "socrates_action_applied",
        auditPayload: {
          ...this.baseAuditPayload(updated, actorUserId),
          appliedByUserId: actorUserId,
          result: this.auditResult(storedResult)
        }
      };
    });
  }

  private async finalizeFailedAction(projectId: string, actionId: string, actorUserId: string, error: unknown) {
    const failure = actionFailure(error instanceof AppError ? error.code : null);
    return this.prisma.$transaction(async (tx) => {
      await this.lockActionRow(tx, projectId, actionId, actorUserId);
      const row = await this.loadAction(tx, projectId, actionId, actorUserId);
      if (row.status !== "applying") {
        throw new AppError(409, "Socrates action is no longer applying", `socrates_action_${row.status}`);
      }
      const failed = await tx.socratesAction.update({
        where: { id: row.id },
        data: {
          status: "failed",
          failureReason: failure.message,
          resultJson: { errorCode: failure.errorCode },
          appliedByUserId: actorUserId,
          appliedAt: new Date()
        }
      });
      return {
        row: failed,
        auditType: "socrates_action_failed",
        auditPayload: {
          ...this.baseAuditPayload(failed, actorUserId),
          appliedByUserId: actorUserId,
          errorCode: failure.errorCode,
          failureReason: failure.message
        }
      };
    });
  }

  private async ensureSession(projectId: string, sessionId: string, actorUserId: string) {
    const session = await this.prisma.socratesSession.findFirst({ where: { id: sessionId, projectId, userId: actorUserId }, select: { id: true } });
    if (!session) throw new AppError(404, "Socrates session not found", "socrates_session_not_found");
  }

  private async ensureMessage(projectId: string, sessionId: string, messageId: string, actorUserId: string) {
    const message = await this.prisma.socratesMessage.findFirst({
      where: { id: messageId, sessionId, role: "assistant", session: { projectId, userId: actorUserId } },
      select: { id: true }
    });
    if (!message) throw new AppError(422, "proposedByMessageId must belong to this Socrates session", "invalid_socrates_action_reference");
  }

  private async ensureActiveProjectMember(projectId: string, memberId: string) {
    const member = await this.prisma.projectMember.findFirst({ where: { id: memberId, projectId, isActive: true }, select: { id: true } });
    if (!member) throw new AppError(422, "Referenced project member is not active in this project", "invalid_socrates_action_reference");
  }

  private async ensureResponsibility(projectId: string, responsibilityId: string) {
    const row = await this.prisma.projectResponsibility.findFirst({ where: { id: responsibilityId, projectId }, select: { id: true } });
    if (!row) throw new AppError(422, "Referenced responsibility does not belong to this project", "invalid_socrates_action_reference");
  }

  private async ensureActiveDiagram(projectId: string, diagramId: string) {
    const row = await this.prisma.projectDiagram.findFirst({ where: { id: diagramId, projectId, status: "active" }, select: { id: true } });
    if (!row) throw new AppError(422, "Referenced diagram is not active in this project", "invalid_socrates_action_reference");
  }

  private async ensureDocumentGenerationContextRef(projectId: string, ref: string) {
    const [type, id] = ref.split(":");
    if (!type || !id) {
      throw new AppError(422, "Invalid document generation context reference", "invalid_socrates_action_reference");
    }
    if (type === "document") {
      const row = await this.prisma.document.findFirst({ where: { id, projectId }, select: { id: true } });
      if (row) return;
    }
    if (type === "responsibility") {
      const row = await this.prisma.projectResponsibility.findFirst({ where: { id, projectId }, select: { id: true } });
      if (row) return;
    }
    if (type === "context") {
      const row = await this.prisma.projectContextEntry.findFirst({ where: { id, projectId, status: "active" }, select: { id: true } });
      if (row) return;
    }
    throw new AppError(422, "Document generation context reference must belong to this project", "invalid_socrates_action_reference");
  }

  private async ensureDiagramPayloadReferences(projectId: string, payload: Record<string, unknown>) {
    if (payload.mode === "generate") {
      const sourceRefs = (payload.sourceRefs as Array<{ type: string; id: string }> | undefined) ?? [];
      for (const ref of sourceRefs) {
        await this.ensureDiagramSourceRef(projectId, ref);
      }
      return;
    }

    await this.ensureProjectIds(
      "documentSection",
      projectId,
      ((payload.linkedDocumentSectionIds as string[] | undefined) ?? []),
      "Invalid diagram document section reference"
    );
    await this.ensureProjectIds(
      "brainNode",
      projectId,
      ((payload.linkedBrainNodeIds as string[] | undefined) ?? []),
      "Invalid diagram brain node reference"
    );
    await this.ensureProjectIds(
      "projectContextEntry",
      projectId,
      ((payload.linkedContextEntryIds as string[] | undefined) ?? []),
      "Invalid diagram context reference",
      { status: "active" }
    );
  }

  private async ensureDiagramSourceRef(projectId: string, ref: { type: string; id: string }) {
    switch (ref.type) {
      case "document_section":
        return this.ensureProjectIds("documentSection", projectId, [ref.id], "Invalid diagram source reference");
      case "brain_node":
        return this.ensureProjectIds("brainNode", projectId, [ref.id], "Invalid diagram source reference");
      case "project_context":
        return this.ensureProjectIds("projectContextEntry", projectId, [ref.id], "Invalid diagram source reference", { status: "active" });
      case "responsibility":
        return this.ensureProjectIds("projectResponsibility", projectId, [ref.id], "Invalid diagram source reference");
      case "artifact_version":
        return this.ensureProjectIds("artifactVersion", projectId, [ref.id], "Invalid diagram source reference");
      default:
        throw new AppError(422, "Invalid diagram source reference", "invalid_socrates_action_reference");
    }
  }

  private async ensureCodingRequirementsSourceRef(projectId: string, ref: { type: string; id: string }) {
    switch (ref.type) {
      case "document":
        return this.ensureProjectIds("document", projectId, [ref.id], "Invalid coding requirements source reference");
      case "document_section":
        return this.ensureProjectIds("documentSection", projectId, [ref.id], "Invalid coding requirements source reference");
      case "brain_node":
        return this.ensureProjectIds("brainNode", projectId, [ref.id], "Invalid coding requirements source reference");
      case "project_context":
        return this.ensureProjectIds("projectContextEntry", projectId, [ref.id], "Invalid coding requirements source reference", { status: "active" });
      case "project_responsibility":
        return this.ensureProjectIds("projectResponsibility", projectId, [ref.id], "Invalid coding requirements source reference");
      case "project_diagram":
        return this.ensureProjectIds("projectDiagram", projectId, [ref.id], "Invalid coding requirements source reference", { status: "active" });
      case "artifact_version":
        return this.ensureProjectIds("artifactVersion", projectId, [ref.id], "Invalid coding requirements source reference");
      default:
        throw new AppError(422, "Invalid coding requirements source reference", "invalid_socrates_action_reference");
    }
  }

  private async ensureProjectIds(
    model: "document" | "documentSection" | "brainNode" | "projectContextEntry" | "projectResponsibility" | "projectDiagram" | "artifactVersion",
    projectId: string,
    ids: string[],
    message: string,
    extraWhere: Record<string, unknown> = {}
  ) {
    if (ids.length === 0) return;
    const uniqueIds = [...new Set(ids)];
    const count = await (this.prisma[model] as unknown as {
      count(args: { where: Record<string, unknown> }): Promise<number>;
    }).count({ where: { projectId, id: { in: uniqueIds }, ...extraWhere } });
    if (count !== uniqueIds.length) {
      throw new AppError(422, message, "invalid_socrates_action_reference");
    }
  }

  private async invalidateSuggestions(projectId: string, sessionId: string | null) {
    await this.prisma.socratesSuggestion.deleteMany({
      where: sessionId ? { sessionId } : { session: { projectId } }
    }).catch(() => undefined);
  }

  private async refreshDashboard(projectId: string, reason: string) {
    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, reason).catch(() => undefined);
  }

  private async audit(row: SocratesAction, actorUserId: string, eventType: string, payload: unknown) {
    await this.auditService.record({
      orgId: row.orgId,
      projectId: row.projectId,
      actorUserId,
      eventType,
      entityType: "socrates_action",
      entityId: row.id,
      payload
    });
  }

  private toStoredResult(result: ActionResult): StoredActionResult {
    return {
      entityType: result.entityType,
      entityId: result.entityId ?? null,
      openTargets: this.sanitizeOpenTargets(result.openTargets ?? []),
      summary: {
        hasDomainResult: result.data != null
      }
    };
  }

  private sanitizeOpenTargets(openTargets: unknown[]) {
    return openTargets.slice(0, 10).map((target) => JSON.parse(JSON.stringify(target))) as unknown[];
  }

  private auditResult(result: StoredActionResult) {
    return {
      entityType: result.entityType,
      entityId: result.entityId ?? null,
      openTargetCount: result.openTargets.length
    };
  }

  private baseAuditPayload(row: SocratesAction, actorUserId: string) {
    return {
      actionId: row.id,
      actionType: row.actionType,
      label: row.label,
      projectId: row.projectId,
      sessionId: row.sessionId,
      proposedByMessageId: row.proposedByMessageId,
      actorUserId,
      status: row.status
    };
  }

  private toDto(row: SocratesAction) {
    const stored = row.resultJson as Record<string, unknown> | null;
    const failure = row.status === "failed" ? actionFailure(stored?.errorCode) : null;
    const result: Record<string, unknown> | null = failure
      ? { errorCode: failure.errorCode }
      : row.status === "applied" ? stored : null;
    return {
      id: row.id,
      projectId: row.projectId,
      sessionId: row.sessionId,
      proposedByMessageId: row.proposedByMessageId,
      actionType: row.actionType,
      label: row.label,
      payload: withoutLineage(row.payloadJson),
      status: row.status,
      result,
      failureReason: row.status === "rejected" ? row.failureReason : failure?.message ?? null,
      createdByUserId: row.createdByUserId,
      appliedByUserId: row.appliedByUserId,
      rejectedByUserId: row.rejectedByUserId,
      createdAt: row.createdAt.toISOString(),
      appliedAt: row.appliedAt?.toISOString() ?? null,
      rejectedAt: row.rejectedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
      openTargets: Array.isArray(result?.openTargets) ? result.openTargets : []
    };
  }
}

// Older failures can contain provider response bodies in both diagnostic
// fields. Reconstruct the outgoing state from an exact application code.
const actionFailures = new Map([
  ["bad_assignee", "Bad assignee"],
  ["invalid_socrates_action_payload", "Review the action details and create a new request."],
  ["invalid_socrates_action_reference", "A referenced item is unavailable. Review the action and create a new request."],
  ["socrates_action_diagram_not_persisted", "The diagram could not be saved."],
  ["source_access_changed", "Source access changed. Review the source before creating a new request."],
  ["ai_request_budget_exceeded", "The AI request exceeds the available budget."],
  ["ai_not_configured", "Configure AI before creating a new request."],
  ["socrates_action_apply_failed", "The action could not be applied. Review the request and try again."]
]);

function actionFailure(value: unknown) {
  const errorCode = typeof value === "string" && actionFailures.has(value) ? value : "socrates_action_apply_failed";
  return { errorCode, message: actionFailures.get(errorCode)! };
}
