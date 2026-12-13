// Called only by the socket-only --history harness, after its synthetic
// owner, reviewer, source, approved decision and published graph exist.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { shouldShowVersionHistory } from "../src/lib/mvp/policy.js";
import { authorizeLineage } from "../src/lib/retrieval/lineage.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;

export async function verifyBrainReadGuard(
  engine: Engine, owner: PrismaClient, projectId: string, actor: string,
  credentials: {email: string; password: string}, proposalId: string
) {
  const db = engine.context.prisma;
  const services = engine.context.services;
  const base = "/v1/projects/" + projectId;
  const auth = () => services.authService.login({ ...credentials, sessionMode: "bearer" });
  const primary = await auth();
  const get = (path: string, token = primary.accessToken) => engine.app.inject({
    url: base + path, headers: { authorization: "Bearer " + token, "x-orchestra-local-token": engine.localToken }
  });
  const approval = await owner.specChangeProposal.findFirstOrThrow({
    where: { projectId, id: proposalId }, include: { decisionRecord: true }
  });
  const decision = approval.decisionRecord;
  assert(decision && decision.statement !== approval.summary && approval.acceptedBrainVersionId);
  const artifact = await owner.artifactVersion.findUniqueOrThrow({ where: { id: approval.acceptedBrainVersionId } });
  const live = await owner.artifactVersion.findFirstOrThrow({
    where: { projectId, artifactType: "live_doc", status: "accepted" }, orderBy: { versionNumber: "desc" }
  });
  const graph = await owner.artifactVersion.findFirstOrThrow({
    where: { projectId, artifactType: "brain_graph", status: "accepted" }, orderBy: { versionNumber: "desc" }
  });
  const document = await owner.document.findFirstOrThrow({ where: { projectId, archivedAt: null } });
  const member = await owner.projectMember.findUniqueOrThrow({ where: { projectId_userId: { projectId, userId: actor } } });
  const project = await owner.project.findUniqueOrThrow({ where: { id: projectId } });
  const current = "/brain/current", nodes = "/brain/graph/current", versions = "/brain/versions";
  const read = await get(current);
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().data.recentAcceptedChanges.find((row: {proposalId: string}) => row.proposalId === proposalId)?.summary,
    decision.statement);
  for (const snapshot of [artifact, live]) {
    const content = JSON.stringify(snapshot.payloadJson);
    assert(content.includes(decision.statement));
    assert(!content.includes(approval.summary));
  }
  const timeline = await get("/timeline?status=accepted");
  assert.equal(timeline.statusCode, 200);
  assert.equal(timeline.json().data.items.find((row: {proposalId: string}) => row.proposalId === proposalId)?.description,
    decision.statement);
  assert.equal((await get(nodes)).statusCode, 200);
  const currentLive = "/live-doc/current";
  assert.equal((await get(currentLive)).statusCode, 200);
  const historyEnabled = shouldShowVersionHistory(engine.context.env);
  assert.equal((await get(versions)).statusCode, historyEnabled ? 200 : 403);
  console.log("PASS signed Brain, Timeline and saved Live Doc agree with independent approved wording");

  // Change only the rendered body under the original proposal pin.
  const original = artifact.payloadJson as Prisma.InputJsonObject;
  const incorrect = structuredClone(original) as { recentAcceptedChanges: Array<{ proposalId: string; summary: string }> };
  incorrect.recentAcceptedChanges.find(change => change.proposalId === proposalId)!.summary = approval.summary;
  try {
    await owner.artifactVersion.update({ where: { id: artifact.id }, data: { payloadJson: incorrect } });
    const hidden = await get(current);
    assert.equal(hidden.statusCode, 200);
    assert.equal(hidden.json().data.currentBrain, null);
    assert(hidden.body.includes(decision.statement) && !hidden.body.includes(approval.summary));
    if (historyEnabled) {
      const previous = await get(versions);
      assert.equal(previous.statusCode, 200);
      assert(!previous.body.includes(approval.summary));
    }
    assert.deepEqual(await authorizeLineage(db, projectId, actor, [
      [{kind: "artifact", id: artifact.id}], [{kind: "artifact", id: live.id}], [{kind: "decision_record", id: decision.id}]
    ]), [false, false, true]);
  } finally {
    await owner.artifactVersion.update({ where: { id: artifact.id }, data: { payloadJson: original } });
  }
  console.log("PASS altered historical Brain wording and descendants withheld, independent decision preserved");

  // Wait for a *real* runtime SELECT, never a pause guessed from elapsed
  // time. The owner connection commits the withdrawal as that read resumes.
  const scenarios = [
    { path: current, reason: "logout" },
    { path: current, reason: "deactivation" },
    { path: current, reason: "project archive" },
    { path: current, reason: "different internal role" },
    { path: nodes, reason: "logout" },
    { path: currentLive, reason: "logout" },
    { path: currentLive, reason: "different internal role" },
    { path: nodes, reason: "supersession" },
    { path: nodes, reason: "evidence archive" },
    ...(historyEnabled ? [{ path: versions, reason: "logout" }] : [])
  ];
  for (const { path, reason } of scenarios) {
    const login = await auth();
    const reads: Array<ReturnType<typeof get>> = [];
    try {
      await owner.$transaction(async tx => {
        const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker`;
        if (path === nodes) await tx.$executeRaw`LOCK TABLE brain_nodes IN ACCESS EXCLUSIVE MODE`;
        else if (path === versions) await tx.$executeRaw`LOCK TABLE artifact_versions IN ACCESS EXCLUSIVE MODE`;
        else if (path === currentLive) await tx.$executeRaw`LOCK TABLE live_doc_comments IN ACCESS EXCLUSIVE MODE`;
        else await tx.$executeRaw`LOCK TABLE decision_records IN ACCESS EXCLUSIVE MODE`;
        const table = path === nodes ? "brain_nodes" : path === currentLive ? "live_doc_comments" :
          path === versions ? "artifact_versions" : "decision_records";
        reads.push(get(path, login.accessToken));
        const deadline = Date.now() + 7000;
        for (;;) {
          const [row] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime'
            AND wait_event_type = 'Lock' AND query ILIKE ${"%SELECT%" + table + "%"} AND ${blocker} = ANY(pg_blocking_pids(pid))
          ) AS blocked`;
          if (row.blocked) break;
          if (Date.now() >= deadline) assert.fail("Signed Brain reader did not reach the expected database lock");
          await delay(15);
        }
        switch (reason) {
          case "logout": await services.authService.logout(login.refreshToken); break;
          case "deactivation": await tx.projectMember.update({ where: { id: member.id }, data: { isActive: false } }); break;
          case "different internal role": await tx.projectMember.update({ where: { id: member.id }, data: { projectRole: "dev" } }); break;
          case "project archive": await tx.project.update({ where: { id: projectId }, data: { status: "archived" } }); break;
          case "supersession": await tx.artifactVersion.update({ where: { id: graph.id }, data: { status: "superseded" } }); break;
          case "evidence archive": await tx.document.update({ where: { id: document.id }, data: { archivedAt: new Date() } }); break;
          default: assert.fail("Unknown race");
        }
      }, { timeout: 14000 });
      const [response] = await Promise.all(reads);
      assert([401, 403, 404, 409].includes(response.statusCode), path + " allowed " + reason + " " + response.statusCode);
      assert(![decision.id, decision.statement, approval.summary, artifact.id, graph.id, document.title].some(text => response.body.includes(text)));
      assert(response.json().data == null);
      if (reason === "evidence archive") {
        const visible = await get(current);
        assert.equal(visible.statusCode, 200);
        assert.equal(visible.json().data.currentBrain, null);
        assert.equal(visible.json().data.recentAcceptedChanges.length, 0);
        assert(visible.json().data.acceptedDecisions.some((row: {id: string}) => row.id === decision.id));
        const history = await get("/timeline?status=accepted");
        assert.equal(history.statusCode, 200);
        assert(!history.body.includes(approval.title) && !history.body.includes(approval.summary));
      }
    } finally {
      if (reason === "deactivation" || reason === "different internal role")
        await owner.projectMember.update({ where: { id: member.id },
          data: { isActive: member.isActive, projectRole: member.projectRole, updatedAt: member.updatedAt } });
      if (reason === "project archive") await owner.project.update({ where: { id: projectId },
        data: { status: project.status, updatedAt: project.updatedAt } });
      if (reason === "supersession") await owner.artifactVersion.update({ where: { id: graph.id }, data: { status: graph.status } });
      if (reason === "evidence archive") await owner.document.update({ where: { id: document.id },
        data: { archivedAt: document.archivedAt, updatedAt: document.updatedAt } });
    }
    assert.equal((await get(path)).statusCode, 200);
    console.log("PASS signed read denied after concurrent " + reason + " on " + path);
  }
}
