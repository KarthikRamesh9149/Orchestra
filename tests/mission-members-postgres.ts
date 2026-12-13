// Run only through the socket-only cluster in scripts/desktop/mission-decisions.ts --members.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient, ProjectRole } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import type { AppEnv } from "../src/config/env.js";
import { AuthEmailService } from "../src/modules/auth/auth-email.service.js";
import { hashToken } from "../src/lib/auth/jwt.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { authorizeLineage } from "../src/lib/retrieval/lineage.js";

type Result = { status: number; code?: string };
type Request = () => Promise<Result>;

export async function verifyMembers(
  db: PrismaClient,
  options: { databaseUrl: string; installationRoot: string },
  sql: (input: string) => string
) {
  const url = new URL(options.databaseUrl);
  const root = url.searchParams.get("host");
  assert(root && /^\/(?:private\/)?tmp\/orch-dec-[a-zA-Z0-9]+$/.test(root));
  assert.equal(options.installationRoot, join(root, "app"));
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(sql("SELECT count(*) FROM projects").trim(), "0");
  assert.equal(sql("SELECT count(*) FROM communication_connectors").trim(), "0");

  const engine = await createLocalEngine(options);
  try {
    const [runtime] = await engine.context.prisma.$queryRaw<{ role: string; socket: boolean }[]>`
      SELECT current_user AS role, inet_server_addr() IS NULL AS socket`;
    assert.deepEqual(runtime, { role: "decision_runtime", socket: true });
    const org = await db.organization.create({ data: { name: "Membership QA", slug: "membership-qa" } });
    const password = randomUUID() + randomUUID();
    const passwordHash = await hashPassword(password, 4);
    const actor = async (name: string, role: "manager" | "dev" = "dev") => {
      const email = name + "@example.invalid";
      const roles = { globalRole: role === "manager" ? "owner" as const : "member" as const, workspaceRoleDefault: role };
      const user = await db.user.create({ data: {
        orgId: org.id, email, normalizedEmail: email, displayName: name, passwordHash, ...roles
      } });
      const key = { organizationId: org.id, userId: user.id };
      const membership = await db.organizationMembership.upsert({
        where: { organizationId_userId: key }, create: { ...key, ...roles }, update: roles
      });
      const session = await engine.context.services.authService.login({ email, password, sessionMode: "bearer" });
      return { id: user.id, email, membershipId: membership.id, headers: {
        "x-orchestra-local-token": engine.localToken, authorization: `Bearer ${session.accessToken}`
      } };
    };
    const owner = await actor("first", "manager");
    const peer = await actor("second");
    const developer = await actor("delegate");
    const invitee = await actor("invitee");
    const project = await engine.context.services.projectService.createProject({
      name: "Local grant checks", orgId: org.id, actorUserId: owner.id
    });
    const projectId = project.id;
    const path = `/v1/projects/${projectId}`;
    const member = (userId: string) => db.projectMember.findUniqueOrThrow({
      where: { projectId_userId: { projectId, userId } }
    });
    const audits = () => db.auditEvent.count({ where: { projectId, entityType: "project_member" } });
    const request = async (who: typeof owner, method: "POST" | "PATCH" | "DELETE", suffix: string,
      payload?: Record<string, unknown>): Promise<Result> => {
      const response = await engine.app.inject({ method, url: path + suffix, headers: who.headers, payload });
      return { status: response.statusCode, code: response.json().error?.code };
    };
    const add = (who: typeof owner, target: typeof owner, projectRole: ProjectRole) =>
      request(who, "POST", "/members", { email: target.email, projectRole });
    const patch = (who: typeof owner, id: string, fields: Record<string, unknown>) =>
      request(who, "PATCH", "/members/" + id, fields);
    const invite = async (target: typeof owner) => {
      const response = await engine.app.inject({
        method: "POST", url: path + "/join-codes", headers: owner.headers,
        payload: { invitedEmail: target.email, projectRole: "dev", canApproveTruthChanges: true }
      });
      assert.equal(response.statusCode, 200);
      const { code, id, emailDeliveryStatus } = response.json().data;
      assert.equal(emailDeliveryStatus, "manual_required");
      return { code: code as string, id: id as string };
    };
    const redeem = async (target: typeof owner, code: string): Promise<Result> => {
      const response = await engine.app.inject({
        method: "POST", url: "/v1/auth/invitations/redeem",
        headers: { "x-orchestra-local-token": engine.localToken },
        payload: { accountType: "existing", email: target.email, password, code, sessionMode: "bearer" }
      });
      return { status: response.statusCode, code: response.json().error?.code };
    };

    const waitForBlockedQuery = async (pattern: string) => {
      const deadline = Date.now() + 3000;
      for (;;) {
        const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime'
            AND wait_event_type = 'Lock' AND query ILIKE ${pattern}) AS waiting`;
        if (row.waiting) return;
        if (Date.now() > deadline) assert.fail("No blocked query for " + pattern);
        await delay(10);
      }
    };

    // A signed manager creates the workspace, first grant and audit atomically.
    // Native local identities are sessionless but require the same membership.
    const creator = await actor("creator", "manager");
    const create = (who: typeof owner, name: string) => engine.app.inject({
      method: "POST", url: "/v1/projects", headers: who.headers, payload: { name }
    });
    const native = (who: typeof owner, organizationMembershipId = who.membershipId) =>
      withAuthenticatedRequest({ userId: who.id, orgId: org.id, organizationMembershipId }, () =>
        engine.context.services.projectService.createProject({ orgId: org.id, actorUserId: who.id, name: "Native sentinel" }));
    const created = await create(creator, "Signed sentinel");
    assert.equal(created.statusCode, 200);
    const nativeProject = await native(creator);
    for (const id of [created.json().data.id, nativeProject.id]) {
      const grant = await db.projectMember.findFirstOrThrow({ where: { projectId: id, userId: creator.id } });
      assert.equal(grant.projectRole, "manager");
      assert(grant.isActive && grant.canApproveTruthChanges && grant.truthApprovalGrantedByUserId === creator.id);
      assert.equal(await db.auditEvent.count({ where: {
        orgId: org.id, projectId: id, actorUserId: creator.id, entityId: id, eventType: "project_created"
      } }), 1);
    }
    const creationState = async () => Promise.all([
      db.project.count(), db.projectMember.count(), db.auditEvent.count({ where: { eventType: "project_created" } })
    ]);
    const expected = await creationState();
    assert.equal((await create(developer, "Denied sentinel")).statusCode, 403);
    await assert.rejects(native(developer), { statusCode: 403 });
    await assert.rejects(native(creator, developer.membershipId), { statusCode: 403 });
    assert.deepEqual(await creationState(), expected);
    sql("REVOKE INSERT ON audit_events FROM decision_runtime");
    try {
      assert.equal((await create(creator, "Failed audit sentinel")).statusCode, 500);
    } finally {
      sql("GRANT INSERT ON audit_events TO decision_runtime");
    }
    assert.deepEqual(await creationState(), expected);
    for (const loss of ["demotion", "logout"] as const) {
      const pending: ReturnType<typeof create>[] = [];
      await db.$transaction(async tx => {
        await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        pending.push(create(creator, "Delayed " + loss));
        await waitForBlockedQuery("%INSERT INTO%audit_events%");
        if (loss === "demotion") {
          await tx.organizationMembership.update({ where: { id: creator.membershipId }, data: { workspaceRoleDefault: "dev" } });
        } else {
          await tx.refreshToken.updateMany({ where: { userId: creator.id }, data: { revokedAt: new Date() } });
        }
      }, { timeout: 10000 });
      const denied = await pending[0];
      assert.equal(denied.statusCode, loss === "demotion" ? 403 : 401);
      assert.equal(denied.json().data, null);
      assert.deepEqual(await creationState(), expected);
      if (loss === "demotion") {
        await db.organizationMembership.update({ where: { id: creator.membershipId }, data: { workspaceRoleDefault: "manager" } });
      }
    }
    console.log("PASS signed and sessionless manager creation. Audit failure, demotion and logout left no project, grant or audit");

    // Start each signed request only once its predecessor is demonstrably waiting
    // on the project lock. The test never infers a collision from a fixed sleep.
    const contend = async (requests: Request[], beforeRelease?: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      const pending: Array<Promise<Result>> = [];
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;
        for (const start of requests) {
          pending.push(start());
          const deadline = Date.now() + 3000;
          for (;;) {
            const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
                AND query ILIKE '%FROM projects%FOR UPDATE%'`;
            if (row.waiting === pending.length) break;
            if (Date.now() > deadline) {
              const states = await Promise.all(pending.map(p => Promise.race([p.then(r => r.status), delay(5, "waiting")])));
              assert.fail(`Expected ${pending.length} blocked grants, saw ${row.waiting}, results ${states}`);
            }
            await delay(10);
          }
        }
        await beforeRelease?.(tx);
      }, { timeout: 10000 });
      return Promise.all(pending);
    };

    // Use a separate project, the real signed route, and an exclusively
    // synthetic mail transport. Never send a message or read a host vault.
    const deliveryOwner = await actor("delivery-owner", "manager");
    const fixture = await engine.context.services.projectService.createProject({
      name: "Invitation checks", orgId: org.id, actorUserId: deliveryOwner.id
    });
    const deliveryPath = "/v1/projects/" + fixture.id;
    const reader = await actor("settings-reader");
    await db.projectMember.create({ data: { projectId: fixture.id, userId: reader.id, projectRole: "dev" } });
    const connector = await db.communicationConnector.create({ data: {
      projectId: fixture.id, provider: "gmail", status: "connected", accountLabel: "fixture@example.invalid",
      credentialsRef: "fixture-reference", createdBy: deliveryOwner.id
    } });
    const service = engine.context.services.projectService;
    const previousMail = Reflect.get(service, "authEmailService");
    const failures: string[] = [];
    const clientProject = await engine.context.services.projectService.createProject({
      name: "Client roster sentinel", orgId: org.id, actorUserId: deliveryOwner.id
    });
    await db.projectMember.create({ data: { projectId: clientProject.id, userId: reader.id, projectRole: "client" } });
    await db.projectMember.create({ data: { projectId: fixture.id, userId: peer.id, projectRole: "manager",
      roleInProject: "inactive roster sentinel", isActive: false, weeklyCapacityHours: 17, allocationPercent: 79 } });
    const summary = await engine.app.inject({ method: "GET", url: "/v1/projects", headers: reader.headers });
    assert.equal(summary.statusCode, 200);
    const projects = summary.json().data;
    if (projects.length !== 1 || projects[0].projectRole !== "dev" || projects[0].id !== fixture.id ||
        /sentinel|members|weeklyCapacityHours|allocationPercent|truthApproval/i.test(summary.body)) {
      failures.push("project list disclosed other grants or hid viewer role");
    } else console.log("PASS mixed-role project list exposed only the active internal viewer summary");
    const managerList = await engine.app.inject({ method: "GET", url: "/v1/projects", headers: deliveryOwner.headers });
    assert.equal(managerList.statusCode, 200);
    if (managerList.json().data.some((item: { projectRole: string }) => item.projectRole !== "manager")) {
      failures.push("missing manager role in list");
    }
    const deliveries: string[] = [];
    let onStage = async (_stage: string) => {};
    let missingCredential = false;
    const mail = new AuthEmailService(engine.context.prisma,
      { GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture" } as AppEnv,
      async url => {
        if (String(url) === "https://oauth2.googleapis.com/token") {
          deliveries.push("refresh");
          await onStage("refresh");
          return Response.json({ access_token: "fixture-refreshed", expires_in: 3600 });
        }
        assert.equal(String(url), "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
        deliveries.push("send");
        await onStage("send");
        return Response.json({ id: "fixture-sent" });
      },
      {
        async getCredential() {
          deliveries.push("vault");
          await onStage("vault");
          if (missingCredential) return null;
          return { accessToken: "fixture-old", refreshToken: "fixture-refresh", expiryDate: 1,
            scope: "https://www.googleapis.com/auth/gmail.send", emailAddress: connector.accountLabel };
        },
        async putCredential() {
          deliveries.push("storage");
          await onStage("storage");
          return { ref: connector.credentialsRef! };
        }
      });
    const deliveryMember = { projectId_userId: { projectId: fixture.id, userId: deliveryOwner.id } };
    const submitInvite = (invitedEmail: string) => engine.app.inject({
      method: "POST", url: deliveryPath + "/join-codes", headers: deliveryOwner.headers,
      payload: { invitedEmail, projectRole: "dev" }
    });
    const auditCount = (eventType: string) => db.auditEvent.count({ where: { eventType, projectId: fixture.id } });
    Reflect.set(service, "authEmailService", mail);
    try {
      for (const stage of ["vault", "refresh", "storage", "send", "fallback", "logout", "audit"] as const) {
        deliveries.length = 0;
        const invitedEmail = stage + "@example.invalid";
        const where = { projectId: fixture.id, invitedEmail };
        const auditsBefore = await auditCount("team_invite_email_sent");
        const createdBefore = await auditCount("team_invite_created");
        let changed = false;
        let blockedAudit: Promise<void> | undefined;
        missingCredential = stage === "fallback";
        const target = stage === "audit" || stage === "logout" ? "send" : stage === "fallback" ? "vault" : stage;
        onStage = async moment => {
          if (moment !== target) return;
          if (stage === "vault" || stage === "send" || stage === "fallback") {
            assert.equal((await db.projectJoinCode.updateMany({ where, data: { revokedAt: new Date() } })).count, 1);
          } else if (stage === "refresh") {
            await db.communicationConnector.update({ where: { id: connector.id }, data: { credentialsRef: "rotated" } });
          } else if (stage === "storage") {
            await db.projectMember.update({ where: deliveryMember, data: { projectRole: "dev" } });
          } else if (stage === "logout") {
            // Pause only the delivery audit, after the issuance audit has committed.
            let signal!: () => void;
            const locked = new Promise<void>(resolve => { signal = resolve; });
            blockedAudit = db.$transaction(async tx => {
              await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
              signal();
              await waitForBlockedQuery("%INSERT INTO%audit_events%");
              await tx.refreshToken.updateMany({ where: { userId: deliveryOwner.id }, data: { revokedAt: new Date() } });
            }, { timeout: 10000 });
            await Promise.race([locked, blockedAudit]);
          } else {
            sql("REVOKE INSERT ON audit_events FROM decision_runtime");
          }
          changed = true;
        };
        const result = await submitInvite(invitedEmail).finally(() => {
          if (stage === "audit") sql("GRANT INSERT ON audit_events TO decision_runtime");
        });
        await blockedAudit;
        assert(changed, "Expected synthetic " + stage + " wait");
        const expected = ["vault", "refresh", "storage", "send"];
        const limit = expected.indexOf(target) + 1;
        const after = await db.projectJoinCode.findFirstOrThrow({ where });
        assert.equal(await auditCount("team_invite_created"), createdBefore + 1);
        if (!(stage === "audit" ? result.statusCode === 500 : [401, 403, 410].includes(result.statusCode)) ||
            deliveries.join() !== expected.slice(0, limit).join() || after.emailDeliveryStatus !== "pending" ||
            await auditCount("team_invite_email_sent") !== auditsBefore || result.body.includes(invitedEmail) ||
            result.json().data?.code) failures.push("delivery " + stage + " returned " + result.statusCode + " after " + deliveries.join());
        else console.log("PASS invitation stopped at " + stage + " without stale secret disclosure or partial delivery metadata");
        if (stage === "refresh") await db.communicationConnector.update({
          where: { id: connector.id }, data: { credentialsRef: connector.credentialsRef }
        });
        if (stage === "storage") await db.projectMember.update({ where: deliveryMember, data: { projectRole: "manager" } });
        if (stage === "logout") {
          const session = await engine.context.services.authService.login({ email: deliveryOwner.email, password, sessionMode: "bearer" });
          deliveryOwner.headers.authorization = "Bearer " + session.accessToken;
        }
      }
      deliveries.length = 0;
      onStage = async () => {};
      const sent = await submitInvite("delivered@example.invalid");
      assert.equal(sent.statusCode, 200);
      assert.equal(sent.json().data.emailDeliveryStatus, "sent");
      assert.deepEqual(deliveries, ["vault", "refresh", "storage", "send"]);
      console.log("PASS live invitation used only the synthetic vault, refresh, storage and mail transport");
    } finally {
      Reflect.set(service, "authEmailService", previousMail);
    }

    const getTeam = (who: typeof owner, suffix: string) =>
      engine.app.inject({ method: "GET", url: deliveryPath + suffix, headers: who.headers });
    const internal = ["", "/truth-approvers", "/settings", "/members"];
    const teamRoutes = [...internal, "/settings/bundle", "/join-codes", "/audit-events"];
    for (const suffix of teamRoutes) {
      assert.equal((await getTeam(deliveryOwner, suffix)).statusCode, 200, suffix);
      assert.equal((await getTeam(reader, suffix)).statusCode, internal.includes(suffix) ? 200 : 403, suffix);
      const client = await engine.app.inject({
        method: "GET", url: "/v1/projects/" + clientProject.id + suffix, headers: reader.headers
      });
      assert.equal(client.statusCode, 403, suffix);
    }
    for (const status of ["paused", "archived"] as const) {
      await db.project.update({ where: { id: fixture.id }, data: { status } });
      for (const suffix of teamRoutes) {
        const response = await getTeam(deliveryOwner, suffix);
        assert.equal(response.statusCode, status === "paused" ? 200 : 403, suffix);
        if (status === "archived") assert.equal(response.json().data, null);
      }
    }
    await db.project.update({ where: { id: fixture.id }, data: { status: "active" } });
    console.log("PASS seven signed team reads respected manager, developer, client, paused and archived boundaries");

    // A table lock on projects would stall the initial HTTP authorization.
    // Pause exactly after the real detail read, then withdraw the live grant.
    const original = engine.context.prisma;
    assert.equal(Reflect.get(service, "prisma"), original);
    let detailRevoked = false;
    const hooked = original.$extends({ query: { project: {
      async findUniqueOrThrow({ args, query }) {
        const row = await query(args);
        assert.equal(row.id, fixture.id);
        await db.projectMember.update({ where: deliveryMember, data: { isActive: false } });
        detailRevoked = true;
        return row;
      }
    } } });
    Reflect.set(service, "prisma", hooked);
    try {
      const blocked = await getTeam(deliveryOwner, "");
      assert(detailRevoked);
      assert.equal(blocked.statusCode, 403);
      assert.equal(blocked.json().data, null);
      assert(!blocked.body.includes(fixture.name));
    } finally {
      Reflect.set(service, "prisma", original);
      await db.projectMember.update({ where: deliveryMember, data: { isActive: true } });
    }
    console.log("PASS a project grant withdrawn after the detail query withheld the entire signed response");
    const patchSettings = (name: string) => engine.app.inject({
      method: "PATCH", url: deliveryPath + "/settings", headers: deliveryOwner.headers,
      payload: { name, slug: "fixture-workspace" }
    });
    assert.equal((await patchSettings("Verified workspace")).statusCode, 200);
    const beforeSettings = await db.project.findUniqueOrThrow({ where: { id: fixture.id } });
    const settingsAudits = await auditCount("workspace.settings_updated");
    assert.equal(settingsAudits, 1);
    for (const suffix of ["/join-codes", "/settings/bundle", "/members", "/truth-approvers", "/audit-events", "/settings"]) {
      const pending: ReturnType<typeof getTeam>[] = [];
      await db.$transaction(async tx => {
        if (suffix === "/settings") await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        else if (suffix === "/audit-events") await tx.$executeRaw`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
        else if (suffix === "/members" || suffix === "/truth-approvers")
          await tx.$executeRaw`LOCK TABLE project_responsibilities IN ACCESS EXCLUSIVE MODE`;
        else await tx.$executeRaw`LOCK TABLE project_join_codes IN ACCESS EXCLUSIVE MODE`;
        const table = suffix === "/settings" || suffix === "/audit-events" ? "%audit_events%"
          : suffix === "/members" || suffix === "/truth-approvers" ? "%project_responsibilities%" : "%project_join_codes%";
        pending.push(suffix === "/settings" ? patchSettings("Must roll back") : getTeam(deliveryOwner, suffix));
        await waitForBlockedQuery(table);
        if (suffix === "/audit-events") {
          await tx.projectMember.update({ where: deliveryMember, data: { projectRole: "dev" } });
        } else if (suffix === "/truth-approvers") {
          await tx.organizationMembership.update({ where: { id: deliveryOwner.membershipId }, data: { workspaceRoleDefault: "client" } });
        } else if (suffix === "/settings") {
          await tx.refreshToken.updateMany({ where: { userId: deliveryOwner.id }, data: { revokedAt: new Date() } });
        } else {
          await tx.projectMember.update({ where: deliveryMember, data: { isActive: false } });
        }
      }, { timeout: 10000 });
      const response = await pending[0];
      if (![401, 403].includes(response.statusCode) || response.json().data !== null || response.body.includes("@example.invalid")) {
        failures.push(suffix + " returned " + response.statusCode);
      } else console.log("PASS late authority loss blocked signed " + suffix);
      if (suffix === "/truth-approvers") {
        await db.organizationMembership.update({ where: { id: deliveryOwner.membershipId }, data: { workspaceRoleDefault: "manager" } });
      } else if (suffix !== "/settings") {
        await db.projectMember.update({ where: deliveryMember, data: { isActive: true, projectRole: "manager" } });
      }
    }
    if ((await db.project.findUniqueOrThrow({ where: { id: fixture.id } })).name !== beforeSettings.name ||
        await auditCount("workspace.settings_updated") !== settingsAudits) failures.push("settings or audit survived logout");
    assert.deepEqual(failures, []);
    assert.deepEqual(await db.project.findUniqueOrThrow({ where: { id: fixture.id } }), beforeSettings);
    console.log("PASS blocked settings audit and changes rolled back together on signed logout");

    const first = await member(owner.id);
    assert.equal((await add(owner, developer, "dev")).status, 200);
    const delegate = await member(developer.id);
    const grant = () => request(owner, "POST", "/truth-approvers", { memberId: delegate.id });
    assert.equal((await grant()).status, 200);
    assert.equal((await add(owner, developer, "dev")).status, 200);
    assert.equal((await member(developer.id)).canApproveTruthChanges, true);
    assert.equal((await patch(owner, delegate.id, { projectRole: "manager" })).status, 200);
    assert.equal((await add(owner, developer, "dev")).status, 200);
    assert.equal((await member(developer.id)).canApproveTruthChanges, true);
    assert.equal((await add(developer, developer, "manager")).status, 403);
    const before = await audits();
    for (const result of [await add(owner, owner, "dev"), await add(owner, owner, "client"),
      await patch(owner, first.id, { isActive: false })]) {
      assert.deepEqual(result, { status: 409, code: "project_final_manager_required" });
    }
    assert.deepEqual(await member(owner.id), first);
    assert.equal(await audits(), before);
    console.log("PASS signed POST and PATCH preserved the last manager and a legitimate delegation");

    assert.equal((await add(owner, developer, "client")).status, 200);
    const client = await member(developer.id);
    assert.equal(client.canApproveTruthChanges, false);
    assert.equal(client.truthApprovalRevokedByUserId, owner.id);
    assert.equal((await grant()).status, 403);
    assert.equal((await patch(owner, delegate.id, { projectRole: "dev" })).status, 200);
    assert.equal((await member(developer.id)).canApproveTruthChanges, false);
    assert.equal((await grant()).status, 200);
    assert.equal((await request(owner, "DELETE", "/truth-approvers/" + delegate.id)).status, 200);
    assert.equal((await member(developer.id)).canApproveTruthChanges, false);
    console.log("PASS client conversion cleared the grant, restoring developer access did not resurrect it");

    assert.equal((await add(owner, peer, "manager")).status, 200);
    const second = await member(peer.id);
    for (const table of ["user", "membership"]) {
      const set = async (isActive: boolean) => table === "user"
        ? db.user.update({ where: { id: peer.id }, data: { isActive } })
        : db.organizationMembership.update({ where: { id: peer.membershipId }, data: { isActive } });
      await set(false);
      assert.equal((await add(owner, owner, "dev")).code, "project_final_manager_required");
      await set(true);
    }
    console.log("PASS inactive users and inactive organization memberships cannot keep a project manageable");

    // Change the live workspace authority after signed dispatch, while
    // keeping both the existing project grant and the old bearer session.
    const groups = [[{ kind: "project", id: projectId }], []];
    const permitted = () => authorizeLineage(engine.context.prisma, projectId, peer.id, groups);
    assert.deepEqual(await permitted(), [true, true]);
    const [lostManager] = await contend([() => add(peer, developer, "manager")], tx =>
      tx.organizationMembership.update({ where: { id: peer.membershipId }, data: { workspaceRoleDefault: "client" } }));
    assert.deepEqual(lostManager, { status: 403, code: "manager_access_required" });
    assert.equal((await member(developer.id)).projectRole, "dev");
    assert.equal((await add(owner, owner, "dev")).code, "project_final_manager_required");
    for (const projectRole of ["manager", "dev"] as const) {
      await db.projectMember.update({ where: { id: second.id }, data: { projectRole } });
      assert.deepEqual(await permitted(), [false, false]);
      for (const suffix of ["/v1/ask", "/messages/stream/v1", "/sessions", "/sessions/" + randomUUID() + "/messages"]) {
        const get = suffix.startsWith("/sessions");
        const response = await engine.app.inject({
          method: get ? "GET" : "POST", url: path + "/socrates" + suffix, headers: peer.headers,
          ...(get ? {} : { payload: { question: "Describe the signed fixture." } })
        });
        assert.equal(response.statusCode, 403, projectRole + " " + suffix);
        assert.equal(response.json().error.code, "client_internal_access_forbidden");
      }
    }
    await db.projectMember.update({ where: { id: second.id }, data: { projectRole: "manager" } });
    await db.organizationMembership.update({ where: { id: peer.membershipId }, data: { workspaceRoleDefault: "dev" } });
    assert.deepEqual(await permitted(), [true, true]);
    const listed = await engine.app.inject({ method: "GET", url: path + "/socrates/sessions", headers: peer.headers });
    assert.equal(listed.statusCode, 200);
    console.log("PASS workspace client demotion blocked waiting grants, V1 ask, stream, both history routes and live lineage for managers and developers");

    const beforeRace = await audits();
    const race = await contend([
      () => patch(owner, first.id, { projectRole: "dev" }),
      () => patch(peer, second.id, { projectRole: "dev" })
    ]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    assert.equal(race.find(r => r.status === 409)?.code, "project_final_manager_required");
    assert.equal(await db.projectMember.count({ where: { projectId, projectRole: "manager", isActive: true } }), 1);
    assert.equal(await audits(), beforeRace + 1);
    assert.equal((await member(owner.id)).canApproveTruthChanges, false, "No automatic self-grant after demotion");
    assert.equal((await patch(peer, first.id, { projectRole: "manager" })).status, 200);
    console.log("PASS two concurrent signed demotions committed one change and one audit, one manager remained");

    const stale = await contend([
      () => add(owner, peer, "dev"),
      () => patch(peer, delegate.id, { projectRole: "manager" })
    ]);
    assert.deepEqual(stale.map(r => r.status), [200, 403]);
    assert.equal((await member(developer.id)).projectRole, "dev");
    console.log("PASS stale manager authority after a concurrent POST could not grant another manager");

    const invitation = await invite(invitee);
    const invited = await contend([
      () => add(owner, invitee, "manager"),
      () => redeem(invitee, invitation.code)
    ]);
    assert.deepEqual(invited.map(r => r.status), [200, 409]);
    assert.equal(invited[1].code, "invite_already_member");
    assert.equal((await member(invitee.id)).projectRole, "manager");
    assert.equal((await db.projectJoinCode.findUniqueOrThrow({ where: { id: invitation.id } })).useCount, 0);
    assert.equal(await db.projectJoinCodeRedemption.count({ where: { joinCodeId: invitation.id } }), 0);
    assert.ok((await db.projectJoinCode.findUniqueOrThrow({ where: { id: invitation.id } })).revokedAt);
    const toRevoke = await invite(invitee);
    assert.equal((await request(owner, "POST", "/join-codes/" + toRevoke.id + "/revoke")).status, 200);
    const newcomer = await actor("newcomer");
    const fresh = await invite(newcomer);
    assert.equal((await redeem(newcomer, fresh.code)).status, 200);
    assert.equal((await member(newcomer.id)).canApproveTruthChanges, true);
    console.log("PASS signed manual add beat simultaneous invitation redemption, a fresh delegation succeeded");

    const removed = await actor("removed");
    const old = await invite(removed);
    assert.equal((await add(owner, removed, "dev")).status, 200);
    const manual = await member(removed.id);
    const beforeRemoval = await invite(removed);
    const collision = await contend([
      () => patch(owner, manual.id, { isActive: false }),
      () => redeem(removed, beforeRemoval.code)
    ]);
    assert.deepEqual(collision.map(result => result.status), [200, 410]);
    const removedMember = await member(removed.id);
    assert.equal(removedMember.isActive, false);
    assert.equal(removedMember.canApproveTruthChanges, false);
    for (const ticket of [old, beforeRemoval]) {
      const row = await db.projectJoinCode.findUniqueOrThrow({ where: { id: ticket.id } });
      assert.equal(row.revokedBy, owner.id);
      assert.ok(row.revokedAt);
      assert.equal(row.useCount, 0);
      assert.deepEqual(await redeem(removed, ticket.code), { status: 410, code: "join_code_unavailable" });
    }
    // A previously deployed server may have left the old invitation open.
    await db.projectJoinCode.update({ where: { id: old.id }, data: { revokedAt: null, revokedBy: null } });
    assert.deepEqual(await redeem(removed, old.code), { status: 410, code: "join_code_unavailable" });
    assert.deepEqual(await member(removed.id), removedMember);
    assert.equal(await db.projectJoinCodeRedemption.count({ where: { userId: removed.id } }), 0);
    const renewed = await invite(removed);
    assert.equal((await redeem(removed, renewed.code)).status, 200);
    assert.equal((await member(removed.id)).isActive, true);
    assert.equal((await member(removed.id)).canApproveTruthChanges, true);
    console.log("PASS pre-add, pre-removal and legacy invitations could not reactivate a removed user. A deliberate new invitation worked");

    const blocked = await actor("suspended", "manager");
    const otherProject = await engine.context.services.projectService.createProject({
      name: "Unrelated suspended authority", orgId: org.id, actorUserId: blocked.id
    });
    const targeted = await invite(blocked);
    const sessionsBefore = await db.refreshToken.count({ where: { userId: blocked.id } });
    const [noRedemption, noManualGrant] = await contend([
      () => redeem(blocked, targeted.code),
      () => add(owner, blocked, "manager")
    ], tx => tx.organizationMembership.update({ where: { id: blocked.membershipId }, data: { isActive: false } }));
    assert.deepEqual(noRedemption, { status: 403, code: "auth_membership_inactive" });
    assert.deepEqual(noManualGrant, { status: 404, code: "project_member_user_not_found" });
    assert.deepEqual(await db.organizationMembership.findUniqueOrThrow({
      where: { id: blocked.membershipId }, select: { isActive: true, globalRole: true, workspaceRoleDefault: true }
    }), { isActive: false, globalRole: "owner", workspaceRoleDefault: "manager" });
    assert.equal(await db.projectMember.count({ where: { projectId, userId: blocked.id } }), 0);
    assert.equal(await db.projectMember.count({ where: { projectId: otherProject.id, userId: blocked.id, isActive: true } }), 1);
    assert.equal((await engine.app.inject({ method: "GET", url: "/v1/projects/" + otherProject.id, headers: blocked.headers })).statusCode, 401);
    assert.equal(await db.refreshToken.count({ where: { userId: blocked.id } }), sessionsBefore);
    assert.equal(await db.projectJoinCodeRedemption.count({ where: { joinCodeId: targeted.id } }), 0);
    assert.equal((await db.projectJoinCode.findUniqueOrThrow({ where: { id: targeted.id } })).useCount, 0);
    console.log("PASS suspended owner with another live project stayed suspended after concurrent redemption and manual addition");

    const pendingUser = await actor("pending");
    const pendingInvite = await invite(pendingUser);
    const [demoted, denied] = await contend([
      () => patch(invitee, first.id, { projectRole: "dev" }),
      () => redeem(pendingUser, pendingInvite.code)
    ]);
    assert.equal(demoted.status, 200);
    assert.equal(denied.status, 403);
    assert.equal(await db.projectMember.count({ where: { projectId, userId: pendingUser.id } }), 0);
    assert.equal((await db.projectJoinCode.findUniqueOrThrow({ where: { id: pendingInvite.id } })).useCount, 0);
    assert.equal((await patch(invitee, first.id, { projectRole: "manager" })).status, 200);
    console.log("PASS an invitation could not grant access after its issuing manager was demoted");

    const beforeDenials = await audits();
    const unchanged = await member(developer.id);
    const [suspended] = await contend([grant], tx =>
      tx.organizationMembership.update({ where: { id: owner.membershipId }, data: { isActive: false } }));
    assert.equal(suspended.status, 403);
    await db.organizationMembership.update({ where: { id: owner.membershipId }, data: { isActive: true } });
    const [inactive] = await contend([grant], tx =>
      tx.user.update({ where: { id: owner.id }, data: { isActive: false } }));
    assert.equal(inactive.status, 403);
    await db.user.update({ where: { id: owner.id }, data: { isActive: true } });
    const [archived] = await contend([grant], tx =>
      tx.project.update({ where: { id: projectId }, data: { status: "archived" } }));
    assert.equal(archived.status, 403);
    await db.project.update({ where: { id: projectId }, data: { status: "active" } });
    const [revoked] = await contend([grant], tx =>
      tx.refreshToken.updateMany({ where: { userId: owner.id, revokedAt: null }, data: { revokedAt: new Date() } }));
    assert.deepEqual(revoked, { status: 401, code: "session_revoked" });
    assert.deepEqual(await member(developer.id), unchanged);
    assert.equal(await audits(), beforeDenials);
    console.log("PASS active organization, user, project and session rechecked after contention with no effects");

    sql("REVOKE INSERT ON audit_events FROM decision_runtime");
    try {
      assert.equal((await add(invitee, developer, "manager")).status, 500);
    } finally {
      sql("GRANT INSERT ON audit_events TO decision_runtime");
    }
    assert.deepEqual(await member(developer.id), unchanged);
    assert.equal(await audits(), beforeDenials);
    console.log("PASS a failed audit insert rolled back the grant");

    // Also revoke after the business write starts, while its audit is blocked.
    const pending: Array<Promise<Result>> = [];
    await db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
      pending.push(add(invitee, developer, "manager"));
      const deadline = Date.now() + 3000;
      for (;;) {
        const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
              AND query ILIKE '%INSERT INTO%audit_events%') AS waiting`;
        if (row.waiting) break;
        if (Date.now() > deadline) assert.fail("The grant did not reach its audit write");
        await delay(10);
      }
      await tx.refreshToken.updateMany({ where: { userId: invitee.id, revokedAt: null }, data: { revokedAt: new Date() } });
    }, { timeout: 10000 });
    assert.deepEqual((await Promise.all(pending))[0], { status: 401, code: "session_revoked" });
    assert.deepEqual(await member(developer.id), unchanged);
    assert.equal(await audits(), beforeDenials);
    console.log("PASS logout during a blocked audit rolled back the grant and its audit");

    // All rows below have project assignments. Only the live intersection of
    // account, workspace, project and grant can support a current approval.
    const lead = await actor("team-lead", "manager");
    const standby = await actor("standby");
    const portal = await actor("portal");
    const team = await engine.context.services.projectService.createProject({
      name: "Effective approvals", orgId: org.id, actorUserId: lead.id
    });
    const teamPath = "/v1/projects/" + team.id;
    const teamCall = (method: "GET" | "POST" | "PATCH" | "DELETE", route: string,
      payload?: Record<string, unknown>) => engine.app.inject({ method, url: teamPath + route, headers: lead.headers, payload });
    const read = async (route: string) => {
      const response = await teamCall("GET", route);
      assert.equal(response.statusCode, 200, route);
      return response.json().data;
    };
    const workspace = (target: typeof lead, workspaceRoleDefault: "manager" | "dev" | "client") =>
      db.organizationMembership.update({ where: { id: target.membershipId }, data: { workspaceRoleDefault } });
    const rosterIds = (rows: { userId: string }[]) => rows.map(row => row.userId).sort();
    const verifyRoster = async (eligible: string[], managers: number) => {
      const expectedIds = [...eligible].sort();
      const members = await read("/members");
      const settings = await read("/settings");
      const bundle = await read("/settings/bundle");
      for (const rows of [members.members, bundle.members]) {
        assert.deepEqual(rosterIds(rows.filter((m: { canApproveTruthChanges: boolean }) => m.canApproveTruthChanges)), expectedIds);
      }
      assert.deepEqual(rosterIds(bundle.approvers), expectedIds);
      assert.deepEqual(rosterIds(await read("/truth-approvers")), expectedIds);
      assert.equal(settings.managerSummary.count, managers);
      assert.deepEqual(bundle.settings.managerSummary, settings.managerSummary);
      if (managers === 1) assert.equal(settings.owner.userId, lead.id);
    };
    const worker = await teamCall("POST", "/members", { email: standby.email, projectRole: "dev" });
    assert.equal(worker.statusCode, 200);
    const workerId = worker.json().data.id;
    const delegateWorker = () => teamCall("POST", "/truth-approvers", { memberId: workerId });
    assert.equal((await delegateWorker()).json().data.canApproveTruthChanges, true);
    const home = await db.organization.create({ data: { name: "Other organization", slug: "audit-home" } });
    const cross = await db.user.create({ data: { email: "cross@example.invalid", normalizedEmail: "cross@example.invalid",
      orgId: home.id, globalRole: "owner", workspaceRoleDefault: "manager", displayName: "Cross organization" } });
    const crossMembership = await db.organizationMembership.create({ data: { userId: cross.id, organizationId: org.id,
      globalRole: "member", workspaceRoleDefault: "dev" } });
    await db.projectMember.create({ data: { projectId: team.id, userId: cross.id, projectRole: "manager",
      joinedAt: new Date("2000-01-01T00:00:00Z") } });
    await db.auditEvent.create({ data: { orgId: org.id, projectId: team.id, actorUserId: cross.id,
      eventType: "test.current_role", entityType: "project", entityId: team.id, payloadJson: {} } });
    const auditActor = async () => (await read("/audit-events?eventType=test.current_role"))[0].actor;
    assert.equal((await auditActor()).workspaceRoleDefault, "dev");
    assert.equal((await auditActor()).workspaceRoleAsOf, "current");
    await verifyRoster([lead.id, standby.id, cross.id], 2);
    await db.organizationMembership.update({ where: { id: crossMembership.id }, data: { isActive: false } });
    assert.equal((await auditActor()).workspaceRoleDefault, null);
    await verifyRoster([lead.id, standby.id], 1);
    await db.organizationMembership.update({ where: { id: crossMembership.id }, data: { isActive: true } });
    await db.user.update({ where: { id: cross.id }, data: { isActive: false } });
    assert.equal((await auditActor()).workspaceRoleDefault, null);
    await verifyRoster([lead.id, standby.id], 1);
    await db.user.update({ where: { id: cross.id }, data: { isActive: true } });
    await db.organizationMembership.update({ where: { id: crossMembership.id }, data: { workspaceRoleDefault: "client" } });
    assert.equal((await auditActor()).workspaceRoleDefault, "client");
    await verifyRoster([lead.id, standby.id], 1);
    const refreshed = await teamCall("PATCH", "/settings", { name: "Check live ownership" });
    assert.equal(refreshed.json().data.owner.userId, lead.id);
    await db.project.update({ where: { id: team.id }, data: { status: "paused" } });
    await verifyRoster([], 1);
    await db.project.update({ where: { id: team.id }, data: { status: "active" } });
    console.log("PASS workspace-scoped audit metadata, settings, badges and current approvers excluded stale grants and paused approval");

    const spaces = async (who: typeof lead) => {
      const response = await engine.app.inject({ method: "GET", url: "/v1/me/workspaces", headers: who.headers });
      assert.equal(response.statusCode, 200);
      return response.json().data;
    };
    assert.equal((await spaces(standby))[0].canApproveTruthChanges, true);
    await workspace(standby, "client");
    await verifyRoster([lead.id], 1);
    assert.deepEqual(await spaces(standby), []);
    const switched = await engine.app.inject({ method: "POST", url: "/v1/me/workspaces/switch",
      headers: standby.headers, payload: { projectId: team.id } });
    assert.equal(switched.statusCode, 403);
    await workspace(portal, "client");
    const beforeClient = await db.auditEvent.count({ where: { projectId: team.id } });
    for (const denied of [
      await teamCall("POST", "/members", { email: portal.email, projectRole: "dev" }),
      await teamCall("POST", "/members", { email: standby.email, projectRole: "manager" }),
      await teamCall("PATCH", "/members/" + workerId, { projectRole: "manager" }),
      await delegateWorker()
    ]) {
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.json().error.code, "client_internal_access_forbidden");
    }
    assert.equal(await db.auditEvent.count({ where: { projectId: team.id } }), beforeClient);
    const revokedWorker = await teamCall("DELETE", "/truth-approvers/" + workerId);
    assert.equal(revokedWorker.statusCode, 200);
    assert.equal(revokedWorker.json().data.canApproveTruthChanges, false);
    assert.equal((await db.projectMember.findUniqueOrThrow({ where: { id: workerId } })).canApproveTruthChanges, false);
    assert.equal((await teamCall("PATCH", "/members/" + workerId, { projectRole: "client" })).statusCode, 200);
    const assigned = await teamCall("POST", "/members", { email: portal.email, projectRole: "client" });
    assert.equal(assigned.statusCode, 200);
    const portalMember = assigned.json().data.id;
    const actualClient = (await spaces(portal))[0];
    assert.equal(actualClient.role, "client");
    assert.equal(actualClient.canApproveTruthChanges, false);
    assert.equal((await teamCall("PATCH", "/members/" + portalMember, { isActive: false })).statusCode, 200);
    assert.equal((await teamCall("PATCH", "/members/" + portalMember, { isActive: true, projectRole: "dev" })).statusCode, 403);
    assert.equal((await teamCall("PATCH", "/members/" + portalMember, { isActive: true, projectRole: "client" })).statusCode, 200);
    console.log("PASS client-only actors could not receive internal grants, delegate or switch. Revocation, client grants and removal worked");

    const mover = await actor("workspace-mover");
    const destination = await db.organizationMembership.create({ data: {
      organizationId: home.id, userId: mover.id, globalRole: "member", workspaceRoleDefault: "dev"
    } });
    const remote = await db.project.create({ data: {
      orgId: home.id, name: "Destination", slug: "destination", status: "active", createdBy: cross.id,
      members: { create: [
        { userId: cross.id, projectRole: "manager" },
        { userId: mover.id, projectRole: "dev", canApproveTruthChanges: true }
      ] }
    } });
    const remoteGrant = { projectId_userId: { projectId: remote.id, userId: mover.id } };
    const switchRequest = () => engine.app.inject({
      method: "POST", url: "/v1/me/workspaces/switch", headers: mover.headers, payload: { projectId: remote.id }
    });
    const switchEvent = { actorUserId: mover.id, eventType: "workspace.switched", projectId: remote.id };
    const refresh = { userId: mover.id, revokedAt: null };
    for (const loss of ["workspace", "source", "project", "approval", "archive", "logout"] as const) {
      const inFlight: ReturnType<typeof switchRequest>[] = [];
      await db.$transaction(async tx => {
        await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        inFlight.push(switchRequest());
        await waitForBlockedQuery("%INSERT INTO%audit_events%");
        if (loss === "workspace") {
          await tx.organizationMembership.update({ where: { id: destination.id }, data: { workspaceRoleDefault: "client" } });
        } else if (loss === "source") {
          await tx.organizationMembership.update({ where: { id: mover.membershipId }, data: { isActive: false } });
        } else if (loss === "project") {
          await tx.projectMember.update({ where: remoteGrant, data: { isActive: false } });
        } else if (loss === "approval") {
          await tx.projectMember.update({ where: remoteGrant, data: { canApproveTruthChanges: false } });
        } else if (loss === "archive") {
          await tx.project.update({ where: { id: remote.id }, data: { status: "archived" } });
        } else {
          await tx.refreshToken.updateMany({ where: refresh, data: { revokedAt: new Date() } });
        }
      }, { timeout: 10000 });
      const response = await inFlight[0];
      assert.equal(response.statusCode, loss === "logout" ? 409 : 403, loss);
      assert.equal(response.json().data, null);
      assert(!response.headers["set-cookie"]);
      assert.equal(await db.auditEvent.count({ where: switchEvent }), 0);
      assert.equal(await db.refreshToken.count({ where: { ...refresh, orgId: home.id } }), 0);
      assert.equal(await db.refreshToken.count({ where: { ...refresh, orgId: org.id } }), loss === "logout" ? 0 : 1);
      await db.organizationMembership.update({ where: { id: destination.id }, data: { workspaceRoleDefault: "dev" } });
      await db.organizationMembership.update({ where: { id: mover.membershipId }, data: { isActive: true } });
      await db.project.update({ where: { id: remote.id }, data: { status: "active" } });
      await db.projectMember.update({ where: remoteGrant, data: { isActive: true, canApproveTruthChanges: true } });
      console.log("PASS workspace switch rolled back during " + loss + " without new credentials or audit");
    }
    const moverSession = await engine.context.services.authService.login({ email: mover.email, password, sessionMode: "bearer" });
    mover.headers.authorization = "Bearer " + moverSession.accessToken;
    const moved = await switchRequest();
    assert.equal(moved.statusCode, 200);
    assert.equal(moved.json().data.workspace.canApproveTruthChanges, true);
    assert.equal(moved.json().data.user.orgId, home.id);
    assert.equal(await db.auditEvent.count({ where: switchEvent }), 1);
    const record = await db.auditEvent.findFirstOrThrow({ where: switchEvent });
    assert(!JSON.stringify(record.payloadJson).includes(org.id));
    assert.equal(await db.refreshToken.count({ where: { ...refresh, orgId: home.id, activeProjectId: remote.id } }), 1);
    assert.equal(await db.refreshToken.count({ where: { ...refresh, orgId: org.id } }), 0);
    console.log("PASS successful signed cross-organization switch recorded one scoped audit and one target session");

    const auth = engine.context.services.authService;
    await auth.logout(moverSession.refreshToken);
    assert.equal(await db.refreshToken.count({ where: refresh }), 0);

    // Hold the insert after its parent has been claimed. The revocation
    // statement used to wait on the parent, then miss the committed child.
    sql(`CREATE FUNCTION pause_refresh_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(74193621); RETURN NEW; END $$;
      CREATE TRIGGER pause_refresh BEFORE INSERT ON refresh_tokens FOR EACH ROW
        WHEN (NEW.parent_token_id IS NOT NULL) EXECUTE FUNCTION pause_refresh_insert();`);
    try {
      for (const action of ["refresh", "switch"] as const) {
        const credentials = await auth.login({ email: mover.email, password, sessionMode: "bearer" });
        mover.headers.authorization = "Bearer " + credentials.accessToken;
        const source = await db.refreshToken.findFirstOrThrow({ where: refresh });
        const waiters = async (count: number) => {
          const deadline = Date.now() + 3500;
          while (Date.now() < deadline) {
            const [row] = await db.$queryRaw<{ total: number }[]>`
              SELECT count(*)::int AS total FROM pg_stat_activity WHERE usename = 'decision_runtime'
                AND wait_event_type = 'Lock' AND state='active'`;
            if (row.total >= count) return;
            await delay(10);
          }
          assert.fail(`Expected ${count} real blocked statements during ${action}`);
        };
        const tasks: Promise<unknown>[] = [];
        await db.$transaction(async tx => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(74193621)::text`;
          tasks.push(action === "refresh" ? auth.refresh(credentials.refreshToken, "bearer") :
            Promise.resolve(switchRequest()).then(r => assert.equal(r.statusCode, 200)));
          await waiters(1);
          tasks.push(auth.logout(credentials.refreshToken));
          await waiters(2);
        }, { timeout: 12000 });
        await Promise.all(tasks);
        assert.equal(await db.refreshToken.count({ where: { parentTokenId: source.id } }), 1);
        assert.equal(await db.refreshToken.count({ where: refresh }), 0, `Logout must reach the new ${action} token`);
        for (const tenant of [org.id, home.id]) {
          await assert.rejects(auth.assertSessionActive(source.sessionId, mover.id, tenant), { code: "session_revoked" });
        }
        console.log(`PASS logout during blocked ${action} insertion revoked the original family and the new child`);
      }
    } finally {
      sql("DROP TRIGGER pause_refresh ON refresh_tokens; DROP FUNCTION pause_refresh_insert();");
    }

    // Each operation has taken an initial snapshot by the time it blocks.
    // The committed account state must still authorize the eventual write.
    const waitForLocks = async (count: number) => {
      const deadline = Date.now() + 7500;
      do {
        const [row] = await db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'decision_runtime'
            AND state='active' AND wait_event_type='Lock'`;
        if (row.n >= count) return;
        await delay(15);
      } while (Date.now() < deadline);
      assert.fail("Missing blocked application statements");
    };
    {
      // Hold the account after HTTP authentication and retire the requesting
      // family in the transaction that won the lock. Account mutations must
      // re-read that grant after waiting, even if another session is valid.
      const account = await actor("account-guard");
      await db.user.update({ where: { id: account.id }, data: { emailVerifiedAt: new Date() } });
      const signIn = async () => {
        const token = await auth.login({ email: account.email, password, sessionMode: "bearer" });
        const family = await db.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(token.refreshToken) } });
        return { headers: { ...account.headers, authorization: "Bearer " + token.accessToken }, family };
      };
      const other = await signIn();
      const proposal = { currentPassword: password, newPassword: randomUUID() + randomUUID() };
      const target = "/v1/me/sessions/" + other.family.sessionId;
      const history = () => db.auditEvent.count({ where: { actorUserId: account.id,
        eventType: { in: ["password_changed", "session.revoked", "sessions.revoked_all"] } } });
      const original = await history();
      for (const operation of ["change", "delete", "all"] as const) {
        const request = await signIn();
        const { pending } = await db.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM public.users WHERE id = ${account.id}::uuid FOR NO KEY UPDATE`;
          const pending = (operation === "change" ?
            engine.app.inject({ method: "POST", url: "/v1/auth/password/change", headers: request.headers, payload: proposal }) :
            operation === "delete" ?
              engine.app.inject({ method: "DELETE", url: target, headers: request.headers }) :
              engine.app.inject({ method: "POST", url: "/v1/me/sessions/revoke-all", headers: request.headers,
                payload: { includeCurrent: false } })).then(reply => reply.statusCode);
          await waitForLocks(1);
          await tx.refreshToken.update({ where: { id: request.family.id }, data: { revokedAt: new Date() } });
          return { pending };
        }, { timeout: 14_000 });
        assert.equal(await pending, 401);
        assert.equal((await db.user.findUniqueOrThrow({ where: { id: account.id } })).passwordHash, passwordHash);
        assert.equal((await db.refreshToken.findUniqueOrThrow({ where: { id: other.family.id } })).revokedAt, null);
        assert.equal(await history(), original);
        console.log("PASS signed account operation denied after concurrent logout", operation);
      }
      const request = await signIn();
      for (const [id, current] of [[other.family.sessionId, false], [request.family.sessionId, true]] as const) {
        const reply = await engine.app.inject({ method: "DELETE", headers: request.headers,
          url: "/v1/me/sessions/" + id.toUpperCase() });
        assert.equal(reply.statusCode, 200);
        assert.equal(reply.json().data.current, current);
        assert.equal(reply.json().data.revoked, true);
        assert.equal(reply.json().data.sessionId.toLowerCase(), id.toLowerCase());
        assert.equal((await engine.app.inject({ url: "/v1/me/sessions", headers: request.headers })).statusCode, current ? 401 : 200);
      }
      const authorized = await signIn();
      const changed = await engine.app.inject({ method: "POST", url: "/v1/auth/password/change",
        headers: authorized.headers, payload: proposal });
      assert.equal(changed.statusCode, 200);
      assert.equal(changed.json().data.sessionsRevoked, true);
      assert.equal(await db.refreshToken.count({ where: { userId: account.id, revokedAt: null } }), 0);
      assert.equal(await history(), original + 3);
      console.log("PASS signed family revocation distinguishes this device and password change revokes all families");
    }

    const userId = mover.id, orgId = org.id;
    await db.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    const newPassword = randomUUID() + randomUUID();
    const newHash = await hashPassword(newPassword, 4);
    const settled = <T>(op: Promise<T>) => Promise.allSettled([op]).then(rows => rows[0]);
    const [staleLogin, staleChange] = await db.$transaction(async tx => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash: newHash } });
      const login = settled(auth.login({ email: mover.email, password }));
      const change = settled(auth.changePassword({ userId, orgId, currentPassword: password, newPassword: randomUUID() + randomUUID() }));
      await waitForLocks(2);
      return [login, change] as const;
    }, { timeout: 14_000 });
    assert.equal((await staleLogin).status, "rejected", "Login must still match the committed password");
    assert.equal((await staleChange).status, "rejected", "A waiting password change must not replace newer credentials");
    assert.equal(await db.refreshToken.count({ where: refresh }), 0);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash, newHash);
    console.log("PASS both stale login and competing password change denied after account wait");

    await auth.login({ email: mover.email, password: newPassword });
    const live = await db.refreshToken.findFirstOrThrow({ where: refresh });
    await db.refreshToken.update({ where: { id: live.id }, data: { lastUsedAt: new Date(0) } });
    const { profileRead } = await db.$transaction(async tx => {
      await tx.refreshToken.update({ where: { id: live.id }, data: { revokedAt: new Date() } });
      const profileRead = settled(auth.authorizeSessionContext(live.sessionId, userId, orgId));
      await waitForLocks(1);
      return { profileRead };
    }, { timeout: 14_000 });
    const verdict = await profileRead;
    assert.equal(verdict.status, "rejected");
    if (verdict.status === "rejected") assert.equal(verdict.reason.code, "session_revoked");
    assert.deepEqual(await engine.context.services.meService.listWorkspaces({ userId, orgId }, live.sessionId), []);
    assert.ok((await engine.context.services.meService.listWorkspaces({ userId, orgId })).length > 0);
    console.log("PASS revoked session during activity update withheld the profile and workspace list");

  } finally {
    await engine.close();
  }
}
