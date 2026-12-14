// Run only through scripts/desktop/mission-decisions.ts --research-guard.
// The signed HTTP requests and the independent lock holder use separate pools.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import { InMemoryAiLimiter } from "../src/lib/ai-ops/index.js";
import { hashToken } from "../src/lib/auth/jwt.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { sealLineage, type LineageRef } from "../src/lib/retrieval/lineage.js";
import { DeepResearchService } from "../src/modules/deep-research/service.js";
import { AuditService } from "../src/modules/audit/service.js";

export async function verifyResearchGuard(db: PrismaClient, options: { databaseUrl: string; installationRoot: string },
  sql: (input: string) => string) {
  const root = new URL(options.databaseUrl).searchParams.get("host");
  assert(root && /^\/(?:private\/)?tmp\/orch-dec-[a-zA-Z0-9]+$/.test(root));
  assert.equal(options.installationRoot, join(root, "app"));
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(sql("SELECT count(*) FROM projects").trim(), "0");

  const engine = await createLocalEngine(options);
  try {
    const { services, prisma, env } = engine.context;
    // Exercise admission with fail-closed transports. The separate worker
    // controls below use only recording, synthetic responses.
    let providerCalls = 0;
    const forbidden = async () => { providerCalls++; throw new Error("Unexpected provider call"); };
    const queue = new PostgresJobDispatcher(prisma);
    const dispatches: Promise<void>[] = [];
    services.deepResearchService = new DeepResearchService(prisma, {
      ...env, DESKTOP_AI_PROVIDER: "openai-compatible", DEEP_RESEARCH_MONTHLY_LIMIT: 1,
      DEEP_RESEARCH_WEB_SEARCH_ENABLED: false
    }, { generateObject: forbidden }, { embedText: forbidden }, { kind: "mock", search: forbidden },
    services.projectService, services.auditService, new InMemoryAiLimiter(), {
      enqueue(name, payload, key) {
        const pending = queue.enqueue(name, payload, key);
        dispatches.push(pending);
        return pending;
      }
    });

    const { id: orgId } = await db.organization.create({ data: { name: "Research", slug: "research" } });
    const password = randomUUID() + randomUUID();
    const passwordHash = await hashPassword(password, 4);
    async function account(role: "manager" | "dev") {
      const email = role + "@example.invalid";
      const roles = { globalRole: "member" as const, workspaceRoleDefault: role };
      const { id: userId } = await db.user.create({ data: {
        email, normalizedEmail: email, displayName: role, passwordHash, orgId, ...roles
      } });
      const key = { organizationId: orgId, userId };
      const membership = await db.organizationMembership.upsert({ where: { organizationId_userId: key },
        create: { ...key, ...roles }, update: roles });
      const login = async () => {
        const auth = await services.authService.login({ email, password, sessionMode: "bearer" });
        const row = await db.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(auth.refreshToken) } });
        return { jwt: auth.accessToken, logout: () => services.authService.logout(auth.refreshToken),
          expire: (tx: Prisma.TransactionClient) => tx.refreshToken.update({
            where: { id: row.id }, data: { expiresAt: new Date(0) }
          }),
          until: (exp: number) => engine.app.jwt.sign({ typ: "access", sessionId: row.sessionId, orgId, userId, exp }) };
      };
      return { userId, role, membership, login };
    }
    const author = await account("manager"), reader = await account("dev");
    const { userId } = author;
    const project = async (slug: string) => {
      const { id: projectId } = await db.project.create({ data: {
        orgId, name: slug, slug, status: "active", createdBy: userId
      } });
      await db.projectMember.createMany({ data: [author, reader].map(person =>
        ({ projectId, userId: person.userId, projectRole: person.role })) });
      return projectId;
    };
    const projectId = await project("retained"), quotaId = await project("admission");
    const owner = await author.login(), viewer = await reader.login();
    const send = async (jwt: string, url: string, payload?: object, method: "GET" | "POST" | "PUT" = payload ? "POST" : "GET") =>
      engine.app.inject({ method, url, payload,
        headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + jwt } });
    const base = (id: string) => "/v1/projects/" + id + "/deep-research";
    type Response = Awaited<ReturnType<typeof send>>;
    const denied = (response: Response, label: string) => {
      assert.ok([401, 403, 404, 409].includes(response.statusCode), label + " returned " + response.statusCode);
      assert.doesNotMatch(response.body, /Confidential|Restricted|recommendedActions|__lineage|memoryEntryId|researchFocus/);
    };

    // Check pg_stat_activity first so that a race cannot pass by revoking
    // before the route guard or after the response has already been sent.
    async function blocked(phase: "recommendations" | "completion" | "quota" | "audit" | "stop",
      request: () => Promise<Response>, change: (tx: Prisma.TransactionClient) => Promise<unknown>, target?: string) {
      const pending: Promise<Response>[] = [];
      await db.$transaction(async tx => {
        if (phase === "quota") {
          const now = new Date();
          const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"deep-research:" + quotaId + ":" + month}, 0))`;
        } else if (phase === "stop") await tx.$queryRaw`SELECT id FROM deep_research_runs WHERE id=${target}::uuid FOR UPDATE`;
        else if (phase === "audit") await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        else if (phase === "completion") await tx.$executeRaw`LOCK TABLE deep_research_action_completions IN SHARE MODE`;
        else await tx.$executeRaw`LOCK TABLE deep_research_action_completions IN ACCESS EXCLUSIVE MODE`;
        const pattern = phase === "quota" ? "%pg_advisory_xact_lock%" : phase === "audit"
          ? "%INSERT INTO%audit_events%" : phase === "stop" ? "%UPDATE%deep_research_runs%" : "%deep_research_action_completions%";
        pending.push(request());
        const deadline = Date.now() + 3_000;
        for (;;) {
          const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime'
              AND wait_event_type = 'Lock' AND query ILIKE ${pattern}) AS waiting`;
          if (row.waiting) break;
          assert.ok(Date.now() < deadline, "No SQL wait at " + phase);
          await delay(10);
        }
        await change(tx);
      }, { timeout: 10_000 });
      return pending[0];
    }

    const context = (title: string) => db.projectContextEntry.create({ data: {
      orgId, projectId, type: "manual_note", title, body: "Evidence for " + title, bodyHash: randomUUID(),
      createdByUserId: userId, updatedByUserId: userId
    } });
    const cited = await context("Cited"), extra = await context("Uncited");
    const conversation = await db.socratesSession.create({ data: { projectId, userId, pageContext: "dashboard_general" } });
    const secret = await db.socratesMessage.create({ data: {
      sessionId: conversation.id, role: "user", content: "Restricted chat text"
    } });
    const report = async (marker: string, inputs: LineageRef[]) => {
      const __lineage = await sealLineage(db, projectId, userId, [
        { kind: "project", id: projectId }, { kind: "project_context", id: cited.id }, ...inputs
      ]);
      const stats = { totalSources: 1, slackMessages: 0, commits: 0, docs: 1, webSources: 0, duration: "1 s" };
      const resultsJson = { __lineage, executiveSummary: "Confidential " + marker, stats,
        sources: [{ kind: "internal", label: "Cited", provider: "Orchestra", ref: "E1", href: null }],
        recommendedActions: [{ priority: "THIS WEEK", action: "Restricted follow-up", source: "E1" }] };
      const row = await db.deepResearchRun.create({ data: {
        projectId, orgId, createdByUserId: userId, status: "completed", completedAt: new Date(),
        researchFocus: "Confidential focus", outputFormat: "full_report", resultsJson, statsJson: stats
      } });
      return { ...row, resultsJson, url: base(projectId) + "/" + row.id };
    };
    const dependent = await report("dependent", [{ kind: "project_context", id: extra.id }]);
    const separate = await report("independent", []);
    const personal = await report("personal", [{ kind: "socrates_message", id: secret.id }]);
    const detail = (jwt = viewer.jwt) => send(jwt, dependent.url);
    const initial = await detail();
    assert.equal(initial.statusCode, 200);
    assert.match(initial.body, /Confidential dependent/);
    assert.ok(!initial.body.includes("__lineage") && !initial.body.includes(extra.id) && !initial.body.includes(extra.bodyHash));
    assert.equal((await send(owner.jwt, personal.url)).statusCode, 200);
    denied(await send(viewer.jwt, personal.url), "foreign chat");
    console.log("PASS internal developer read a shared report, never its private seal or another user's chat");

    const member = { projectId_userId: { projectId, userId: reader.userId } };
    const withdraw = (tx: Prisma.TransactionClient) => tx.projectContextEntry.update({
      where: { id: extra.id }, data: { status: "deleted" }
    });
    denied(await blocked("recommendations", () => detail(), withdraw), "uncited source withdrawal");
    denied(await detail(), "withdrawal before the read");
    assert.equal((await send(viewer.jwt, separate.url)).statusCode, 200);
    await db.projectContextEntry.update({ where: { id: extra.id }, data: { status: "active" } });
    denied(await blocked("recommendations", () => detail(), tx =>
      tx.projectMember.update({ where: member, data: { isActive: false } })), "member removal");
    await db.projectMember.update({ where: member, data: { isActive: true } });
    for (const change of [
      { resultsJson: { ...dependent.resultsJson, executiveSummary: "Independently readable replacement" } },
      { resultsJson: { ...dependent.resultsJson, __lineage: separate.resultsJson.__lineage } },
      { researchFocus: "Replacement focus" }, { status: "failed" as const }
    ]) {
      denied(await blocked("recommendations", () => detail(), tx => tx.deepResearchRun.update({
        where: { id: dependent.id }, data: { ...change, updatedAt: dependent.updatedAt }
      })), "same-timestamp report replacement");
      await db.deepResearchRun.update({ where: { id: dependent.id }, data: {
        status: "completed", resultsJson: dependent.resultsJson, researchFocus: dependent.researchFocus, updatedAt: dependent.updatedAt
      } });
    }
    console.log("PASS late uncited input withdrawal, member removal and changes to results, seal, focus or completion withheld the report");

    const lost = await reader.login();
    denied(await blocked("recommendations", () => detail(lost.jwt), lost.logout), "logout during read");
    const expired = await reader.login();
    denied(await blocked("recommendations", () => detail(expired.jwt), expired.expire), "expired refresh session during read");
    const expires = Math.floor(Date.now() / 1000) + 2;
    denied(await blocked("recommendations", () => detail(viewer.until(expires)),
      () => delay(Math.max(0, expires * 1000 + 25 - Date.now()))), "access expiry during read");
    assert.equal((await detail()).statusCode, 200);
    console.log("PASS logout, refresh expiry and access-token expiry during recommendation reads affected only the initiating session");

    const actionId: string = initial.json().data.results.recommendedActions[0].id;
    const complete = (jwt: string, completed: boolean) => send(jwt, dependent.url + "/actions/" + actionId, { completed }, "PUT");
    const completions = () => db.deepResearchActionCompletion.count({ where: { runId: dependent.id, userId: reader.userId } });
    const interrupted = await reader.login();
    denied(await blocked("completion", () => complete(interrupted.jwt, true), interrupted.logout), "late completion logout");
    assert.equal(await completions(), 0);
    assert.equal((await complete(viewer.jwt, true)).statusCode, 200);
    assert.equal(await completions(), 1);
    assert.equal((await detail(owner.jwt)).json().data.results.recommendedActions[0].completed, false);
    denied(await blocked("completion", () => complete(viewer.jwt, false), withdraw), "late completion source loss");
    assert.equal(await completions(), 1);
    await db.projectContextEntry.update({ where: { id: extra.id }, data: { status: "active" } });
    const save = () => send(owner.jwt, dependent.url + "/add-to-memory", {});
    const manager = { projectId_userId: { projectId, userId } };
    denied(await blocked("audit", save, tx => tx.projectMember.update({ where: manager, data: { projectRole: "dev" } })),
      "manager demotion while saving");
    assert.equal(await db.projectContextEntry.count({ where: { deepResearchRunId: dependent.id } }), 0);
    assert.equal(await db.auditEvent.count({ where: { projectId, eventType: "deep_research.added_to_memory" } }), 0);
    assert.equal(dispatches.length, 0);
    await db.projectMember.update({ where: manager, data: { projectRole: "manager" } });
    console.log("PASS recommendation insert and delete rolled back on revocation, manager demotion rolled back Memory, receipt and dispatch");

    const start = (jwt: string) => send(jwt, base(quotaId), { researchFocus: "Confidential admission", sources: ["docs"] });
    const admission = async () => {
      await Promise.all(dispatches);
      const [runs, receipts, [queueState], usage] = await Promise.all([
        db.deepResearchRun.count({ where: { projectId: quotaId } }),
        db.auditEvent.count({ where: { projectId: quotaId, eventType: "deep_research.run_started" } }),
        db.$queryRaw<{ jobs: number }[]>`SELECT count(*)::int AS jobs FROM desktop_jobs
          WHERE name = ${JobNames.deepResearchRun} AND payload->>'projectId' = ${quotaId}`,
        send(owner.jwt, base(quotaId) + "/usage")
      ]);
      assert.equal(usage.statusCode, 200);
      assert.deepEqual(usage.json().data.webSearch, { available: false, reason: "disabled" });
      return { runs, receipts, jobs: queueState.jobs, dispatches: dispatches.length, usage: usage.json().data.used, providerCalls };
    };
    const empty = { runs: 0, receipts: 0, jobs: 0, dispatches: 0, usage: 0, providerCalls: 0 };
    for (const sources of [["web"], ["docs", "web"]]) {
      const unavailable = await send(owner.jwt, base(quotaId), {
        researchFocus: "Synthetic admission", sources, privacyMode: "internal_plus_web", webSearchEnabled: true
      });
      assert.equal(unavailable.statusCode, 409);
      assert.equal(unavailable.json().error.code, "deep_research_web_unavailable");
      assert.deepEqual(await admission(), empty);
    }
    console.log("PASS disabled web-only and mixed requests left no run, slot, receipt, dispatch, job or provider call");
    for (const phase of ["quota", "audit"] as const) {
      const session = await reader.login();
      denied(await blocked(phase, () => start(session.jwt), session.logout), "logout during " + phase);
      assert.deepEqual(await admission(), empty);
      const expiring = await reader.login();
      denied(await blocked(phase, () => start(expiring.jwt), expiring.expire), "expired session during " + phase);
      assert.deepEqual(await admission(), empty);
    }
    const deadline = Math.floor(Date.now() / 1000) + 2;
    denied(await blocked("quota", () => start(viewer.until(deadline)),
      () => delay(Math.max(0, deadline * 1000 + 25 - Date.now()))), "access expiry at quota");
    assert.deepEqual(await admission(), empty);
    console.log("PASS signed session logout and expiry across quota and audit waits left no run, slot, receipt, dispatch, job or provider call");

    const grant = { projectId_userId: { projectId: quotaId, userId: reader.userId } };
    denied(await blocked("quota", () => start(viewer.jwt), tx =>
      tx.projectMember.update({ where: grant, data: { projectRole: "client" } })), "project client");
    await db.projectMember.update({ where: grant, data: { projectRole: "dev" } });
    denied(await blocked("quota", () => start(viewer.jwt), tx => tx.organizationMembership.update({
      where: { id: reader.membership.id }, data: { workspaceRoleDefault: "client" }
    })), "workspace client");
    await db.organizationMembership.update({ where: { id: reader.membership.id }, data: { workspaceRoleDefault: "dev" } });
    denied(await blocked("quota", () => start(viewer.jwt), tx => tx.project.update({
      where: { id: quotaId }, data: { status: "archived" }
    })), "project archive");
    await db.project.update({ where: { id: quotaId }, data: { status: "active" } });
    assert.deepEqual(await admission(), empty);
    const retry = await reader.login();
    const accepted = await start(retry.jwt);
    assert.equal(accepted.statusCode, 202);
    assert.equal(accepted.json().data.status, "queued");
    assert.equal((await start(retry.jwt)).statusCode, 429);
    assert.deepEqual(await admission(), { runs: 1, receipts: 1, jobs: 1, dispatches: 1, usage: 1, providerCalls: 0 });
    console.log("PASS project and workspace clients and archived projects denied. Fresh developer retry consumed exactly one slot and queued one job");

    const queuedId: string = accepted.json().data.id;
    const cancel = (jwt: string, project: string, run: string) => send(jwt, base(project) + "/" + run + "/cancel", {});
    const assertCancelled = (response: Response) => {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      const { data } = response.json();
      assert.equal(data.status, "failed");
      assert.equal(data.progress.stage, "cancelled");
      assert.equal(data.results, null);
      assert.doesNotMatch(response.body, /leaseOwnerToken|leaseExpiresAt|__lineage/);
    };
    const receipts = (id: string, event = "deep_research.run_cancelled") =>
      db.auditEvent.count({ where: { projectId: id, eventType: event } });
    denied(await cancel(owner.jwt, quotaId, queuedId), "another project manager");
    denied(await cancel(retry.jwt, projectId, queuedId), "different project");
    const revoked = await reader.login();
    denied(await blocked("audit", () => cancel(revoked.jwt, quotaId, queuedId), revoked.logout), "logout during stop receipt");
    denied(await blocked("stop", () => cancel(viewer.jwt, quotaId, queuedId), tx => tx.projectMember.update({
      where: grant, data: { isActive: false }
    }), queuedId), "loss of project access during stop");
    await db.projectMember.update({ where: grant, data: { isActive: true } });
    assert.equal((await db.deepResearchRun.findUniqueOrThrow({ where: { id: queuedId } })).status, "queued");
    assert.equal(await receipts(quotaId), 0);
    const repeated = await Promise.all([cancel(retry.jwt, quotaId, queuedId), cancel(viewer.jwt, quotaId, queuedId)]);
    repeated.forEach(assertCancelled);
    assert.deepEqual(repeated[0].json().data, repeated[1].json().data);
    assert.equal(await receipts(quotaId), 1);
    assert.equal((await admission()).usage, 0);
    const queued = await db.desktopJob.findFirstOrThrow({ where: { idempotencyKey: jobKeys.deepResearchRun(quotaId, queuedId) } });
    assert.equal(queued.status, "cancelled");
    assert.equal(queued.attempts, 0);
    assert.equal(providerCalls, 0);
    const oldDelivery = await db.desktopJob.create({ data: {
      name: JobNames.deepResearchRun, idempotencyKey: "obsolete:" + queuedId, attempts: 1, status: "failed",
      payload: { projectId: quotaId, runId: queuedId, actorUserId: reader.userId }
    } });
    assert.equal(await queue.retryFailed(oldDelivery.id), false);
    assertCancelled(await cancel(viewer.jwt, quotaId, queuedId));
    console.log("PASS only the creator could cancel. Logout and project removal rolled back. Concurrent stops refunded one pre-start slot and no retry resurrected it");

    denied(await cancel(viewer.jwt, projectId, dependent.id), "non-creator of shared completed report");
    for (const terminal of ["completed", "failed"] as const) {
      const row = await db.deepResearchRun.create({ data: { orgId, projectId, createdByUserId: userId,
        researchFocus: "Confidential race", outputFormat: "full_report" } });
      const response = await blocked("stop", () => cancel(owner.jwt, projectId, row.id), tx => tx.deepResearchRun.update({
        where: { id: row.id }, data: { status: terminal, progressStage: terminal, completedAt: new Date(),
          ...(terminal === "completed" ? { resultsJson: dependent.resultsJson } : { errorMessage: "Preserved failure" }) }
      }), row.id);
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().data.status, terminal);
      assert.deepEqual(response.json().data, (await send(owner.jwt, base(projectId) + "/" + row.id)).json().data);
    }
    denied(await blocked("recommendations", () => cancel(owner.jwt, projectId, dependent.id), withdraw),
      "uncited source withdrawn before returning the completed winner");
    assert.equal(await receipts(projectId), 0);
    console.log("PASS stop preserved an earlier completion or failure and withheld completed evidence withdrawn during a recommendation read");

    // A stop is issued from inside each synthetic transport. Waiting for its
    // signed HTTP result before returning catches workers that still hold
    // the run lock throughout an external call.
    for (const runtime of ["shared", "desktop"] as const) {
      for (const phase of ["adapter", "embedding", "web", "synthesis", "expiry", "interruption", "intact"] as const) {
        if (runtime === "shared" && phase === "interruption") continue;
        const id = await project("stop-" + runtime + "-" + phase);
        await db.decisionRecord.create({ data: { projectId: id, status: "accepted", acceptedBy: userId,
          acceptedAt: new Date(), title: "Indigo handover", statement: "Reviewers record the Indigo handover." } });
        const run = await db.deepResearchRun.create({ data: {
          orgId, projectId: id, createdByUserId: reader.userId, researchFocus: "Review the Indigo handover",
          outputFormat: "full_report", privacyMode: "internal_plus_web", webSearchRequested: true, sourcesJson: ["decisions", "web"]
        } });
        const calls: string[] = [], errors: unknown[] = [];
        let stopped: Response | undefined, during: Response | undefined;
        const stop = async () => {
          during = await send(viewer.jwt, base(id) + "/" + run.id);
          stopped = await cancel(viewer.jwt, id, run.id);
        };
        const execute = async (client: PrismaClient) => {
          const service = new DeepResearchService(client, {
            ...env, DEEP_RESEARCH_WEB_SEARCH_ENABLED: true, DEEP_RESEARCH_WEB_QUERY_RESERVE_USD: 0.01
          }, {
            generateObject: async ({ schema }) => {
              calls.push("synthesis");
              if (phase === "synthesis") await stop();
              if (phase === "expiry") await db.deepResearchRun.update({
                where: { id: run.id }, data: { leaseExpiresAt: new Date(0) }
              });
              return schema.parse({ executiveSummary: "Reviewers record the Indigo handover [E1].",
                findings: [], marketContext: [], expansionOpportunities: [], recommendedActions: [] });
            }
          }, { embedText: async () => {
            if (phase === "adapter") { await stop(); await verifyAiDispatch(); }
            calls.push("embedding");
            if (phase === "embedding") await stop();
            return Array<number>(1536).fill(0.001);
          } }, { kind: "openai", search: async (_queries, _limit, beforeQuery) => {
            await beforeQuery?.();
            calls.push("web");
            if (phase === "web") { await stop(); await beforeQuery?.(); calls.push("prohibited retry"); }
            return [];
          } }, services.projectService, new AuditService(client), new InMemoryAiLimiter(), queue);
          await service.runResearchJob(id, run.id, reader.userId);
        };
        if (runtime === "desktop") {
          const key = jobKeys.deepResearchRun(id, run.id);
          const payload = { projectId: id, runId: run.id, actorUserId: reader.userId };
          await queue.enqueue(JobNames.deepResearchRun, payload, key);
          // A stale delivery may never acknowledge an unrelated newer receipt.
          await db.jobRun.create({ data: { idempotencyKey: key, jobType: JobNames.deepResearchRun, payloadJson: payload,
            status: "pending", attemptCount: 7 } });
          let interrupt = phase === "interruption";
          const worker = new PostgresWorker(prisma, tx => ({ [JobNames.deepResearchRun]: async () => {
            await execute(tx);
            if (interrupt) throw new Error("Before acknowledgement");
          } }), err => errors.push(err));
          try {
            assert.equal(await worker.runOnce(), true);
            if (interrupt) {
              interrupt = false;
              assert.equal(errors.length, 1);
              assert.match(String(errors.pop()), /Before acknowledgement/);
              const interrupted = await db.deepResearchRun.findUniqueOrThrow({ where: { id: run.id } });
              assert.equal(interrupted.status, "failed");
              assert.ok(interrupted.startedAt);
              assert.equal(interrupted.leaseOwnerToken, null);
              assert.equal(interrupted.resultsJson, null);
              assert.equal(await receipts(id, "deep_research.run_completed"), 0);
              const job = await db.desktopJob.findFirstOrThrow({ where: { idempotencyKey: key } });
              assert.equal(job.status, "failed");
              assert.equal(await queue.retryFailed(job.id), true);
              assert.equal(await queue.retryFailed(job.id), false);
              const retry = await db.desktopJob.findUniqueOrThrow({ where: { id: job.id } });
              await delay(Math.max(0, retry.availableAt.getTime() + 25 - Date.now()));
              assert.equal(await worker.runOnce(), true);
              assert.equal(await worker.runOnce(), false);
              const retried = await db.deepResearchRun.findUniqueOrThrow({ where: { id: run.id } });
              assert.deepEqual(retried.startedAt, interrupted.startedAt);
            }
          } finally { await worker.close(); }
          assert.deepEqual(errors, []);
          const delivery = await db.desktopJob.findFirstOrThrow({ where: { idempotencyKey: key } });
          assert.equal(delivery.status, ["intact", "expiry", "interruption"].includes(phase) ? "completed" : "cancelled");
          assert.equal(delivery.attempts, phase === "interruption" ? 2 : 1);
          const receipt = await db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: key } });
          assert.equal(receipt.attemptCount, 7);
          assert.equal(receipt.status, "pending");
        } else await execute(prisma);
        const expected = ["embedding", "web", "synthesis"].slice(0,
          phase === "adapter" ? 0 : phase === "embedding" ? 1 : phase === "web" ? 2 : 3);
        if (phase === "interruption") expected.push(...expected);
        assert.deepEqual(calls, expected, runtime + " at " + phase);
        const saved = await db.deepResearchRun.findUniqueOrThrow({ where: { id: run.id } });
        assert.ok(saved.startedAt);
        assert.equal(saved.leaseOwnerToken, null);
        assert.equal(saved.leaseExpiresAt, null);
        assert.equal((await send(owner.jwt, base(id) + "/usage")).json().data.used, 1);
        if (phase === "intact" || phase === "interruption") {
          assert.equal(saved.status, "completed");
          assert.ok(saved.resultsJson);
          assert.equal(await receipts(id, "deep_research.run_completed"), 1);
        } else if (phase === "expiry") {
          assert.equal(saved.status, "failed");
          assert.equal(saved.progressStage, "failed");
          assert.equal(saved.resultsJson, null);
          assert.equal(await receipts(id, "deep_research.run_completed"), 0);
        } else {
          assert.equal(during?.json().data.status, "running");
          assert.ok(stopped);
          assertCancelled(stopped);
          assert.equal(saved.progressStage, "cancelled");
          assert.equal(saved.resultsJson, null);
          assert.equal(await receipts(id), 1);
          assert.equal(await receipts(id, "deep_research.run_completed"), 0);
          assert.equal(await receipts(id, "deep_research.run_failed"), 0);
          await execute(prisma);
          assert.deepEqual(calls, expected);
        }
        console.log("PASS", runtime, phase, "synthetic calls", calls.join(",") || "none", saved.progressStage);
      }
    }

    // An unrelated, obsolete job may target the same run. Its failure
    // must never replace a healthy owner's progress or a pending retry.
    const running = await db.deepResearchRun.create({ data: {
      orgId, projectId, createdByUserId: userId, researchFocus: "Independent running attempt",
      outputFormat: "full_report", status: "running", startedAt: new Date(), progressPercent: 40,
      leaseOwnerToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000)
    } });
    await queue.enqueue(JobNames.deepResearchRun, { projectId, runId: running.id, actorUserId: userId }, "stale:" + running.id);
    const failures: unknown[] = [];
    const stale = new PostgresWorker(prisma, tx => ({ [JobNames.deepResearchRun]: () =>
      new DeepResearchService(tx, env, { generateObject: forbidden }, { embedText: forbidden }, { kind: "mock", search: forbidden },
        services.projectService, new AuditService(tx), new InMemoryAiLimiter(), queue)
        .runResearchJob(projectId, running.id, userId) }), error => failures.push(error));
    try { assert.equal(await stale.runOnce(), true); } finally { await stale.close(); }
    assert.equal(failures.length, 1);
    assert.match(String(failures[0]), /another active owner/);
    assert.deepEqual(await db.deepResearchRun.findUniqueOrThrow({ where: { id: running.id } }), running);
    assert.equal(providerCalls, 0);
    console.log("PASS a stale duplicate delivery failed without altering the active run, lease, progress or owner");
  } finally {
    await engine.close();
  }
}
