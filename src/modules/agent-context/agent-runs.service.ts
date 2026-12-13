import { authorizeLineage, readLineage, sealLineage, unavailableEvidence } from "../../lib/retrieval/lineage.js";
import { claimsApproval, provenRunApprovals, runApprovalDigest } from "./run-approval.js";
import { observeAgentRead, publicAgentMetadata } from "./replay.js";
import { agentMessageProviders } from "./source-selection.js";
import type { AppEnv } from "../../config/env.js";
import { lineageDigest, runIdentity, selectedDigest } from "../../lib/retrieval/lineage-digest.js";
import { lockDecisionAuthority, lockInternalProjectActor } from "../changes/decision-authority.js";
import { createHash } from "node:crypto";
import type { AgentRun, AgentRunReviewResult, AgentRunStatus, Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";
import { redactAgentContextText } from "./citations.js";
import type {
  CreateAgentRunInput,
  ListAgentRunsQuery,
  ReviewAgentRunInput,
  UpdateAgentRunInput,
  UpdateAgentRunStatusInput
} from "./schemas.js";

type RunCommand =
  | { kind: "edit"; input: UpdateAgentRunInput }
  | { kind: "status"; input: UpdateAgentRunStatusInput }
  | { kind: "review"; input: ReviewAgentRunInput }
  | { kind: "archive" }
  | { kind: "delete" };

function changedRun() {
  return new AppError(409, "The run changed. Reopen it and verify the current evidence.", "agent_run_changed");
}

const terminalReviewStatusByResult: Record<Exclude<AgentRunReviewResult, "unreviewed">, AgentRunStatus> = {
  accepted: "accepted",
  rejected: "rejected",
  needs_follow_up: "needs_follow_up",
  failed: "failed"
};

type RunTextFields = Pick<
  CreateAgentRunInput,
  "taskDescription" | "promptSent" | "outputSummary" | "fullOutput" | "implementationNotes"
>;

type NormalizedAgentRunInput = {
  text: Record<keyof RunTextFields, string | null>;
  filesChanged: string[];
  modulesTouched: string[];
  testsRun: string[];
  docsUpdated: string[];
  risksFound: string[];
  followUpQuestions: string[];
  productBrainImplications: string[];
  limitations: string[];
  warnings: string[];
};

export class AgentRunMemoryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly env?: Pick<AppEnv, "MVP_ENABLED_COMMUNICATION_PROVIDERS">
  ) {}

  async createRun(projectId: string, actorUserId: string, input: CreateAgentRunInput, tx?: Prisma.TransactionClient) {
    if (tx) {
      // MCP owns the transaction and its token validation at commit.
      if (!(await authorizeLineage(tx, projectId, actorUserId, [[{ kind: "project", id: projectId }]]))[0]) throw unavailableEvidence();
      const run = await this.insertRun(projectId, actorUserId, input, tx);
      await this.assertReadableRun(projectId, actorUserId, run, tx);
      return this.toDto(run);
    }
    const member = await this.ensureAccess(projectId, actorUserId);
    return this.prisma.$transaction(async db => {
      const run = await this.insertRun(projectId, actorUserId, input, db);
      const grant = await lockInternalProjectActor(db, projectId, run.orgId, actorUserId);
      if (grant.id !== member.id || grant.projectRole !== member.projectRole) throw unavailableEvidence();
      await this.assertReadableRun(projectId, actorUserId, run, db);
      return this.toDto(run);
    }, { isolationLevel: "ReadCommitted" });
  }

  private async insertRun(projectId: string, actorUserId: string, input: CreateAgentRunInput, db: Prisma.TransactionClient) {
    const project = await this.loadProject(projectId, db);
    const contextPack = input.contextPackId ? await this.loadContextPack(projectId, input.contextPackId, actorUserId, db) : null;
    const normalized = this.normalizeInput(input, contextPack?.generatedAt ?? null);
    const run = await db.agentRun.create({
      data: {
        orgId: project.orgId,
        projectId,
        contextPackId: input.contextPackId ?? null,
        contextPackGeneratedAt: contextPack?.generatedAt ?? null,
        exportRefJson: contextPack ? { ...input.exportReference, __lineage: contextPack.lineage } : input.exportReference,
        exportFormat: input.exportFormat ?? input.exportReference?.format ?? null,
        createdByUserId: actorUserId,
        updatedByUserId: actorUserId,
        targetAgentJson: input.targetAgent ? (input.targetAgent as Prisma.InputJsonValue) : undefined,
        provider: input.provider ?? input.targetAgent?.kind ?? null,
        agentLabel: input.agentLabel ?? input.targetAgent?.name ?? null,
        taskTitle: input.taskTitle,
        taskType: input.taskType,
        taskDescription: normalized.text.taskDescription,
        promptSource: input.promptSource ?? "manually_pasted",
        promptSent: normalized.text.promptSent,
        promptHash: normalized.text.promptSent ? hashText(normalized.text.promptSent) : null,
        status: input.status ?? (input.contextPackId ? "context_generated" : "planned"),
        outputSummary: normalized.text.outputSummary,
        fullOutput: normalized.text.fullOutput,
        implementationNotes: normalized.text.implementationNotes,
        branchName: input.branchName ?? null,
        commitSha: input.commitSha ?? null,
        prUrl: input.prUrl ?? null,
        filesChangedJson: normalized.filesChanged as Prisma.InputJsonValue,
        modulesTouchedJson: normalized.modulesTouched as Prisma.InputJsonValue,
        testsRunJson: normalized.testsRun as Prisma.InputJsonValue,
        testStatus: input.testStatus ?? null,
        docsUpdatedJson: normalized.docsUpdated as Prisma.InputJsonValue,
        risksFoundJson: normalized.risksFound as Prisma.InputJsonValue,
        followUpQuestionsJson: normalized.followUpQuestions as Prisma.InputJsonValue,
        possibleProductBrainImplications: input.possibleProductBrainImplications ?? false,
        productBrainImplicationsJson: normalized.productBrainImplications as Prisma.InputJsonValue,
        limitationsJson: normalized.limitations as Prisma.InputJsonValue,
        warningsJson: normalized.warnings as Prisma.InputJsonValue,
        visibility: input.visibility ?? "internal",
        indexedForSocrates: true,
        indexedAt: new Date(),
        retrievalSummary: buildRetrievalSummary(input, normalized),
        citationJson: { type: "agent_run", id: "pending", label: input.taskTitle },
        openTargetJson: { targetType: "agent_run", targetRef: { agentRunId: "pending" } }
      }
    });
    const updated = await db.agentRun.update({
      where: { id: run.id },
      data: {
        citationJson: { type: "agent_run", id: run.id, label: run.taskTitle },
        openTargetJson: { targetType: "agent_run", targetRef: { agentRunId: run.id } }
      }
    });
    await this.audit(project.orgId, projectId, actorUserId, "agent_run_created", updated, {
      contextPackId: updated.contextPackId,
      status: updated.status,
      warningCount: toStringArray(updated.warningsJson).length
    }, db);
    return updated;
  }

  async listRuns(projectId: string, actorUserId: string, query: ListAgentRunsQuery, mode: "inspect" | "current" = "inspect") {
    const { project: { orgId } } = await this.ensureAccess(projectId, actorUserId);
    const page = query.page;
    const pageSize = query.pageSize;
    const where: Prisma.AgentRunWhereInput = {
      projectId, orgId, deletedAt: null, NOT: { status: "deleted" },
      ...(mode === "current" ? { archivedAt: null, visibility: "internal", AND: { status: { not: "archived" } } } as const : {}),
      ...(query.status ? { status: query.status as AgentRunStatus } : {}),
      ...(query.provider ? { provider: query.provider } : {}),
      ...(query.taskType ? { taskType: query.taskType } : {}),
      ...(query.contextPackId ? { contextPackId: query.contextPackId } : {}),
      ...(query.createdByUserId ? { createdByUserId: query.createdByUserId } : {}),
      ...(query.reviewState ? { humanReviewResult: query.reviewState as AgentRunReviewResult } : {}),
      ...(query.needsFollowUp ? { status: "needs_follow_up" } : {}),
      ...(query.branchName ? { branchName: query.branchName } : {}),
      ...(query.hasPrUrl === true ? { prUrl: { not: null } } : {}),
      ...(query.hasPrUrl === false ? { prUrl: null } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } } : {})
    };
    const orderBy = [{ updatedAt: "desc" }, { id: "asc" }] satisfies Prisma.AgentRunOrderByWithRelationInput[];
    const candidates = await this.prisma.agentRun.findMany({
      where, select: { id: true, contextPackId: true, exportRefJson: true, status: true, humanReviewResult: true, unverifiedClaims: true }, orderBy
    });
    const readable = await this.readableRuns(projectId, actorUserId, candidates);
    const onlyVerified = mode === "current" || query.status === "accepted" || query.reviewState === "accepted";
    const visible = onlyVerified ? await this.currentRuns(orgId, projectId, readable) : readable;
    const totalCount = visible.length;
    const ids = visible.slice((page - 1) * pageSize, page * pageSize).map(row => row.id);
    const rows = ids.length ? await this.prisma.agentRun.findMany({
      where: { ...where, id: { in: ids } }, orderBy, take: pageSize
    }) : [];
    const hydrated = await this.readableRuns(projectId, actorUserId, rows);
    const verified = new Set(await provenRunApprovals(this.prisma, orgId, projectId, hydrated));
    if (hydrated.length !== ids.length || hydrated.some((row, i) => row.id !== ids[i] ||
        (onlyVerified && claimsApproval(row) && !verified.has(row)))) {
      throw unavailableEvidence();
    }
    return observeAgentRead({
      items: hydrated.map((run) => this.toListDto(run, verified.has(run))),
      meta: { page, pageSize, totalCount, totalPages: Math.max(1, Math.ceil(totalCount / pageSize)) }
    }, "agent_run", hydrated, visible);
  }

  async getRun(projectId: string, runId: string, actorUserId: string) {
    const { project: { orgId } } = await this.ensureAccess(projectId, actorUserId);
    const run = await this.loadRun(projectId, runId, actorUserId, orgId);
    const approved = await provenRunApprovals(this.prisma, orgId, projectId, [run]);
    return observeAgentRead(this.toDto(run, approved.length === 1), "agent_run", [run]);
  }

  async updateRun(projectId: string, runId: string, actorUserId: string, input: UpdateAgentRunInput) {
    return this.toDto(await this.mutateRun(projectId, runId, actorUserId, { kind: "edit", input }));
  }

  async updateStatus(projectId: string, runId: string, actorUserId: string, input: UpdateAgentRunStatusInput) {
    return this.toDto(await this.mutateRun(projectId, runId, actorUserId, { kind: "status", input }));
  }

  async reviewRun(projectId: string, runId: string, actorUserId: string, input: ReviewAgentRunInput) {
    // An accepted transition and its digest receipt commit together.
    return this.toDto(await this.mutateRun(projectId, runId, actorUserId, { kind: "review", input }), input.reviewResult === "accepted");
  }

  async archiveRun(projectId: string, runId: string, actorUserId: string) {
    return this.toDto(await this.mutateRun(projectId, runId, actorUserId, { kind: "archive" }));
  }

  async deleteRun(projectId: string, runId: string, actorUserId: string) {
    const updated = await this.mutateRun(projectId, runId, actorUserId, { kind: "delete" });
    return { ok: true, deletedId: updated.id, status: updated.status, deletedAt: updated.deletedAt?.toISOString() ?? null };
  }

  private async mutateRun(projectId: string, runId: string, actorUserId: string, command: RunCommand) {
    const member = command.kind === "review"
      ? (await this.projectService.ensureProjectTruthApprover(projectId, actorUserId)).member
      : await this.ensureAccess(projectId, actorUserId);
    const before = await this.loadRun(projectId, runId, actorUserId, member.project.orgId);
    const owner = before.createdByUserId === actorUserId;
    if (command.kind === "review" && owner) {
      throw new AppError(409, "Agent-run authors cannot approve their own evidence", "agent_run_self_review_forbidden");
    }
    if (!owner && command.kind !== "review" &&
        !((command.kind === "archive" || command.kind === "delete") && member.projectRole === "manager")) {
      throw new AppError(403, "Only the run owner can edit implementation evidence", "agent_run_owner_required");
    }

    // The digest covers the entire row, including redacted fields, the exact
    // pack and raw test output. A timestamp cannot distinguish same-clock edits.
    const originalDigest = lineageDigest(before);
    if (command.kind === "review" && command.input.reviewedDigest !== originalDigest) throw changedRun();
    const { orgId } = before;
    return this.prisma.$transaction(async tx => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM agent_runs WHERE id = ${runId}::uuid AND project_id = ${projectId}::uuid
          AND org_id = ${orgId}::uuid AND deleted_at IS NULL FOR UPDATE`;
      if (!locked) throw changedRun();
      // A fresh statement sees the winner of every preceding row lock wait.
      const current = await tx.agentRun.findFirst({ where: { id: runId, projectId, orgId, deletedAt: null } });
      if (!current || current.status === "deleted" || lineageDigest(current) !== originalDigest ||
          (command.kind !== "delete" && (current.archivedAt || current.status === "archived"))) throw changedRun();
      await this.assertReadableRun(projectId, actorUserId, current, tx);
      const { data, eventType } = await this.commandData(tx, current, actorUserId, command);
      const updated = await tx.agentRun.update({ where: { id: runId }, data: { ...data, updatedByUserId: actorUserId } });
      await this.audit(orgId, projectId, actorUserId, eventType, updated, {
        previousStatus: current.status,
        newStatus: updated.status,
        resultDigest: selectedDigest(updated, runIdentity),
        ...(command.kind === "review" ? { reviewResult: command.input.reviewResult, reviewedDigest: originalDigest,
          ...(command.input.reviewResult === "accepted" ? { approvalDigest: runApprovalDigest(originalDigest, updated) } : {})
        } : {}),
        ...(command.kind === "status" ? { reviewResult: null } : {}),
        ...(command.kind === "archive" || command.kind === "delete" ? { runId } : {}),
        ...(command.kind === "delete" ? { softDeleted: true } : {})
      }, tx);

      // Only local, reversible writes precede this check. A logout, loss of
      // delegation or replacement grant during a slow audit must win. Pin the
      // matching actor until commit, then re-read the transitive source graph.
      const grant = command.kind === "review"
        ? (await lockDecisionAuthority(tx, projectId, orgId, actorUserId)).authorization
        : await lockInternalProjectActor(tx, projectId, orgId, actorUserId);
      if (grant.id !== member.id || grant.projectRole !== member.projectRole) throw unavailableEvidence();
      await this.assertReadableRun(projectId, actorUserId, updated, tx);
      return updated;
    }, { isolationLevel: "ReadCommitted" });
  }

  private async commandData(tx: Prisma.TransactionClient, current: AgentRun, actorUserId: string, command: RunCommand):
    Promise<{ eventType: string; data: Prisma.AgentRunUpdateInput }> {
    if (command.kind === "delete") return { eventType: "agent_run_deleted", data: { status: "deleted", deletedAt: new Date() } };
    if (command.kind === "archive") return { eventType: "agent_run_archived", data: { status: "archived", archivedAt: new Date() } };
    if (current.humanReviewResult !== "unreviewed" || current.reviewedAt || current.reviewedByUserId ||
        !current.requiresHumanReview || !current.unverifiedClaims ||
        ["accepted", "rejected", "human_reviewed", "needs_follow_up"].includes(current.status)) {
      if (command.kind === "review") throw new AppError(409, "Agent run has already been reviewed", "agent_run_already_reviewed");
      throw new AppError(409, "Reviewed agent-run evidence is immutable", "agent_run_reviewed_immutable");
    }
    if (command.kind === "edit") {
      return { eventType: "agent_run_updated", data: await this.editData(tx, current, actorUserId, command.input) };
    }
    if (command.kind === "status") {
      const { status, note } = command.input;
      return { eventType: "agent_run_status_changed", data: {
        status,
        ...(note ? { warningsJson: mergeWarnings(current.warningsJson, [`Status note: ${redactAgentContextText(note)}`]) } : {})
      } };
    }
    const { reviewResult, humanReviewNotes, possibleProductBrainImplications, productBrainImplications } = command.input;
    if (reviewResult === "accepted" && current.status !== "completed") {
      throw new AppError(409, "Complete the run before accepting it.", "agent_run_not_completed");
    }
    return { eventType: `agent_run_${reviewResult}`, data: {
      status: terminalReviewStatusByResult[reviewResult],
      humanReviewResult: reviewResult,
      humanReviewNotes: humanReviewNotes ? redactAgentContextText(humanReviewNotes) : null,
      possibleProductBrainImplications: possibleProductBrainImplications ?? current.possibleProductBrainImplications,
      ...(productBrainImplications ? { productBrainImplicationsJson: sanitizeStringArray(productBrainImplications).values } : {}),
      reviewedByUserId: actorUserId,
      reviewedAt: new Date(),
      requiresHumanReview: false,
      unverifiedClaims: reviewResult !== "accepted"
    } };
  }

  private async editData(tx: Prisma.TransactionClient, existing: AgentRun, actorUserId: string,
    input: UpdateAgentRunInput): Promise<Prisma.AgentRunUpdateInput> {
    if (input.contextPackId && existing.contextPackId && input.contextPackId !== existing.contextPackId) {
      throw new AppError(409, "Create a separate run for a different source pack.", "agent_run_pack_immutable");
    }
    const nextContextPack = input.contextPackId && !existing.contextPackId
      ? await this.loadContextPack(existing.projectId, input.contextPackId, actorUserId, tx) : null;
    const existingMetadata = publicAgentMetadata(existing.exportRefJson);
    const exportFields = input.exportReference ?? (existingMetadata && typeof existingMetadata === "object" ? existingMetadata : {});
    const lineage = nextContextPack?.lineage ?? (existing.contextPackId ? {v: 1, refs: readLineage(existing.exportRefJson)} : null);
    const normalized = this.normalizeInput(
      { ...dtoToInput(existing), ...input } as CreateAgentRunInput,
      nextContextPack?.generatedAt ?? existing.contextPackGeneratedAt
    );
    return {
      ...(nextContextPack ? { contextPackId: nextContextPack.id, contextPackGeneratedAt: nextContextPack.generatedAt } : {}),
      ...(nextContextPack || input.exportReference !== undefined
        ? { exportRefJson: { ...exportFields, ...(lineage ? { __lineage: lineage } : {}) } as Prisma.InputJsonValue } : {}),
      ...(input.exportFormat !== undefined ? { exportFormat: input.exportFormat } : {}),
      ...(input.targetAgent !== undefined ? { targetAgentJson: input.targetAgent as Prisma.InputJsonValue } : {}),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.agentLabel !== undefined ? { agentLabel: input.agentLabel } : {}),
      ...(input.taskTitle !== undefined ? { taskTitle: input.taskTitle,
        citationJson: { type: "agent_run", id: existing.id, label: input.taskTitle } } : {}),
      ...(input.taskType !== undefined ? { taskType: input.taskType } : {}),
      ...(input.taskDescription !== undefined ? { taskDescription: normalized.text.taskDescription } : {}),
      ...(input.promptSource !== undefined ? { promptSource: input.promptSource } : {}),
      ...(input.promptSent !== undefined ? { promptSent: normalized.text.promptSent, promptHash: normalized.text.promptSent ? hashText(normalized.text.promptSent) : null } : {}),
      ...(input.outputSummary !== undefined ? { outputSummary: normalized.text.outputSummary } : {}),
      ...(input.fullOutput !== undefined ? { fullOutput: normalized.text.fullOutput } : {}),
      ...(input.implementationNotes !== undefined ? { implementationNotes: normalized.text.implementationNotes } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      ...(input.prUrl !== undefined ? { prUrl: input.prUrl } : {}),
      ...(input.filesChanged !== undefined ? { filesChangedJson: normalized.filesChanged as Prisma.InputJsonValue } : {}),
      ...(input.modulesTouched !== undefined ? { modulesTouchedJson: normalized.modulesTouched as Prisma.InputJsonValue } : {}),
      ...(input.testsRun !== undefined ? { testsRunJson: normalized.testsRun as Prisma.InputJsonValue } : {}),
      ...(input.testStatus !== undefined ? { testStatus: input.testStatus } : {}),
      ...(input.docsUpdated !== undefined ? { docsUpdatedJson: normalized.docsUpdated as Prisma.InputJsonValue } : {}),
      ...(input.risksFound !== undefined ? { risksFoundJson: normalized.risksFound as Prisma.InputJsonValue } : {}),
      ...(input.followUpQuestions !== undefined ? { followUpQuestionsJson: normalized.followUpQuestions as Prisma.InputJsonValue } : {}),
      ...(input.possibleProductBrainImplications !== undefined ? { possibleProductBrainImplications: input.possibleProductBrainImplications } : {}),
      ...(input.productBrainImplications !== undefined ? { productBrainImplicationsJson: normalized.productBrainImplications as Prisma.InputJsonValue } : {}),
      ...(input.limitations !== undefined ? { limitationsJson: normalized.limitations as Prisma.InputJsonValue } : {}),
      warningsJson: mergeWarnings(existing.warningsJson, normalized.warnings),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      retrievalSummary: buildRetrievalSummary({ ...dtoToInput(existing), ...input } as CreateAgentRunInput, normalized)
    };
  }

  // Full records include private output. Read them only in bounded batches
  // for the rows that actually claim approval, never in a list response.
  private async currentRuns<T extends Pick<AgentRun, "id" | "status" | "humanReviewResult" | "unverifiedClaims">>(
    orgId: string, projectId: string, rows: T[]
  ) {
    const ids = rows.filter(claimsApproval).map(row => row.id);
    const approved = new Set<string>();
    for (let i = 0; i < ids.length; i += 64) {
      const runs = await this.prisma.agentRun.findMany({ where: { orgId, projectId, id: { in: ids.slice(i, i + 64) } } });
      for (const run of await provenRunApprovals(this.prisma, orgId, projectId, runs)) approved.add(run.id);
    }
    return rows.filter(row => !claimsApproval(row) || approved.has(row.id));
  }

  async getProjectAgentRunSummary(projectId: string, actorUserId: string) {
    const { project: { orgId } } = await this.ensureAccess(projectId, actorUserId);
    const rows = await this.prisma.agentRun.findMany({
      where: { projectId, orgId, deletedAt: null, archivedAt: null, status: { notIn: ["deleted", "archived"] } },
      select: { id: true, contextPackId: true, exportRefJson: true, status: true, requiresHumanReview: true, humanReviewResult: true, unverifiedClaims: true },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }]
    });
    const visible = await this.currentRuns(orgId, projectId, await this.readableRuns(projectId, actorUserId, rows));
    const needingReview = visible.filter(row => row.requiresHumanReview &&
      ["completed", "human_reviewed", "needs_follow_up"].includes(row.status)).length;
    const needingFollowUp = visible.filter(row => row.status === "needs_follow_up").length;
    const acceptedCount = visible.filter(row => row.status === "accepted").length;
    const rejectedCount = visible.filter(row => row.status === "rejected").length;
    const candidates = await this.prisma.agentRun.findMany({
      where: { projectId, orgId, deletedAt: null, archivedAt: null, id: { in: visible.slice(0, 5).map(row => row.id) }, status: { notIn: ["deleted", "archived"] } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }], take: 5
    });
    const recent = await this.readableRuns(projectId, actorUserId, candidates);
    const approved = new Set(await provenRunApprovals(this.prisma, orgId, projectId, recent));
    return {
      recent: recent.map((run) => this.toListDto(run, approved.has(run))),
      needingReview,
      needingFollowUp,
      acceptedCount,
      rejectedCount,
      latestByProvider: Object.values(
        recent.reduce<Record<string, ReturnType<AgentRunMemoryService["toListDto"]>>>((accumulator, run) => {
          const provider = run.provider ?? "unknown";
          accumulator[provider] ??= this.toListDto(run, approved.has(run));
          return accumulator;
        }, {})
      ),
      quickLink: `/projects/${projectId}/agent-runs`
    };
  }

  private async ensureAccess(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    if (member.projectRole === "client") {
      throw new AppError(403, "Client users cannot access internal Agent Runs", "client_agent_run_access_forbidden");
    }
    return member;
  }

  private async loadProject(projectId: string, db: Prisma.TransactionClient = this.prisma) {
    const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true, orgId: true } });
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    return project;
  }

  private async loadContextPack(projectId: string, contextPackId: string, actor: string, db: Prisma.TransactionClient = this.prisma) {
    const pack = await db.agentContextPack.findFirst({
      where: { id: contextPackId, projectId, status: "active", visibility: "internal", deletedAt: null },
      select: { id: true, generatedAt: true, title: true }
    });
    if (!pack) throw new AppError(404, "Agent Context Pack not found for this project", "agent_run_context_pack_not_found");
    const lineage = await sealLineage(db, projectId, actor, [{kind: "agent_pack", id: pack.id}],
      agentMessageProviders(this.env?.MVP_ENABLED_COMMUNICATION_PROVIDERS));
    return { ...pack, lineage };
  }

  private async readableRuns<T extends Pick<AgentRun, "contextPackId" | "exportRefJson">>(projectId: string, actor: string, rows: T[], db: Prisma.TransactionClient = this.prisma) {
    const permitted = await authorizeLineage(db, projectId, actor, rows.map(run => {
      if (!run.contextPackId) return [];
      const refs = readLineage(run.exportRefJson);
      return refs?.some(ref => ref.kind === "agent_pack" && ref.id === run.contextPackId && ref.hash) ? refs : null;
    }), agentMessageProviders(this.env?.MVP_ENABLED_COMMUNICATION_PROVIDERS));
    return rows.filter((_, index) => permitted[index]);
  }

  private async assertReadableRun(projectId: string, actor: string, run: AgentRun, db: Prisma.TransactionClient = this.prisma) {
    if (!(await this.readableRuns(projectId, actor, [run], db)).length) throw unavailableEvidence();
  }

  private async loadRun(projectId: string, runId: string, actor: string, orgId: string) {
    const run = await this.prisma.agentRun.findFirst({ where: { id: runId, projectId, orgId, deletedAt: null, status: { not: "deleted" } } });
    if (!run) throw new AppError(404, "Agent run not found", "agent_run_not_found");
    await this.assertReadableRun(projectId, actor, run);
    return run;
  }

  private normalizeInput(input: CreateAgentRunInput, contextPackGeneratedAt: Date | null): NormalizedAgentRunInput {
    const warnings = [...(input.warnings ?? [])];
    const text = sanitizeTextFields(input, warnings);
    const filesChanged = sanitizeStringArray(input.filesChanged ?? []);
    const modulesTouched = sanitizeStringArray(input.modulesTouched ?? []);
    const testsRun = sanitizeStringArray(input.testsRun ?? []);
    const docsUpdated = sanitizeStringArray(input.docsUpdated ?? []);
    const risksFound = sanitizeStringArray(input.risksFound ?? []);
    const followUpQuestions = sanitizeStringArray(input.followUpQuestions ?? []);
    const productBrainImplications = sanitizeStringArray(input.productBrainImplications ?? []);
    for (const item of [filesChanged, modulesTouched, testsRun, docsUpdated, risksFound, followUpQuestions, productBrainImplications]) {
      warnings.push(...item.warnings);
    }
    if (input.promptSource === "export" && !input.exportReference) {
      warnings.push("Export reference is metadata-only because Step 2 exports are stateless in this branch.");
    }
    if (!contextPackGeneratedAt && input.contextPackId) {
      warnings.push("Linked context pack timestamp was unavailable.");
    }
    return {
      text,
      filesChanged: filesChanged.values,
      modulesTouched: modulesTouched.values,
      testsRun: testsRun.values,
      docsUpdated: docsUpdated.values,
      risksFound: risksFound.values,
      followUpQuestions: followUpQuestions.values,
      productBrainImplications: productBrainImplications.values,
      limitations: [...(input.limitations ?? []), "Agent runs are implementation evidence, not accepted Product Brain truth."],
      warnings: unique(warnings)
    };
  }

  private toDto(run: AgentRun, approved = false) {
    return {
      id: run.id,
      reviewDigest: lineageDigest(run),
      projectId: run.projectId,
      orgId: run.orgId,
      contextPackId: run.contextPackId,
      contextPackGeneratedAt: run.contextPackGeneratedAt?.toISOString() ?? null,
      exportReference: publicAgentMetadata(run.exportRefJson),
      exportFormat: run.exportFormat,
      targetAgent: run.targetAgentJson,
      provider: run.provider,
      agentLabel: run.agentLabel,
      taskTitle: run.taskTitle,
      taskType: run.taskType,
      taskDescription: run.taskDescription,
      promptSource: run.promptSource,
      visibility: run.visibility,
      promptSent: run.visibility === "redacted" ? null : run.promptSent,
      promptHash: run.visibility === "redacted" ? null : run.promptHash,
      ...runReviewDisplay(run, approved),
      outputSummary: run.outputSummary,
      fullOutput: run.visibility === "redacted" ? null : run.fullOutput,
      implementationNotes: run.implementationNotes,
      branchName: run.branchName,
      commitSha: run.commitSha,
      prUrl: run.prUrl,
      filesChanged: run.filesChangedJson,
      modulesTouched: run.modulesTouchedJson,
      testsRun: run.testsRunJson,
      testStatus: run.testStatus,
      docsUpdated: run.docsUpdatedJson,
      risksFound: run.risksFoundJson,
      followUpQuestions: run.followUpQuestionsJson,
      possibleProductBrainImplications: run.possibleProductBrainImplications,
      productBrainImplications: run.productBrainImplicationsJson,
      humanReviewNotes: run.humanReviewNotes,
      limitations: run.limitationsJson,
      warnings: run.warningsJson,
      indexedForSocrates: run.indexedForSocrates,
      indexedAt: run.indexedAt?.toISOString() ?? null,
      retrievalSummary: run.retrievalSummary,
      citation: run.citationJson,
      openTarget: run.openTargetJson,
      createdByUserId: run.createdByUserId,
      updatedByUserId: run.updatedByUserId,
      reviewedByUserId: run.reviewedByUserId,
      reviewedAt: run.reviewedAt?.toISOString() ?? null,
      archivedAt: run.archivedAt?.toISOString() ?? null,
      deletedAt: run.deletedAt?.toISOString() ?? null,
      createdAt: run.createdAt.toISOString(),
      updatedAt: run.updatedAt.toISOString()
    };
  }

  private toListDto(run: AgentRun, approved: boolean) {
    return {
      id: run.id,
      contextPackId: run.contextPackId,
      provider: run.provider,
      agentLabel: run.agentLabel,
      taskTitle: run.taskTitle,
      taskType: run.taskType,
      ...runReviewDisplay(run, approved),
      branchName: run.branchName,
      commitSha: run.commitSha,
      prUrl: run.prUrl,
      testStatus: run.testStatus,
      needsFollowUp: run.status === "needs_follow_up",
      possibleProductBrainImplications: run.possibleProductBrainImplications,
      outputSummary: run.outputSummary,
      warningSummary: toStringArray(run.warningsJson).slice(0, 3),
      limitationSummary: toStringArray(run.limitationsJson).slice(0, 3),
      createdByUserId: run.createdByUserId,
      reviewedByUserId: run.reviewedByUserId,
      createdAt: run.createdAt.toISOString(),
      updatedAt: run.updatedAt.toISOString(),
      reviewedAt: run.reviewedAt?.toISOString() ?? null
    };
  }

  private async audit(orgId: string, projectId: string, actorUserId: string, eventType: string, run: AgentRun, payload: Record<string, unknown>, tx: Prisma.TransactionClient) {
    const event = {
      orgId,
      projectId,
      actorUserId,
      eventType,
      entityType: "agent_run",
      entityId: run.id,
      payload: { agentRunId: run.id, ...payload }
    };
    await this.auditService.recordWithClient(tx, event);
  }
}

function sanitizeTextFields(input: RunTextFields, warnings: string[]) {
  return {
    taskDescription: sanitizeNullable(input.taskDescription, "task description", warnings),
    promptSent: sanitizeNullable(input.promptSent, "prompt sent", warnings),
    outputSummary: sanitizeNullable(input.outputSummary, "output summary", warnings),
    fullOutput: sanitizeNullable(input.fullOutput, "full output", warnings),
    implementationNotes: sanitizeNullable(input.implementationNotes, "implementation notes", warnings)
  };
}

function sanitizeNullable(value: string | null | undefined, label: string, warnings: string[]) {
  if (!value) return null;
  const redacted = redactAgentContextText(value);
  if (redacted !== value) warnings.push(`Secret-like content was redacted from ${label}.`);
  return redacted;
}

function sanitizeStringArray(values: string[]) {
  const warnings: string[] = [];
  return {
    values: values.map((value) => sanitizeNullable(value, "agent run list field", warnings)).filter((value): value is string => Boolean(value)),
    warnings
  };
}

function buildRetrievalSummary(input: CreateAgentRunInput, normalized: NormalizedAgentRunInput) {
  const parts = [
    input.taskTitle,
    input.provider ?? input.targetAgent?.kind,
    normalized.text.outputSummary,
    normalized.text.implementationNotes,
    ...normalized.filesChanged,
    ...normalized.modulesTouched,
    ...normalized.risksFound,
    ...normalized.followUpQuestions
  ].filter(Boolean);
  return parts.join(" | ").slice(0, 4000);
}

function hashText(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function toStringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function mergeWarnings(existing: unknown, next: string[]) {
  return unique([...toStringArray(existing), ...next]) as Prisma.InputJsonValue;
}

function unique(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}


function dtoToInput(run: AgentRun): Partial<CreateAgentRunInput> {
  return {
    contextPackId: run.contextPackId ?? undefined,
    exportReference: typeof run.exportRefJson === "object" && run.exportRefJson ? run.exportRefJson as any : undefined,
    exportFormat: run.exportFormat as any,
    targetAgent: typeof run.targetAgentJson === "object" && run.targetAgentJson ? run.targetAgentJson as any : undefined,
    provider: run.provider ?? undefined,
    agentLabel: run.agentLabel ?? undefined,
    taskTitle: run.taskTitle,
    taskType: run.taskType,
    taskDescription: run.taskDescription ?? undefined,
    promptSource: run.promptSource,
    promptSent: run.promptSent ?? undefined,
    outputSummary: run.outputSummary ?? undefined,
    fullOutput: run.fullOutput ?? undefined,
    implementationNotes: run.implementationNotes ?? undefined,
    branchName: run.branchName ?? undefined,
    commitSha: run.commitSha ?? undefined,
    prUrl: run.prUrl ?? undefined,
    filesChanged: toStringArray(run.filesChangedJson),
    modulesTouched: toStringArray(run.modulesTouchedJson),
    testsRun: toStringArray(run.testsRunJson),
    testStatus: run.testStatus as any,
    docsUpdated: toStringArray(run.docsUpdatedJson),
    risksFound: toStringArray(run.risksFoundJson),
    followUpQuestions: toStringArray(run.followUpQuestionsJson),
    possibleProductBrainImplications: run.possibleProductBrainImplications,
    productBrainImplications: toStringArray(run.productBrainImplicationsJson),
    limitations: toStringArray(run.limitationsJson),
    warnings: toStringArray(run.warningsJson),
    visibility: run.visibility
  };
}

// Keep the original digest for mutation preconditions. An archived or
// imported record can still be inspected without granting its review credit.
function runReviewDisplay(run: AgentRun, approved: boolean) {
  const unproven = !approved && claimsApproval(run);
  return {
    status: unproven && run.status === "accepted" ? "unverified_review" as const : run.status,
    humanReviewResult: unproven && run.humanReviewResult === "accepted" ? "unreviewed" as const : run.humanReviewResult,
    unverifiedClaims: !approved,
    requiresHumanReview: unproven || run.requiresHumanReview
  };
}
