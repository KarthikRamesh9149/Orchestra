import { describe, expect, it, vi } from "vitest";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { ProjectService } from "../src/modules/projects/service.js";

function createDeps() {
  const locks = {
    summary: vi.fn().mockResolvedValue([]),
    creator: vi.fn().mockResolvedValue([{ id: "workspace-1" }]),
    read: vi.fn().mockResolvedValue([{ id: "manager-member" }]),
    project: vi.fn().mockResolvedValue([{ id: "project-1", orgId: "org-1", name: "Shared workspace" }]),
    manager: vi.fn().mockResolvedValue([{ id: "manager-member" }]),
    target: vi.fn().mockResolvedValue([{ id: "dev-1", workspaceRoleDefault: "dev" }]),
    effective: vi.fn().mockResolvedValue([]),
    replacement: vi.fn().mockResolvedValue([]),
    session: vi.fn().mockResolvedValue([])
  };
  const prisma = {
    $transaction: vi.fn(async (callback: any) => callback(prisma)),
    $queryRaw: vi.fn((parts: TemplateStringsArray | { sql: string }, ...params: unknown[]) => {
      const sql = "sql" in parts ? parts.sql : parts.join("?");
      if (sql.includes("FROM organization_memberships m")) return locks.creator(parts);
      if (sql.includes("effective project grants")) return locks.effective(...params);
      if (sql.includes('AS "projectRole"')) return locks.summary(parts);
      if (sql.includes("FROM projects p")) return locks.read(parts);
      if (sql.includes("FROM projects")) return locks.project(...params);
      if (sql.includes("FROM refresh_tokens")) return locks.session(...params);
      if (sql.includes("FROM users u")) return locks.target(...params);
      if (sql.includes("pm.id <>")) return locks.replacement(...params);
      if (sql.includes("pm.project_role = 'manager'")) return locks.manager(...params);
      throw new Error("Unexpected membership query");
    }),
    project: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn()
    },
    user: {
      findUnique: vi.fn()
    },
    organizationMembership: {
      findUnique: vi.fn()
    },
    projectMember: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn()
    },
    projectJoinCode: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn()
    },
    jobRun: {
      upsert: vi.fn(async ({ create }) => ({ ...create, attemptCount: 0 }))
    }
  } as any;

  const auditService = {
    record: vi.fn(),
    recordWithClient: vi.fn()
  } as any;

  const jobs = {
    enqueue: vi.fn()
  } as any;

  return { prisma, auditService, jobs, locks };
}

