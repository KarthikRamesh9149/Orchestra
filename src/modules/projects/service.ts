import type { Prisma, PrismaClient, ProjectMember, ProjectRole } from "@prisma/client";
import slugify from "slugify";
import type { AppEnv } from "../../config/env.js";
import { AppError } from "../../app/errors.js";
import { isMvpBetaMode } from "../../lib/beta/policy.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import { normalizeEmail } from "../../lib/auth/email.js";
import { hashToken } from "../../lib/auth/jwt.js";
import {
  requireAuthorizedProjectRole,
  requireAuthorizedTruthApprover,
  type ActiveProjectAuthorization
} from "../../lib/auth/authorization.js";
import type { JobDispatcher } from "../../lib/jobs/types.js";
import {
  canProjectMemberManageTeamContext,
  canProjectMemberMutate,
  canProjectMemberUploadContext,
  canProjectMemberUseSocrates,
  isMvpEqualProjectAccessEnabled
} from "../../lib/mvp/policy.js";
import { toSlug } from "../../lib/utils/slug.js";
import { AuditService } from "../audit/service.js";
import {
  assertTeamAccess, effectiveProjectGrants, listTeamProjects, lockMembershipTarget, matchingGrant,
  protectLastGrant, withMembershipManager, withProjectCreator, type EffectiveProjectGrants, type MailBinding
} from "./membership-authority.js";
import type { AuthEmailService } from "../auth/auth-email.service.js";
import {
  generateProjectInviteLinkToken,
  generateProjectJoinCode,
  getProjectJoinCodePrefix,
  hashProjectJoinCode
} from "./join-codes.js";

const safeProjectMemberUserSelect = {
  id: true,
  email: true,
  displayName: true,
  avatarUrl: true,
  jobTitle: true,
  isActive: true
} as const;

const projectAccessInclude = {
  project: { select: { orgId: true } },
  user: {
    select: {
      organizationMemberships: {
        where: { isActive: true },
        select: { organizationId: true, workspaceRoleDefault: true }
      }
    }
  }
} satisfies Prisma.ProjectMemberInclude;

type ProjectAccessMember = Prisma.ProjectMemberGetPayload<{ include: typeof projectAccessInclude }>;

function normalizeInviteEmail(value: string | null | undefined) {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (!normalized) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new AppError(400, "Invite email must be a valid email address", "invalid_invite_email");
  }
  return normalized;
}

// The project lock serializes this with both issue and redemption. Close
// only this invitee's unused grants, including unredeemed one-time links.
async function retirePendingInvitations(tx: Prisma.TransactionClient, projectId: string, orgId: string,
  invitedEmail: string, actorUserId: string) {
  await tx.projectJoinCode.updateMany({
    where: { projectId, orgId, invitedEmail, revokedAt: null, useCount: 0 },
    data: { revokedAt: new Date(), revokedBy: actorUserId }
  });
}

function revokedApproval(actorUserId: string) {
  return {
    canApproveTruthChanges: false,
    truthApprovalRevokedByUserId: actorUserId,
    truthApprovalRevokedAt: new Date()
  };
}

function roleApprovalChange(existing: ProjectMember, nextRole: ProjectRole, actorUserId: string) {
  // Creation records the manager's automatic authority as a self-grant. It
  // cannot turn into a delegation on demotion. Keep independent delegations.
  const automatic = existing.projectRole === "manager" && nextRole === "dev" &&
    existing.canApproveTruthChanges &&
    (!existing.truthApprovalGrantedByUserId || existing.truthApprovalGrantedByUserId === existing.userId);
  return nextRole === "client" || automatic ? revokedApproval(actorUserId) : {};
}

