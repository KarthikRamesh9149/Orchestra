// Only used by the disposable, socket-only signed --history fixture.
// Never print bearer material, link targets or source content.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GitHubEngineeringEvidence, Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;
type Context = { orgId: string; projectId: string; actor: string; proposalId: string; decisionId: string;
  linkId: string; target: string; evidence: GitHubEngineeringEvidence[] };

export async function verifyDecisionLinks(engine: Engine, owner: PrismaClient, headers: Record<string, string>,
  credentials: { email: string; password: string }, fixture: Context) {
  const { orgId, projectId, actor, proposalId, decisionId, linkId, target, evidence } = fixture;
  const subject = { orgId, projectId };
  const scope = { ...subject, decisionId };
  const url = "/v1/projects/" + projectId;
  const post = async (targetRef: string, metadata: Record<string, unknown> = {}, signed = headers) => {
    const result = await engine.app.inject({ method: "POST", url: url + "/fde-readiness/decision-links", headers: signed,
      payload: { decisionId, targetType: "agent_run", targetRef, confidence: "exact_link",
        relationshipType: "implements_decision", evidenceIds: evidence.map(row => row.id), metadata } });
    return { code: result.statusCode, id: result.json().data?.id as string | undefined };
  };
  const issue = async (signed = headers) => {
    const result = await engine.app.inject({ method: "POST", url: url + "/delivery/receipts/proposal:" + proposalId, headers: signed });
    return { code: result.statusCode, hash: result.json().data?.contentHash as string | undefined };
  };
  const original = () => owner.fdeDecisionEngineeringLink.findFirstOrThrow({ where: { ...scope, id: linkId } });
  const audits = (entityId?: string) => owner.auditEvent.count({
    where: { ...subject, eventType: { startsWith: "decision_engineering_link." }, entityId }
  });
  const initial = await original();
  const initialAudits = await audits(linkId);
  assert(initialAudits > 0);
  const exactReplay = async () => {
    const before = await audits();
    const replay = await post(target);
    assert.equal(replay.code, 201);
    assert.equal(replay.id, linkId);
    assert.deepEqual(await original(), initial);
    assert.equal(await audits(), before);
  };
  await exactReplay();

  const blocked = async (tx: Prisma.TransactionClient, statement: string, count = 1) => {
    const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker`;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const [row] = await owner.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting
        FROM pg_stat_activity WHERE usename='decision_runtime' AND wait_event_type='Lock'
        AND query ILIKE ${statement} AND ${blocker} = ANY(pg_blocking_pids(pid))`;
      if (row.waiting === count) return;
      await delay(15);
    }
    assert.fail("The signed delivery request did not reach the expected database lock");
  };
  // A manager and a developer can each enter these internal views. A
  // response built across that transition must belong to neither role.
  for (const path of ["/fde-readiness/decision-links", "/delivery/traces/proposal:" + proposalId]) {
    for (const changeRole of [true, false]) {
      const reads: Array<Promise<number>> = [];
      try {
        await owner.$transaction(async tx => {
          await tx.$executeRaw`LOCK TABLE fde_decision_engineering_links IN ACCESS EXCLUSIVE MODE`;
          reads.push(engine.app.inject({ method: "GET", url: url + path, headers }).then(response => {
            if (changeRole) {
              assert(!response.body.includes(linkId) && !response.body.includes(target));
              assert(!response.json().data);
            }
            return response.statusCode;
          }));
          await blocked(tx, "%fde_decision_engineering_links%");
          if (changeRole) await tx.projectMember.updateMany({
            where: { projectId, userId: actor }, data: { projectRole: "dev" }
          });
        }, { timeout: 15000 });
        const [status] = await Promise.all(reads);
        assert.equal(status, changeRole ? 403 : 200);
      } finally {
        if (changeRole) await owner.projectMember.updateMany({
          where: { projectId, userId: actor }, data: { projectRole: "manager" }
        });
      }
    }
  }
  console.log("PASS signed link and trace GETs withheld both projections after a role change and survived an unrelated wait");

  // Force both first writers to observe an empty natural key before
  // either can publish it. The second waiter may queue behind the first.
  for (const duplicate of [true, false]) {
    const ref = randomUUID();
    const natural = "decision-link:" + JSON.stringify([projectId, decisionId, "agent_run", ref, "implements_decision"]);
    const requests: Array<ReturnType<typeof post>> = [];
    await owner.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${natural}, 0))::text`;
      requests.push(post(ref, { attempt: 1 }), post(ref, { attempt: duplicate ? 1 : 2 }));
      const deadline = Date.now() + 8000;
      while (true) {
        const [row] = await owner.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE usename='decision_runtime' AND wait_event_type='Lock' AND query ILIKE '%pg_advisory_xact_lock%'`;
        if (row.waiting === 2) break;
        if (Date.now() > deadline) assert.fail("Both link creators must be waiting on the same natural key");
        await delay(15);
      }
    }, { timeout: 15000 });
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map(result => result.code).sort(), duplicate ? [201, 201] : [201, 409]);
    const winners = await owner.fdeDecisionEngineeringLink.findMany({ where: { ...scope, targetRef: ref } });
    assert.equal(winners.length, 1);
    assert(responses.every(r => r.code !== 201 || r.id === winners[0].id));
    assert.equal(await audits(winners[0].id), 1);
  }
  console.log("PASS concurrent first links serialized, identical requests replayed and incompatible edits conflicted");

  // This trigger is installed only on the new disposable database.
  await owner.$executeRawUnsafe(`CREATE FUNCTION reject_link_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.event_type LIKE 'decision_engineering_link.%' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
    RETURN NEW; END $$`);
  try {
    await owner.$executeRawUnsafe(`CREATE TRIGGER reject_link_audit BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION reject_link_audit()`);
    const ref = randomUUID();
    assert.equal((await post(ref)).code, 500);
    assert.equal(await owner.fdeDecisionEngineeringLink.count({ where: { ...scope, targetRef: ref } }), 0);
    assert.equal((await post(target, { changed: true })).code, 500);
    assert.deepEqual(await original(), initial);
    assert.equal(await audits(linkId), initialAudits);
  } finally {
    await owner.$executeRawUnsafe("DROP TRIGGER IF EXISTS reject_link_audit ON audit_events");
    await owner.$executeRawUnsafe("DROP FUNCTION reject_link_audit()");
  }
  console.log("PASS a failed audit rolled back both new and changed delivery links");

  const deployment = evidence[2];
  // An authentic later status is a veto even if the caller deliberately
  // leaves its ID out of every decision link. It cannot donate positive
  // evidence without its own authorized binding.
  const later = await owner.gitHubEngineeringEvidence.create({ data: {
    ...subject, repositoryId: deployment.repositoryId, installationId: deployment.installationId,
    repositoryLinkId: deployment.repositoryLinkId, githubRepositoryId: deployment.githubRepositoryId,
    repositoryName: deployment.repositoryName, repositoryOwner: deployment.repositoryOwner,
    evidenceType: "github_deployment_status", providerId: "deployment_status:" + deployment.githubRepositoryId + ":" + randomUUID(),
    sha: deployment.sha, status: "failure", occurredAt: new Date(Date.now() + 1000),
    payloadJson: { environment: "production", state: "failure" }
  } });
  try {
    assert.equal((await issue()).code, 409);
    assert.equal(await owner.decisionReceipt.count({ where: { ...subject, proposalId } }), 0);
  } finally {
    await owner.gitHubEngineeringEvidence.delete({ where: { ...subject, id: later.id } });
  }
  console.log("PASS an unlinked later production failure vetoed receipt issuance");

  for (const command of ["link", "receipt"]) {
    for (const change of ["provider", "role", "logout"]) {
      const auth = change === "logout"
        ? await engine.context.services.authService.login({ ...credentials, sessionMode: "bearer" }) : undefined;
      const signed = auth ? { ...headers, authorization: "Bearer " + auth.accessToken } : headers;
      const pending: Array<Promise<{ code: number }>> = [];
      try {
        await owner.$transaction(async tx => {
          await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
          pending.push(command === "link" ? post(target, { phase: change }, signed) : issue(signed));
          await blocked(tx, "%INSERT INTO%audit_events%");
          if (change === "provider") {
            // Keep the timestamp intact to require the complete provider witness.
            await tx.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
              data: { payloadJson: { environment: "staging" }, updatedAt: deployment.updatedAt } });
          } else if (change === "role") {
            await tx.projectMember.updateMany({ where: { projectId, userId: actor }, data: { projectRole: "dev" } });
          } else {
            assert(auth);
            await engine.context.services.authService.logout(auth.refreshToken);
          }
        }, { timeout: 15000 });
        const [result] = await Promise.all(pending);
        assert([401, 403, 409].includes(result.code), "Unexpected " + command + " status for " + change + " " + result.code);
        assert.deepEqual(await original(), initial);
        assert.equal(await audits(linkId), initialAudits);
        assert.equal(await owner.decisionReceipt.count({ where: { ...subject, proposalId } }), 0);
        assert.equal(await owner.auditEvent.count({ where: { ...subject, eventType: "decision_receipt_issued" } }), 0);
      } finally {
        if (change === "role") await owner.projectMember.updateMany({
          where: { projectId, userId: actor }, data: { projectRole: "manager" }
        });
        if (change === "provider") await owner.gitHubEngineeringEvidence.update({ where: { id: deployment.id },
          data: { payloadJson: deployment.payloadJson as Prisma.InputJsonObject, updatedAt: deployment.updatedAt } });
      }
      console.log("PASS pending " + command + " rolled back after " + change + " changed during audit");
    }
  }
  return async (receiptHash: string) => {
    await exactReplay();
    assert.equal((await post(target, { phase: "different" })).code, 409);
    assert.deepEqual(await original(), initial);
    assert.equal(await audits(linkId), initialAudits);
    const replay = await issue();
    assert.equal(replay.code, 201);
    assert.equal(replay.hash, receiptHash);
    assert.equal(await owner.auditEvent.count({ where: { ...subject, eventType: "decision_receipt_issued" } }), 1);
    console.log("PASS retries preserved the original link, immutable receipt digest, defaults and audit counts");
  };
}