describe("ProjectService membership management", () => {
  it("[FIX-36] deduplicates only concurrent project-access reads", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "member-1",
      projectId: "project-1",
      userId: "user-1",
      projectRole: "manager",
      isActive: true,
      project: { orgId: "org-1" },
      user: {
        organizationMemberships: [{ organizationId: "org-1", workspaceRoleDefault: "manager" }]
      }
    });
    const service = new ProjectService(prisma, auditService, jobs);

    const results = await Promise.all(Array.from({ length: 8 }, () => service.ensureProjectAccess("project-1", "user-1")));
    expect(results).toHaveLength(8);
    expect(prisma.projectMember.findFirst).toHaveBeenCalledTimes(1);

    await service.ensureProjectAccess("project-1", "user-1");
    expect(prisma.projectMember.findFirst).toHaveBeenCalledTimes(2);
  });

  it("lists only active project memberships in the session's active organization", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const summary = { id: "project-owned", name: "Owned workspace", slug: "owned", description: null, projectRole: "dev" };
    locks.summary.mockResolvedValue([summary]);
    const service = new ProjectService(prisma, auditService, jobs);
    const projects = await withAuthenticatedRequest({
      userId: "user-1", orgId: "org-owned", organizationMembershipId: "membership", sessionId: "session"
    }, () => service.listProjects("user-1", "org-owned"));
    expect(projects).toEqual([summary]);
    const query = locks.summary.mock.calls[0][0];
    expect(query.sql).toContain("pm.project_role IN ('manager', 'dev')");
    expect(query.sql).toContain("m.workspace_role_default <> 'client'");
    expect(query.values).toEqual(expect.arrayContaining(["user-1", "org-owned", "membership", "session"]));
  });

  it.each(["getProject", "listTruthApprovers", "getMembers", "getProjectSettings", "getProjectSettingsBundle", "listJoinCodes"] as const)(
    "blocks a stale %s result after fetching team data", async method => {
      const { prisma, auditService, jobs, locks } = createDeps();
      prisma.projectMember.findFirst.mockResolvedValue({ projectRole: "manager" });
      prisma.project.findUniqueOrThrow.mockResolvedValue({ id: "project-1", members: [] });
      prisma.projectMember.findMany.mockResolvedValue([]);
      prisma.projectJoinCode.findMany.mockResolvedValue([]);
      locks.read.mockResolvedValue([]);
      const service = new ProjectService(prisma, auditService, jobs);
      await expect(service[method]("project-1", "manager-1")).rejects.toMatchObject({ statusCode: 403 });
      expect(locks.read).toHaveBeenCalledOnce();
    });

  it.each([false, true])("enforces the audit policy with fresh session and membership context (equal=%s)", async equal => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs, {
      MVP_MODE: true, MVP_EQUAL_PROJECT_ACCESS: equal
    } as any);
    const read = () => withAuthenticatedRequest({
      userId: "user-1", orgId: "org-1", organizationMembershipId: "membership-1", sessionId: "session-1"
    }, () => service.ensureProjectMemberCanViewProjectAudit("project-1", "user-1"));
    await read();
    const query = locks.read.mock.calls[0][0];
    expect(query.sql).toContain("p.status <> 'archived'");
    expect(query.sql.includes("pm.project_role = 'manager'")).toBe(!equal);
    expect(query.values).toEqual(expect.arrayContaining(["user-1", "org-1", "membership-1", "session-1", "project-1"]));
    locks.read.mockResolvedValue([]);
    await expect(read()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("lets a project manager create and revoke one-time workspace join codes without storing plaintext", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({ id: "manager-member", projectRole: "manager" });
    prisma.project.findUnique.mockResolvedValue({ id: "project-1", orgId: "org-1", name: "Shared workspace" });
    prisma.projectJoinCode.create.mockImplementation(async (args: any) => ({
      ...args.data,
      id: "code-1",
      projectId: args.data.projectId,
      orgId: args.data.orgId,
      codeHash: args.data.codeHash,
      codePrefix: args.data.codePrefix,
      projectRole: args.data.projectRole,
      canApproveTruthChanges: args.data.canApproveTruthChanges,
      maxUses: args.data.maxUses,
      useCount: args.data.useCount,
      invitedEmail: args.data.invitedEmail,
      expiresAt: args.data.expiresAt,
      revokedAt: null,
      createdAt: new Date("2026-05-28T00:00:00.000Z")
    }));
    prisma.projectJoinCode.update.mockResolvedValue({ id: "code-1" });
    prisma.projectJoinCode.updateMany.mockResolvedValue({ count: 1 });
    prisma.projectJoinCode.findFirst.mockResolvedValue({
      id: "code-1",
      projectId: "project-1",
      revokedAt: new Date("2026-05-28T00:10:00.000Z")
    });

    const service = new ProjectService(prisma, auditService, jobs);
    const result = await service.createJoinCode("project-1", "manager-1", { invitedEmail: "Teammate@Example.com" });

    expect(result.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(result.invitedEmail).toBe("teammate@example.com");
    expect(result.projectRole).toBe("dev");
    expect(result.maxUses).toBe(1);
    expect(prisma.projectJoinCode.create.mock.calls[0][0].data.codeHash).not.toBe(result.code);
    expect(prisma.projectJoinCode.create.mock.calls[0][0].data.linkTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(prisma.projectJoinCode.create.mock.calls[0][0].data)).not.toContain("invite_token");
    expect(prisma.projectJoinCode.create.mock.calls[0][0].data).toMatchObject({
      projectId: "project-1",
      orgId: "org-1",
      createdBy: "manager-1",
      projectRole: "dev",
      canApproveTruthChanges: false,
      invitedEmail: "teammate@example.com",
      maxUses: 1,
      useCount: 0
    });

    await service.revokeJoinCode("project-1", "code-1", "manager-1");
    expect(prisma.projectJoinCode.updateMany).toHaveBeenCalledWith({
      where: { id: "code-1", projectId: "project-1", revokedAt: null },
      data: { revokedAt: expect.any(Date), revokedBy: "manager-1" }
    });
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "team_invite_created" }));
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "team_invite_email_not_sent" }));
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "team_invite_revoked" }));
  });

  it("never retries an already issued invite after a late metadata conflict", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectJoinCode.create.mockImplementation(async ({ data }: { data: object }) => ({ ...data, id: "code-1" }));
    prisma.projectJoinCode.update.mockRejectedValue({ code: "P2002" });
    const service = new ProjectService(prisma, auditService, jobs);
    await expect(service.createJoinCode("project-1", "manager-1", { invitedEmail: "one@example.invalid" }))
      .rejects.toMatchObject({ code: "P2002" });
    expect(prisma.projectJoinCode.create).toHaveBeenCalledOnce();
    expect(auditService.recordWithClient).toHaveBeenCalledOnce();
  });

  it("cannot disclose a manual invitation after losing the grant at the final read", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    prisma.projectJoinCode.create.mockImplementation(async ({ data }: { data: object }) => ({ ...data, id: "code-1" }));
    locks.read.mockResolvedValueOnce([{ id: "member-1" }]).mockResolvedValueOnce([{ id: "member-1" }]).mockResolvedValueOnce([]);
    const service = new ProjectService(prisma, auditService, jobs);
    await expect(service.createJoinCode("project-1", "manager-1", { invitedEmail: "one@example.invalid" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(locks.read).toHaveBeenCalledTimes(3);
    expect(auditService.recordWithClient).toHaveBeenCalledTimes(2);
  });

  it("does not turn a rejected delivery authorization into a manual fallback", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectJoinCode.create.mockImplementation(async ({ data }: { data: object }) => ({ ...data, id: "code-1" }));
    const denied = new Error("delivery permission withdrawn");
    const mail = { sendWorkspaceInvite: vi.fn().mockRejectedValue(denied) };
    const service = new ProjectService(prisma, auditService, jobs, undefined, mail as any);
    await expect(service.createJoinCode("project-1", "manager-1", { invitedEmail: "one@example.invalid" }))
      .rejects.toBe(denied);
    expect(prisma.projectJoinCode.update).not.toHaveBeenCalled();
    expect(auditService.recordWithClient).toHaveBeenCalledOnce();
  });

  it("rejects multi-use email invitations before creating a code", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({ id: "manager-member", projectRole: "manager" });
    const service = new ProjectService(prisma, auditService, jobs);

    await expect(service.createJoinCode("project-1", "manager-1", {
      invitedEmail: "teammate@example.com",
      maxUses: 2
    })).rejects.toMatchObject({ statusCode: 400, code: "invite_single_use_required" });

    expect(prisma.projectJoinCode.create).not.toHaveBeenCalled();
  });

  it("does not enqueue dashboard refreshes when creating projects in MVP beta mode", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.project.findFirst.mockResolvedValue(null);
    prisma.project.create.mockResolvedValue({
      id: "project-1",
      orgId: "org-1",
      name: "Beta QA Socrates",
      slug: "beta-qa-socrates",
      description: null,
      previewUrl: null,
      status: "active",
      createdBy: "manager-1"
    });
    prisma.project.findUnique.mockResolvedValue({
      id: "project-1",
      orgId: "org-1"
    });

    const service = new ProjectService(prisma, auditService, jobs, {
      ORCHESTRA_PROFILE: "mvp_beta",
      MVP_BETA_MODE: true
    } as any);

    const project = await service.createProject({
      orgId: "org-1",
      actorUserId: "manager-1",
      name: "Beta QA Socrates"
    });

    expect(project).toMatchObject({ id: "project-1", slug: "beta-qa-socrates" });
    expect(prisma.project.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          members: {
            create: expect.objectContaining({
              projectRole: "manager",
              isActive: true,
              canApproveTruthChanges: true,
              truthApprovalGrantedByUserId: "manager-1",
              truthApprovalGrantedAt: expect.any(Date)
            })
          }
        })
      })
    );
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({
      eventType: "project_created", projectId: project.id, actorUserId: "manager-1"
    }));
    expect(auditService.record).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.jobRun.upsert).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("binds native and HTTP creation to the exact workspace membership before the transaction commits", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs);
    const input = { orgId: "org-1", actorUserId: "manager-1", name: "New workspace" };
    const run = (orgId: string, userId: string) => withAuthenticatedRequest({
      orgId, userId, organizationMembershipId: "membership-1"
    }, () => service.createProject(input));
    await expect(run("other-org", "manager-1")).rejects.toMatchObject({ statusCode: 403 });
    await expect(run("org-1", "other-user")).rejects.toMatchObject({ statusCode: 403 });
    locks.creator.mockResolvedValueOnce([]);
    await expect(run("org-1", "manager-1")).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.project.create).not.toHaveBeenCalled();
    prisma.project.create.mockResolvedValue({ id: "project-1", name: input.name, orgId: input.orgId });
    locks.creator.mockResolvedValueOnce([{ id: "membership-1" }]).mockResolvedValueOnce([]);
    await expect(run("org-1", "manager-1")).rejects.toMatchObject({ statusCode: 403 });
    expect(auditService.recordWithClient).toHaveBeenCalledOnce();
    const final = locks.creator.mock.calls.at(-1)![0];
    expect(final.sql).toContain("m.workspace_role_default = 'manager'");
    expect(final.sql).toContain("FOR SHARE");
    expect(final.values).toEqual(expect.arrayContaining(["manager-1", "org-1", "membership-1"]));
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("blocks join codes that would grant client truth approval", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({ id: "manager-member", projectRole: "manager" });

    const service = new ProjectService(prisma, auditService, jobs);

    await expect(
      service.createJoinCode("project-1", "manager-1", {
        invitedEmail: "client@example.com",
        projectRole: "client",
        canApproveTruthChanges: true
      })
    ).rejects.toMatchObject({ code: "client_truth_approval_forbidden" });
    expect(prisma.projectJoinCode.create).not.toHaveBeenCalled();
  });

  it("adds an existing same-org user and refreshes dashboard snapshots", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValueOnce(null);
    prisma.project.findUnique.mockResolvedValue({ id: "project-1", orgId: "org-1" });
    prisma.projectMember.upsert.mockResolvedValue({
      id: "member-1",
      projectId: "project-1",
      userId: "dev-1",
      projectRole: "dev",
      isActive: true,
      joinedAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      user: {
        id: "dev-1",
        email: "dev@example.com",
        displayName: "Dev User",
        jobTitle: "Engineer",
        isActive: true,
        passwordHash: "must-not-leak"
      }
    });

    const service = new ProjectService(prisma, auditService, jobs);
    const member = await service.addMember("project-1", "manager-1", {
      email: "dev@example.com",
      projectRole: "dev",
      roleInProject: "Backend",
      allocationPercent: 80,
      weeklyCapacityHours: 32
    });

    expect(member).toMatchObject({ id: "member-1", projectRole: "dev", isActive: true });
    expect(member.user).toEqual({
      id: "dev-1",
      email: "dev@example.com",
      displayName: "Dev User",
      avatarUrl: null,
      jobTitle: "Engineer",
      isActive: true
    });
    expect(JSON.stringify(member)).not.toContain("must-not-leak");
    expect(locks.project).toHaveBeenCalledWith("project-1");
    expect(locks.manager).toHaveBeenCalledWith("org-1", "project-1", "manager-1", null, null);
    expect(locks.target).toHaveBeenCalledWith("org-1", null, "dev@example.com");
    expect(prisma.projectJoinCode.updateMany).toHaveBeenCalledWith({
      where: { projectId: "project-1", orgId: "org-1", invitedEmail: "dev@example.com", revokedAt: null, useCount: 0 },
      data: { revokedAt: expect.any(Date), revokedBy: "manager-1" }
    });
    expect(prisma.projectMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId_userId: { projectId: "project-1", userId: "dev-1" } },
        create: expect.objectContaining({
          projectRole: "dev",
          roleInProject: "Backend",
          allocationPercent: 80,
          weeklyCapacityHours: 32,
          isActive: true
        }),
        update: expect.objectContaining({
          projectRole: "dev",
          isActive: true
        })
      })
    );
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "team_member_joined" }));
    expect(jobs.enqueue).toHaveBeenCalled();
  });

  it("blocks membership management by non-project managers", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.manager.mockResolvedValue([]);

    const service = new ProjectService(prisma, auditService, jobs);

    await expect(
      service.addMember("project-1", "dev-1", {
        email: "new@example.com",
        projectRole: "dev"
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "manager_access_required" });
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
  });

  it("keeps project membership management manager-only in MVP equal-access mode", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.manager.mockResolvedValue([]);

    const service = new ProjectService(prisma, auditService, jobs, {
      MVP_MODE: true,
      MVP_EQUAL_PROJECT_ACCESS: true,
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai"]
    } as any);

    await expect(
      service.addMember("project-1", "dev-1", {
        email: "new@example.com",
        projectRole: "dev"
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "manager_access_required" });
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
  });

  it("does not elevate workspace client users through service-level MVP equal access", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "client-workspace-member",
      projectRole: "dev",
      isActive: true,
      project: { orgId: "org-1" },
      user: {
        organizationMemberships: [
          {
            organizationId: "org-1",
            workspaceRoleDefault: "client"
          }
        ]
      }
    });

    const service = new ProjectService(prisma, auditService, jobs, {
      MVP_MODE: true,
      MVP_EQUAL_PROJECT_ACCESS: true,
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai"]
    } as any);

    await expect(
      service.ensureProjectMemberCanMutate("project-1", "client-user-1", "mvp_mutation")
    ).rejects.toMatchObject({ statusCode: 403, code: "manager_access_required" });
  });

  it("does not grant internal roles to active workspace clients, even with a stale developer assignment", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs);
    locks.target.mockResolvedValue([{ id: "dev-1", workspaceRoleDefault: "client" }]);
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "member-1", projectId: "project-1", userId: "dev-1", projectRole: "dev", isActive: true
    });
    const forbidden = { statusCode: 403, code: "client_internal_access_forbidden" };
    await expect(service.addMember("project-1", "manager-1", {
      email: "dev@example.com", projectRole: "manager"
    })).rejects.toMatchObject(forbidden);
    await expect(service.updateMember("project-1", "member-1", "manager-1", {
      projectRole: "manager"
    })).rejects.toMatchObject(forbidden);
    await expect(service.grantTruthApprover("project-1", "manager-1", "member-1")).rejects.toMatchObject(forbidden);
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
    expect(prisma.projectMember.update).not.toHaveBeenCalled();
    expect(auditService.recordWithClient).not.toHaveBeenCalled();
  });

  it("projects a single live grant set onto members, approvers, manager summaries and settings", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs);
    const rows = ["suspended", "manager", "developer", "withdrawn", "client", "changed"].map((userId, i) => ({
      id: "member-" + userId, userId, projectRole: i < 2 ? "manager" : i === 4 ? "client" : "dev",
      isActive: true, canApproveTruthChanges: true,
      user: { id: userId, displayName: userId, email: userId + "@example.invalid", isActive: i !== 0 }
    }));
    prisma.projectMember.findFirst.mockResolvedValue(rows[1]);
    prisma.projectMember.findMany.mockResolvedValue(rows);
    prisma.project.findUniqueOrThrow.mockResolvedValue({
      id: "project-1", orgId: "org-1", slug: "org", status: "active", members: rows,
      createdAt: new Date(), updatedAt: new Date()
    });
    locks.effective.mockResolvedValue([rows[1], rows[2], { ...rows[4], canApproveTruthChanges: false },
      { ...rows[5], id: "replacement-assignment" }]);
    const bundle = await service.getProjectSettingsBundle("project-1", "manager");
    expect(bundle.settings.owner?.userId).toBe("manager");
    expect(bundle.settings.managerSummary).toEqual({ count: 1, labels: ["manager"] });
    expect(bundle.approvers.map(m => m.userId)).toEqual(["manager", "developer"]);
    expect((await service.getMembers("project-1", "manager")).members.filter(m =>
      m.canApproveTruthChanges).map(m => m.userId)).toEqual(["manager", "developer"]);
    expect((await service.listTruthApprovers("project-1", "manager")).map(m => m.userId)).toEqual(["manager", "developer"]);
    locks.effective.mockResolvedValue([]);
    await expect(service.ensureProjectTruthApprover("project-1", "manager"))
      .rejects.toMatchObject({ code: "truth_approver_required" });
  });

  it("blocks adding a user from another organization", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.target.mockResolvedValue([]);

    const service = new ProjectService(prisma, auditService, jobs);

    await expect(
      service.addMember("project-1", "manager-1", {
        email: "outsider@example.com",
        projectRole: "dev"
      })
    ).rejects.toMatchObject({ statusCode: 404, code: "project_member_user_not_found" });
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
  });

  it.each(["dev", "client"] as const)("refuses to re-add the sole manager as %s", async projectRole => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.target.mockResolvedValue([{ id: "manager-1" }]);
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "manager-member", userId: "manager-1", projectRole: "manager", isActive: true,
      canApproveTruthChanges: true, truthApprovalGrantedByUserId: "manager-1"
    });

    const service = new ProjectService(prisma, auditService, jobs);
    await expect(service.addMember("project-1", "manager-1", {
      email: "manager@example.com", projectRole
    })).rejects.toMatchObject({ statusCode: 409, code: "project_final_manager_required" });
    expect(locks.replacement).toHaveBeenCalledWith("org-1", "project-1", "manager-member", false);
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
    expect(auditService.recordWithClient).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("applies the final approver guard when re-adding a delegate as a client", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "delegate", userId: "dev-1", projectRole: "dev", isActive: true, canApproveTruthChanges: true
    });
    const service = new ProjectService(prisma, auditService, jobs);
    await expect(service.addMember("project-1", "manager-1", {
      email: "dev@example.com", projectRole: "client"
    })).rejects.toMatchObject({ statusCode: 409, code: "project_final_truth_approver_required" });
    expect(locks.replacement).toHaveBeenCalledWith("org-1", "project-1", "delegate", true);
    expect(prisma.projectMember.upsert).not.toHaveBeenCalled();
  });

  it("prevents a signed request from borrowing another manager's identity", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs);
    await expect(withAuthenticatedRequest({ userId: "other", orgId: "org-1" },
      () => service.revokeTruthApprover("project-1", "manager-1", "delegate")
    )).rejects.toMatchObject({ statusCode: 403, code: "project_access_denied" });
    expect(locks.manager).not.toHaveBeenCalled();
    expect(prisma.projectMember.update).not.toHaveBeenCalled();
  });

  it("rejects access that expired waiting for the project before reading the target", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    const service = new ProjectService(prisma, auditService, jobs);
    const identity = { userId: "manager-1", orgId: "org-1", accessExpiresAt: 1 };
    await expect(withAuthenticatedRequest(identity,
      () => service.addMember("project-1", "manager-1", { email: "dev@example.com", projectRole: "dev" })
    )).rejects.toMatchObject({ statusCode: 401, code: "access_token_expired" });
    expect(locks.target).not.toHaveBeenCalled();
    expect(auditService.recordWithClient).not.toHaveBeenCalled();
  });

  it("does not dispatch a dashboard refresh when the audit fails", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue(null);
    prisma.projectMember.upsert.mockResolvedValue({ id: "member-1", userId: "dev-1", projectId: "project-1" });
    auditService.recordWithClient.mockRejectedValue(new Error("audit unavailable"));
    const service = new ProjectService(prisma, auditService, jobs);
    await expect(service.addMember("project-1", "manager-1", {
      email: "dev@example.com", projectRole: "dev"
    })).rejects.toThrow("audit unavailable");
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("prevents deactivating the final active project manager", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "manager-1",
        projectRole: "manager",
        isActive: true,
        project: { orgId: "org-1" }
      });

    const service = new ProjectService(prisma, auditService, jobs);

    await expect(
      service.updateMember("project-1", "member-1", "manager-1", { isActive: false })
    ).rejects.toMatchObject({ statusCode: 409, code: "project_final_manager_required" });
    expect(prisma.projectMember.update).not.toHaveBeenCalled();
  });

  it("updates and reactivates a project membership", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        isActive: false,
        project: { orgId: "org-1" }
      });
    prisma.project.findUnique.mockResolvedValue({ id: "project-1", orgId: "org-1" });
    prisma.projectMember.update.mockResolvedValue({
      id: "member-1",
      projectId: "project-1",
      userId: "dev-1",
      projectRole: "dev",
      isActive: true,
      roleInProject: "API",
      allocationPercent: 50,
      weeklyCapacityHours: 20,
      joinedAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      user: {
        id: "dev-1",
        email: "dev@example.com",
        displayName: "Dev User",
        jobTitle: "Engineer",
        isActive: true,
        passwordHash: "must-not-leak"
      }
    });

    const service = new ProjectService(prisma, auditService, jobs);
    const member = await service.updateMember("project-1", "member-1", "manager-1", {
      roleInProject: "API",
      allocationPercent: 50,
      weeklyCapacityHours: 20,
      isActive: true
    });

    expect(member).toMatchObject({ id: "member-1", isActive: true, roleInProject: "API" });
    expect(member.user).toEqual({
      id: "dev-1",
      email: "dev@example.com",
      displayName: "Dev User",
      avatarUrl: null,
      jobTitle: "Engineer",
      isActive: true
    });
    expect(JSON.stringify(member)).not.toContain("must-not-leak");
    expect(prisma.projectMember.update).toHaveBeenCalledWith({
      where: { id: "member-1" },
      data: {
        roleInProject: "API",
        allocationPercent: 50,
        weeklyCapacityHours: 20,
        isActive: true
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            avatarUrl: true,
            jobTitle: true,
            isActive: true
          }
        }
      }
    });
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "team_member_role_updated" }));
    expect(jobs.enqueue).toHaveBeenCalled();
  });

  it("returns member lists without password hashes or internal user fields", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({ id: "manager-member", projectRole: "manager" });
    prisma.projectMember.findMany.mockResolvedValue([
      {
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        roleInProject: "API",
        allocationPercent: 50,
        weeklyCapacityHours: 20,
        isActive: true,
        joinedAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-02T00:00:00.000Z"),
        user: {
          id: "dev-1",
          email: "dev@example.com",
          displayName: "Dev User",
          jobTitle: "Engineer",
          isActive: true,
          passwordHash: "must-not-leak",
          globalRole: "member",
          workspaceRoleDefault: "dev"
        }
      }
    ]);

    const service = new ProjectService(prisma, auditService, jobs);
    const result = await service.getMembers("project-1", "manager-1");

    expect(result.members).toHaveLength(1);
    expect(result.members[0].user).toEqual({
      id: "dev-1",
      email: "dev@example.com",
      displayName: "Dev User",
      avatarUrl: null,
      jobTitle: "Engineer",
      isActive: true
    });
    expect(JSON.stringify(result)).not.toContain("must-not-leak");
    expect(JSON.stringify(result)).not.toContain("workspaceRoleDefault");
  });

  it("denies project-role clients from internal settings, member, and approver views even if their workspace role is broader", async () => {
    const { prisma, auditService, jobs } = createDeps();
    prisma.projectMember.findFirst.mockResolvedValue({
      id: "client-member",
      projectRole: "client",
      isActive: true,
      user: { workspaceRoleDefault: "dev" }
    });

    const service = new ProjectService(prisma, auditService, jobs);

    await expect(service.getProjectSettings("project-1", "client-1")).rejects.toMatchObject({
      statusCode: 403,
      code: "project_access_denied"
    });
    await expect(service.getMembers("project-1", "client-1")).rejects.toMatchObject({
      statusCode: 403,
      code: "project_access_denied"
    });
    await expect(service.listTruthApprovers("project-1", "client-1")).rejects.toMatchObject({
      statusCode: 403,
      code: "project_access_denied"
    });
    expect(prisma.project.findUnique).not.toHaveBeenCalled();
    expect(prisma.projectMember.findMany).not.toHaveBeenCalled();
  });

  it("treats active managers and delegated project members as truth approvers in MVP", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.effective.mockResolvedValue([
      { id: "manager-member", userId: "manager-1", projectRole: "manager", canApproveTruthChanges: true },
      { id: "dev-member", userId: "dev-1", projectRole: "dev", canApproveTruthChanges: true }
    ]);
    prisma.projectMember.findFirst
      .mockResolvedValueOnce({ id: "manager-member", projectRole: "manager", canApproveTruthChanges: false })
      .mockResolvedValueOnce({ id: "dev-member", projectRole: "dev", canApproveTruthChanges: true })
      .mockResolvedValueOnce({ id: "client-member", projectRole: "client", canApproveTruthChanges: true });

    const service = new ProjectService(prisma, auditService, jobs, {
      MVP_MODE: true,
      MVP_EQUAL_PROJECT_ACCESS: true,
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai"]
    } as any);

    await expect(service.ensureProjectTruthApprover("project-1", "manager-1")).resolves.toMatchObject({
      authority: "manager",
      delegatedApproverGrantId: null
    });
    await expect(service.ensureProjectTruthApprover("project-1", "dev-1")).resolves.toMatchObject({
      authority: "delegated_truth_approver",
      delegatedApproverGrantId: "dev-member"
    });
    await expect(service.ensureProjectTruthApprover("project-1", "client-1")).rejects.toMatchObject({
      statusCode: 403,
      code: "truth_approver_required"
    });
  });

  it("keeps MVP truth-approval grants manager-controlled", async () => {
    const { prisma, auditService, jobs, locks } = createDeps();
    locks.effective.mockResolvedValueOnce([
      { id: "member-1", userId: "dev-1", projectRole: "dev", canApproveTruthChanges: true }
    ]);
    prisma.projectMember.findFirst
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        isActive: true,
        project: { orgId: "org-1" }
      })
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        isActive: true,
        project: { orgId: "org-1" }
      });
    prisma.projectMember.update
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        canApproveTruthChanges: true,
        isActive: true,
        responsibilities: [],
        user: { id: "dev-1", email: "dev@example.com", displayName: "Dev User", jobTitle: null, isActive: true }
      })
      .mockResolvedValueOnce({
        id: "member-1",
        projectId: "project-1",
        userId: "dev-1",
        projectRole: "dev",
        canApproveTruthChanges: false,
        isActive: true,
        responsibilities: [],
        user: { id: "dev-1", email: "dev@example.com", displayName: "Dev User", jobTitle: null, isActive: true }
      });

    const service = new ProjectService(prisma, auditService, jobs, {
      MVP_MODE: true,
      MVP_EQUAL_PROJECT_ACCESS: true,
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai"]
    } as any);

    await expect(service.grantTruthApprover("project-1", "manager-1", "member-1")).resolves.toMatchObject({
      id: "member-1",
      canApproveTruthChanges: true
    });
    await expect(service.revokeTruthApprover("project-1", "manager-1", "member-1")).resolves.toMatchObject({
      id: "member-1",
      canApproveTruthChanges: false
    });
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "truth_approval_granted" }));
    expect(auditService.recordWithClient).toHaveBeenCalledWith(prisma, expect.objectContaining({ eventType: "truth_approval_revoked" }));
  });
});