export class ProjectService {
  private readonly projectAccessRequests = new Map<string, Promise<ProjectAccessMember>>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly auditService: AuditService,
    private readonly jobs: JobDispatcher,
    private readonly env?: AppEnv,
    private readonly authEmailService?: AuthEmailService
  ) {}

  async createProject(input: {
    orgId: string;
    actorUserId: string;
    name: string;
    description?: string | null;
    previewUrl?: string | null;
  }) {
    const project = await withProjectCreator(this.prisma, input.orgId, input.actorUserId, async tx => {
      const slug = await this.generateUniqueProjectSlug(tx, input.orgId, input.name);
      const project = await tx.project.create({
        data: {
          orgId: input.orgId,
          name: input.name,
          slug,
          description: input.description ?? null,
          previewUrl: input.previewUrl ?? null,
          status: "active",
          createdBy: input.actorUserId,
          members: {
            create: {
              userId: input.actorUserId,
              projectRole: "manager",
              isActive: true,
              canApproveTruthChanges: true,
              truthApprovalGrantedByUserId: input.actorUserId,
              truthApprovalGrantedAt: new Date()
            }
          }
        }
      });

      await this.auditService.recordWithClient(tx, {
        orgId: input.orgId,
        projectId: project.id,
        actorUserId: input.actorUserId,
        eventType: "project_created",
        entityType: "project",
        entityId: project.id,
        payload: { name: project.name }
      });
      return project;
    });

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, project.id, "project_created", {
      skip: this.shouldSkipDashboardRefresh()
    });

    return project;
  }

  async listProjects(userId: string, orgId: string) {
    return listTeamProjects(this.prisma, userId, orgId);
  }

  async createJoinCode(
    projectId: string,
    actorUserId: string,
    input?: {
      projectRole?: ProjectRole;
      canApproveTruthChanges?: boolean;
      maxUses?: number;
      expiresAt?: Date;
      invitedEmail?: string | null;
    }
  ) {
    const projectRole = input?.projectRole ?? "dev";
    const canApproveTruthChanges = input?.canApproveTruthChanges ?? false;
    const invitedEmail = normalizeInviteEmail(input?.invitedEmail);
    if (!invitedEmail) {
      throw new AppError(400, "Invite email is required", "invite_email_required");
    }
    if (input?.maxUses !== undefined && input.maxUses !== 1) {
      throw new AppError(400, "Email-bound workspace invites must be single-use", "invite_single_use_required");
    }
    if (projectRole === "client" && canApproveTruthChanges) {
      throw new AppError(403, "Client invitees cannot approve internal truth changes", "client_truth_approval_forbidden");
    }
    const expiresAt = input?.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const maxUses = input?.maxUses ?? 1;
    if (!(expiresAt.getTime() > Date.now())) throw new AppError(400, "Invite has expired", "invite_expired");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = generateProjectJoinCode();
      const linkToken = generateProjectInviteLinkToken();
      let issued = false;
      try {
        const { created, project } = await withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
          const created = await tx.projectJoinCode.create({
            data: {
              projectId,
              orgId: project.orgId,
              codeHash: hashProjectJoinCode(code),
              codePrefix: getProjectJoinCodePrefix(code),
              linkTokenHash: hashToken(linkToken),
              linkTokenExpiresAt: expiresAt,
              // PostgreSQL now() would use the transaction start, before a
              // possible wait for a preceding grant removal on this project.
              createdAt: new Date(),
              projectRole,
              canApproveTruthChanges,
              maxUses,
              useCount: 0,
              expiresAt,
              invitedEmail,
              createdBy: actorUserId
            }
          });

          await this.auditService.recordWithClient(tx, {
            orgId: project.orgId,
            projectId,
            actorUserId,
            eventType: "team_invite_created",
            entityType: "project_join_code",
            entityId: created.id,
            payload: {
              codePrefix: created.codePrefix,
              projectRole: created.projectRole,
              canApproveTruthChanges: created.canApproveTruthChanges ?? canApproveTruthChanges,
              maxUses: created.maxUses,
              expiresAt: created.expiresAt.toISOString(),
              invitedEmail
            }
          });
          return { created, project };
        });

        issued = true;
        const inviteUrl = new URL("/login", this.env?.FRONTEND_BASE_URL ?? this.env?.APP_BASE_URL ?? "http://localhost:3001");
        inviteUrl.searchParams.set("mode", "join");
        inviteUrl.searchParams.set("email", invitedEmail);
        inviteUrl.searchParams.set("invite_token", linkToken);
        let sender: MailBinding | undefined;
        const authorize = (binding: MailBinding) => {
          sender ??= binding;
          return assertTeamAccess(this.prisma, projectId, actorUserId, "manager", created, sender);
        };
        const delivery = this.authEmailService
          ? await this.authEmailService.sendWorkspaceInvite({
            projectId, to: invitedEmail, projectName: project.name, activationCode: code,
            inviteUrl: inviteUrl.toString(), expiresAt, authorize
          })
          : { status: "manual_required" as const, provider: null, from: null, sentAt: null, messageId: null, errorCode: "email_service_unavailable" };
        await withMembershipManager(this.prisma, projectId, actorUserId, async tx => {
          await assertTeamAccess(tx, projectId, actorUserId, "manager", created, sender);
          await tx.projectJoinCode.update({
            where: { id: created.id },
            data: {
              emailDeliveryStatus: delivery.status,
              emailDeliveryProvider: delivery.provider,
              emailSentAt: delivery.sentAt,
              emailDeliveryError: delivery.errorCode
            }
          });
          await this.auditService.recordWithClient(tx, {
            orgId: project.orgId,
            projectId,
            actorUserId,
            eventType: delivery.status === "sent" ? "team_invite_email_sent" : "team_invite_email_not_sent",
            entityType: "project_join_code",
            entityId: created.id,
            payload: { provider: delivery.provider, deliveryStatus: delivery.status, errorCode: delivery.errorCode }
          });
          await assertTeamAccess(tx, projectId, actorUserId, "manager", created, sender);
        });

        // Do not disclose the one-time secret if a grant changed during delivery or commit.
        await assertTeamAccess(this.prisma, projectId, actorUserId, "manager", created, sender);
        return {
          id: created.id,
          projectId: created.projectId,
          code,
          codePrefix: created.codePrefix,
          projectRole: created.projectRole,
          canApproveTruthChanges: created.canApproveTruthChanges ?? canApproveTruthChanges,
          maxUses: created.maxUses,
          useCount: created.useCount,
          expiresAt: created.expiresAt,
          invitedEmail: created.invitedEmail,
          emailDeliveryStatus: delivery.status,
          emailDeliveryProvider: delivery.provider,
          emailSentAt: delivery.sentAt,
          emailDeliveryError: delivery.errorCode,
          revokedAt: created.revokedAt,
          createdAt: created.createdAt
        };
      } catch (error) {
        const maybePrismaError = error as { code?: string };
        if (issued || maybePrismaError.code !== "P2002" || attempt === 4) {
          throw error;
        }
      }
    }

    throw new AppError(500, "Could not generate workspace join code", "join_code_generation_failed");
  }

  async listJoinCodes(projectId: string, actorUserId: string) {
    await this.ensureProjectManager(projectId, actorUserId);
    const codes = await this.prisma.projectJoinCode.findMany({
      where: { projectId },
      select: {
        id: true,
        projectId: true,
        codePrefix: true,
        projectRole: true,
        canApproveTruthChanges: true,
        maxUses: true,
        useCount: true,
        expiresAt: true,
        invitedEmail: true,
        emailDeliveryStatus: true,
        emailDeliveryProvider: true,
        emailSentAt: true,
        emailDeliveryError: true,
        revokedAt: true,
        createdAt: true
      },
      orderBy: { createdAt: "desc" }
    });
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    return codes;
  }

  async revokeJoinCode(projectId: string, codeId: string, actorUserId: string) {
    return withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
      const updated = await tx.projectJoinCode.updateMany({
        where: { id: codeId, projectId, revokedAt: null },
        data: { revokedAt: new Date(), revokedBy: actorUserId }
      });

      if (updated.count !== 1) {
        throw new AppError(404, "Workspace join code not found", "join_code_not_found");
      }

      const code = await tx.projectJoinCode.findFirst({
        where: { id: codeId, projectId },
        select: {
          id: true,
          projectId: true,
          codePrefix: true,
          projectRole: true,
          canApproveTruthChanges: true,
          maxUses: true,
          useCount: true,
          expiresAt: true,
          invitedEmail: true,
          emailDeliveryStatus: true,
          emailDeliveryProvider: true,
          emailSentAt: true,
          emailDeliveryError: true,
          revokedAt: true,
          createdAt: true
        }
      });

      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "team_invite_revoked",
        entityType: "project_join_code",
        entityId: codeId,
        payload: { codePrefix: code?.codePrefix ?? null }
      });

      return code;
    });
  }

  async getProject(projectId: string, userId: string) {
    await this.ensureProjectMemberCanUseSocrates(projectId, userId);
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId }
    });
    await assertTeamAccess(this.prisma, projectId, userId, "internal");
    return project;
  }

  async getProjectSettings(projectId: string, actorUserId: string) {
    await this.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      include: {
        members: {
          where: { isActive: true },
          include: { user: { select: safeProjectMemberUserSelect } },
          orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }]
        }
      }
    });
    const grants = await effectiveProjectGrants(this.prisma, projectId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    return this.toProjectSettingsDto(project, grants);
  }

  async getProjectSettingsBundle(projectId: string, actorUserId: string) {
    await this.ensureProjectManager(projectId, actorUserId);
    const [project, members, joinCodes] = await Promise.all([
      this.prisma.project.findUniqueOrThrow({
        where: { id: projectId }
      }),
      this.prisma.projectMember.findMany({
        where: {
          projectId,
          isActive: true
        },
        include: {
          user: {
            select: safeProjectMemberUserSelect
          },
          responsibilities: {
            where: {
              status: { in: ["open", "in_progress", "blocked"] }
            },
            select: {
              area: true,
              status: true
            }
          }
        },
        orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }]
      }),
      this.prisma.projectJoinCode.findMany({
        where: { projectId },
        select: {
          id: true,
          projectId: true,
          codePrefix: true,
          projectRole: true,
          canApproveTruthChanges: true,
          maxUses: true,
          useCount: true,
          expiresAt: true,
          invitedEmail: true,
          revokedAt: true,
          createdAt: true
        },
        orderBy: { createdAt: "desc" }
      })
    ]);
    const grants = await effectiveProjectGrants(this.prisma, projectId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "manager");
    const memberDtos = members.map((member) => this.toProjectMemberDto(member, grants));

    return {
      settings: this.toProjectSettingsDto({ ...project, members }, grants),
      members: memberDtos,
      joinCodes,
      approvers: memberDtos.filter((member) => member.canApproveTruthChanges)
    };
  }

  async updateProjectSettings(projectId: string, actorUserId: string, input: { name?: string; slug?: string; description?: string | null }) {
    return withMembershipManager(this.prisma, projectId, actorUserId, async tx => {
      const current = await tx.project.findUniqueOrThrow({ where: { id: projectId } });
      const nextSlug = input.slug !== undefined ? normalizeProjectSlug(input.slug) : undefined;
      if (nextSlug && nextSlug !== current.slug) {
        const existing = await tx.project.findFirst({
          where: { orgId: current.orgId, slug: nextSlug, id: { not: projectId } },
          select: { id: true }
        });
        if (existing) {
          throw new AppError(409, "Workspace slug is already in use", "project_slug_conflict");
        }
      }
      const project = await tx.project.update({
        where: { id: projectId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
          ...(input.description !== undefined ? { description: input.description } : {})
        },
        include: {
          members: {
            where: { isActive: true },
            include: { user: { select: safeProjectMemberUserSelect } },
            orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }]
          }
        }
      });
      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: "workspace.settings_updated",
        entityType: "project",
        entityId: projectId,
        payload: { changedFields: Object.keys(input), planChanged: false }
      });
      return this.toProjectSettingsDto(project, await effectiveProjectGrants(tx, projectId));
    });
  }

  async getMembers(projectId: string, userId: string) {
    await this.ensureProjectMemberCanUseSocrates(projectId, userId);
    const members = await this.prisma.projectMember.findMany({
      where: {
        projectId,
        isActive: true
      },
      include: {
        user: {
          select: safeProjectMemberUserSelect
        },
        responsibilities: {
          where: {
            status: { in: ["open", "in_progress", "blocked"] }
          },
          select: {
            area: true,
            status: true
          }
        }
      }
    });

    const grants = await effectiveProjectGrants(this.prisma, projectId);
    await assertTeamAccess(this.prisma, projectId, userId, "internal");
    const active = members.filter(member => matchingGrant(member, grants));
    const headcount = active.length;
    const roleSummary = active.reduce<Record<string, number>>((accumulator, member) => {
      accumulator[member.projectRole] = (accumulator[member.projectRole] ?? 0) + 1;
      return accumulator;
    }, {});

    return {
      members: members.map((member) => this.toProjectMemberDto(member, grants)),
      summary: {
        headcount,
        roleSummary
      }
    };
  }

  async addMember(
    projectId: string,
    actorUserId: string,
    input: {
      email: string;
      projectRole: ProjectRole;
      roleInProject?: string | null;
      allocationPercent?: number | null;
      weeklyCapacityHours?: number | null;
    }
  ) {
    const member = await withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
      const normalizedEmail = normalizeEmail(input.email);
      const user = await lockMembershipTarget(tx, project.orgId, { normalizedEmail }, input.projectRole);
      const existing = await tx.projectMember.findFirst({ where: { projectId, userId: user.id } });
      const data = {
        projectRole: input.projectRole,
        roleInProject: input.roleInProject ?? null,
        allocationPercent: input.allocationPercent ?? null,
        weeklyCapacityHours: input.weeklyCapacityHours ?? null,
        isActive: true
      };
      const update = { ...data, ...(existing ? roleApprovalChange(existing, data.projectRole, actorUserId) : {}) };
      if (existing) await protectLastGrant(tx, project, existing, { ...existing, ...update });

      const saved = await tx.projectMember.upsert({
        where: { projectId_userId: { projectId, userId: user.id } },
        create: { projectId, userId: user.id, ...data },
        update,
        include: { user: { select: safeProjectMemberUserSelect } }
      });
      await retirePendingInvitations(tx, projectId, project.orgId, normalizedEmail, actorUserId);
      await this.recordMembership(tx, project.orgId, actorUserId, saved,
        existing?.isActive ? "team_member_role_updated" : "team_member_joined");
      return saved;
    });

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "project_member_changed", {
      skip: this.shouldSkipDashboardRefresh()
    });

    return this.toProjectMemberDto(member, await effectiveProjectGrants(this.prisma, projectId, member.userId));
  }

  async updateMember(
    projectId: string,
    memberId: string,
    actorUserId: string,
    input: {
      projectRole?: ProjectRole;
      roleInProject?: string | null;
      allocationPercent?: number | null;
      weeklyCapacityHours?: number | null;
      isActive?: boolean;
    }
  ) {
    const member = await withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
      const existing = await tx.projectMember.findFirst({ where: { id: memberId, projectId } });
      if (!existing) throw new AppError(404, "Project member not found", "project_member_not_found");
      const projectRole = input.projectRole ?? existing.projectRole;
      const isActive = input.isActive ?? existing.isActive;
      if (isActive) await lockMembershipTarget(tx, project.orgId, { userId: existing.userId }, projectRole);
      const approval = roleApprovalChange(existing, projectRole, actorUserId);
      await protectLastGrant(tx, project, existing, { ...existing, projectRole, isActive, ...approval });
      const saved = await tx.projectMember.update({
        where: { id: memberId },
        data: {
          projectRole: input.projectRole,
          roleInProject: input.roleInProject,
          allocationPercent: input.allocationPercent,
          weeklyCapacityHours: input.weeklyCapacityHours,
          isActive: input.isActive,
          ...approval
        },
        include: { user: { select: safeProjectMemberUserSelect } }
      });
      if (input.isActive !== undefined || projectRole !== existing.projectRole) {
        await retirePendingInvitations(tx, projectId, project.orgId, normalizeEmail(saved.user.email), actorUserId);
      }
      await this.recordMembership(tx, project.orgId, actorUserId, saved, "team_member_role_updated");
      return saved;
    });

    await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "project_member_changed", {
      skip: this.shouldSkipDashboardRefresh()
    });

    return this.toProjectMemberDto(member, await effectiveProjectGrants(this.prisma, projectId, member.userId));
  }

  private async recordMembership(
    tx: Prisma.TransactionClient,
    orgId: string,
    actorUserId: string,
    member: ProjectMember,
    eventType: "team_member_joined" | "team_member_role_updated"
  ) {
    await this.auditService.recordWithClient(tx, {
      orgId,
      projectId: member.projectId,
      actorUserId,
      eventType,
      entityType: "project_member",
      entityId: member.id,
      payload: {
        userId: member.userId,
        projectRole: member.projectRole,
        roleInProject: member.roleInProject,
        allocationPercent: member.allocationPercent,
        weeklyCapacityHours: member.weeklyCapacityHours,
        isActive: member.isActive,
        canApproveTruthChanges: member.canApproveTruthChanges
      }
    });
  }

  async ensureProjectAccess(projectId: string, userId: string) {
    const key = `${projectId}:${userId}`;
    const pending = this.projectAccessRequests.get(key);
    if (pending) return pending;
    const request = this.loadProjectAccess(projectId, userId);
    this.projectAccessRequests.set(key, request);
    const cleanup = () => {
      if (this.projectAccessRequests.get(key) === request) this.projectAccessRequests.delete(key);
    };
    void request.then(cleanup, cleanup);
    return request;
  }

  private async loadProjectAccess(projectId: string, userId: string): Promise<ProjectAccessMember> {
    const member = await this.prisma.projectMember.findFirst({
      where: {
        projectId,
        userId,
        isActive: true,
        user: { isActive: true },
        project: {
          status: { not: "archived" },
          organization: {
            memberships: {
              some: { userId, isActive: true }
            }
          }
        }
      },
      include: projectAccessInclude
    });

    if (!member) {
      throw new AppError(403, "Project access denied", "project_access_denied");
    }

    return member;
  }

  async ensureProjectManager(projectId: string, userId: string) {
    const member = await this.ensureProjectAccess(projectId, userId);
    requireAuthorizedProjectRole(this.toProjectAuthorization(member), ["manager"]);
    return member;
  }

  async ensureProjectTruthApprover(projectId: string, userId: string) {
    const member = await this.ensureProjectAccess(projectId, userId);
    const grant = (await effectiveProjectGrants(this.prisma, projectId, userId)).get(userId);
    const approval = requireAuthorizedTruthApprover(grant?.canApproveTruthChanges &&
      grant.id === member.id && grant.projectRole === member.projectRole ? this.toProjectAuthorization(member) : null);
    return {
      member,
      authority: approval.authority,
      delegatedApproverGrantId: approval.delegatedApproverGrantId
    };
  }

  async ensureCanManageTruthApprovers(projectId: string, userId: string) {
    return this.ensureProjectManager(projectId, userId);
  }

  async listTruthApprovers(projectId: string, actorUserId: string) {
    await this.ensureProjectMemberCanUseSocrates(projectId, actorUserId);
    const members = await this.prisma.projectMember.findMany({
      where: {
        projectId,
        isActive: true,
        OR: [{ projectRole: "manager" }, { projectRole: "dev", canApproveTruthChanges: true }]
      },
      include: {
        user: {
          select: safeProjectMemberUserSelect
        },
        responsibilities: {
          where: {
            status: { in: ["open", "in_progress", "blocked"] }
          },
          select: {
            area: true,
            status: true
          }
        }
      },
      orderBy: [{ projectRole: "asc" }, { joinedAt: "asc" }]
    });

    const grants = await effectiveProjectGrants(this.prisma, projectId);
    await assertTeamAccess(this.prisma, projectId, actorUserId, "internal");
    return members.map((member) => this.toProjectMemberDto(member, grants)).filter(member => member.canApproveTruthChanges);
  }

  async grantTruthApprover(projectId: string, actorUserId: string, memberId: string) {
    return this.setTruthApproval(projectId, actorUserId, memberId, true);
  }

  async revokeTruthApprover(projectId: string, actorUserId: string, memberId: string) {
    return this.setTruthApproval(projectId, actorUserId, memberId, false);
  }

  private async setTruthApproval(projectId: string, actorUserId: string, memberId: string, grant: boolean) {
    return withMembershipManager(this.prisma, projectId, actorUserId, async (tx, project) => {
      const existing = await tx.projectMember.findFirst({ where: { id: memberId, projectId } });
      if (!existing) throw new AppError(404, "Project member not found", "project_member_not_found");
      if (grant) {
        if (!existing.isActive) {
          throw new AppError(409, "Inactive project members cannot approve truth changes", "truth_approver_member_inactive");
        }
        if (existing.projectRole === "client") {
          throw new AppError(403, "Client members cannot approve internal truth changes", "client_truth_approval_forbidden");
        }
        await lockMembershipTarget(tx, project.orgId, { userId: existing.userId }, existing.projectRole);
      } else {
        await protectLastGrant(tx, project, existing, { ...existing, canApproveTruthChanges: false });
      }

      const member = await tx.projectMember.update({
        where: { id: memberId },
        data: grant ? {
          canApproveTruthChanges: true,
          truthApprovalGrantedByUserId: actorUserId,
          truthApprovalGrantedAt: new Date(),
          truthApprovalRevokedByUserId: null,
          truthApprovalRevokedAt: null
        } : revokedApproval(actorUserId),
        include: {
          user: { select: safeProjectMemberUserSelect },
          responsibilities: {
            where: { status: { in: ["open", "in_progress", "blocked"] } },
            select: { area: true, status: true }
          }
        }
      });

      await this.auditService.recordWithClient(tx, {
        orgId: project.orgId,
        projectId,
        actorUserId,
        eventType: grant ? "truth_approval_granted" : "truth_approval_revoked",
        entityType: "project_member",
        entityId: member.id,
        payload: { memberId: member.id, userId: member.userId, projectRole: member.projectRole }
      });
      return this.toProjectMemberDto(member, await effectiveProjectGrants(tx, projectId, member.userId));
    });
  }

  async ensureProjectMemberCanMutate(projectId: string, userId: string, _action = "mutate_project") {
    const member = await this.ensureProjectAccess(projectId, userId);
    if (!canProjectMemberMutate(this.env, this.toPolicyMembership(member))) {
      throw new AppError(403, "Manager access required", "manager_access_required");
    }
    return member;
  }

  async ensureProjectMemberCanUploadContext(projectId: string, userId: string) {
    const member = await this.ensureProjectAccess(projectId, userId);
    if (!canProjectMemberUploadContext(this.env, this.toPolicyMembership(member))) {
      throw new AppError(403, "Manager access required", "manager_access_required");
    }
    return member;
  }

  async ensureProjectMemberCanUseSocrates(projectId: string, userId: string) {
    const member = await this.ensureProjectAccess(projectId, userId);
    if (!canProjectMemberUseSocrates(this.env, this.toPolicyMembership(member))) {
      throw new AppError(403, "Project access denied", "project_access_denied");
    }
    return member;
  }

  async ensureProjectMemberCanManageTeamContext(projectId: string, userId: string) {
    const member = await this.ensureProjectAccess(projectId, userId);
    if (!canProjectMemberManageTeamContext(this.env, this.toPolicyMembership(member))) {
      throw new AppError(403, "Manager access required", "manager_access_required");
    }
    return member;
  }

  async ensureProjectMemberCanViewProjectAudit(projectId: string, userId: string) {
    const role = isMvpEqualProjectAccessEnabled(this.env) ? "internal" : "manager";
    await assertTeamAccess(this.prisma, projectId, userId, role);
  }

  private async generateUniqueProjectSlug(tx: Prisma.TransactionClient, orgId: string, name: string) {
    const baseSlug = toSlug(name);
    let candidate = baseSlug;
    let suffix = 1;

    while (true) {
      const existing = await tx.project.findFirst({
        where: {
          orgId,
          slug: candidate
        },
        select: {
          id: true
        }
      });

      if (!existing) {
        return candidate;
      }

      suffix += 1;
      candidate = `${baseSlug}-${suffix}`;
    }
  }

  private shouldSkipDashboardRefresh() {
    return this.env ? isMvpBetaMode(this.env) : false;
  }

  private toPolicyMembership(member: {
    projectRole: ProjectRole;
    isActive?: boolean | null;
    project?: { orgId?: string | null } | null;
    user?: {
      organizationMemberships?: Array<{
        organizationId: string;
        workspaceRoleDefault: "manager" | "dev" | "client";
      }>;
    } | null;
  }) {
    const activeOrganizationRole = member.user?.organizationMemberships?.find(
      (membership) => membership.organizationId === member.project?.orgId
    )?.workspaceRoleDefault;
    return {
      projectRole: member.projectRole,
      isActive: member.isActive ?? true,
      workspaceRoleDefault: activeOrganizationRole ?? null
    };
  }

  private toProjectAuthorization(member: {
    id: string;
    projectId: string;
    userId: string;
    projectRole: ProjectRole;
    canApproveTruthChanges: boolean;
    isActive: boolean;
  }): ActiveProjectAuthorization {
    return {
      id: member.id,
      projectId: member.projectId,
      userId: member.userId,
      projectRole: member.projectRole,
      canApproveTruthChanges: member.canApproveTruthChanges,
      isActive: true
    };
  }

  private toProjectMemberDto(member: {
    id: string;
    projectId: string;
    userId: string;
    projectRole: ProjectRole;
    roleInProject?: string | null;
    allocationPercent?: number | null;
    weeklyCapacityHours?: number | null;
    canApproveTruthChanges?: boolean;
    truthApprovalGrantedByUserId?: string | null;
    truthApprovalGrantedAt?: Date | null;
    truthApprovalRevokedByUserId?: string | null;
    truthApprovalRevokedAt?: Date | null;
    isActive: boolean;
    joinedAt?: Date;
    updatedAt?: Date;
    responsibilities?: Array<{
      area: string;
      status: string;
    }>;
    user?: {
      id: string;
      email: string;
      displayName: string;
      avatarUrl?: string | null;
      jobTitle?: string | null;
      isActive: boolean;
    } | null;
  }, grants: EffectiveProjectGrants) {
    return {
      id: member.id,
      projectId: member.projectId,
      userId: member.userId,
      projectRole: member.projectRole,
      roleInProject: member.roleInProject ?? null,
      allocationPercent: member.allocationPercent ?? null,
      weeklyCapacityHours: member.weeklyCapacityHours ?? null,
      canApproveTruthChanges: matchingGrant(member, grants)?.canApproveTruthChanges === true,
      truthApprovalGrantedByUserId: member.truthApprovalGrantedByUserId ?? null,
      truthApprovalGrantedAt: member.truthApprovalGrantedAt ?? null,
      truthApprovalRevokedByUserId: member.truthApprovalRevokedByUserId ?? null,
      truthApprovalRevokedAt: member.truthApprovalRevokedAt ?? null,
      isActive: member.isActive,
      joinedAt: member.joinedAt,
      updatedAt: member.updatedAt,
      activeResponsibilitiesCount: member.responsibilities?.length ?? 0,
      blockedResponsibilitiesCount:
        member.responsibilities?.filter((responsibility) => responsibility.status === "blocked").length ?? 0,
      primaryResponsibilityAreas: this.primaryResponsibilityAreas(member.responsibilities ?? []),
      user: member.user
        ? {
            id: member.user.id,
            email: member.user.email,
            displayName: member.user.displayName,
            avatarUrl: member.user.avatarUrl ?? null,
            jobTitle: member.user.jobTitle ?? null,
            isActive: member.user.isActive
          }
        : null
    };
  }

  private primaryResponsibilityAreas(responsibilities: Array<{ area: string }>) {
    return Object.entries(
      responsibilities.reduce<Record<string, number>>((accumulator, responsibility) => {
        accumulator[responsibility.area] = (accumulator[responsibility.area] ?? 0) + 1;
        return accumulator;
      }, {})
    )
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, 3)
      .map(([area]) => area);
  }

  private toProjectSettingsDto(project: {
    id: string;
    orgId: string;
    name: string;
    slug: string;
    description: string | null;
    status: string;
    createdAt: Date;
    updatedAt: Date;
    members?: Array<{
      id: string;
      userId: string;
      projectRole: ProjectRole;
      isActive: boolean;
      user?: { displayName: string; email: string } | null;
    }>;
  }, grants: EffectiveProjectGrants) {
    const members = project.members ?? [];
    const managers = members.filter((member) => matchingGrant(member, grants)?.projectRole === "manager");
    return {
      projectId: project.id,
      organizationId: project.orgId,
      name: project.name,
      slug: project.slug,
      description: project.description,
      status: project.status,
      planLabel: "Private pilot",
      avatarUrl: null,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
      owner: managers[0]
        ? {
            memberId: managers[0].id,
            userId: managers[0].userId,
            displayName: managers[0].user?.displayName ?? null,
            email: managers[0].user?.email ?? null
          }
        : null,
      managerSummary: {
        count: managers.length,
        labels: managers.slice(0, 5).map((member) => member.user?.displayName ?? member.user?.email ?? member.userId)
      },
      featureFlags: {
        privatePilot: true,
        billingEnabled: false,
        profileSettingsEnabled: true,
        integrationManagementEnabled: true
      }
    };
  }
}

function normalizeProjectSlug(value: string) {
  const normalized = slugify(value, { lower: true, strict: true, trim: true });
  if (normalized.length < 2 || normalized.length > 80) {
    throw new AppError(400, "Workspace slug must be 2-80 URL-safe characters", "project_slug_invalid");
  }
  return normalized;
}
