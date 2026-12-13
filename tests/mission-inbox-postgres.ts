// Only called inside the guarded disposable history cluster, after the
// socket, privileged fixture role and non-owner runtime have been checked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { sealLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { proposalReviewDigest } from "../src/modules/changes/decision-snapshot.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;

export async function verifyInboxWrites(...args: Parameters<typeof exerciseInbox>) {
  try {
    await exerciseInbox(...args);
  } catch (error) {
    // Keep assertion data and bearer material out of the harness output.
    const failure = error as { stack?: string; actual?: unknown; expected?: unknown };
    console.error("Inbox fixture", failure.stack?.match(/mission-inbox-postgres\.ts:(\d+):/)?.[1] ?? "unknown",
      typeof failure.actual === "number" && typeof failure.expected === "number"
        ? { actual: failure.actual, expected: failure.expected } : {});
    throw error;
  }
}

async function exerciseInbox(engine: Engine, owner: PrismaClient, orgId: string, actor: string,
  headers: Record<string, string>, credentials: { email: string; password: string }) {
  const project = await engine.context.services.projectService.createProject({
    orgId, actorUserId: actor, name: "Inbox state " + randomUUID()
  });
  const projectId = project.id;
  const create = () => owner.specChangeProposal.create({ data: {
    projectId, title: "Review the new scope", summary: "Original scope",
    proposalType: "clarification", status: "needs_review"
  }, include: { links: true, decisionRecord: true } });
  const proposal = await create();
  const path = (id: string) => "/v1/projects/" + projectId + "/truth-inbox/proposal%3A" + id;
  const state = (id: string) => owner.truthInboxItemState.findUnique({ where: {
    projectId_sourceType_sourceId: { projectId, sourceType: "proposal", sourceId: id }
  } });
  const read = async (id: string) => {
    const result = await engine.app.inject({ url: path(id), headers });
    assert.equal(result.statusCode, 200);
    return result.json().data;
  };
  const post = async (id: string, action: string, payload: Record<string, unknown>, auth = headers) => {
    const response = await engine.app.inject({ method: "POST", url: path(id) + "/actions/" + action, headers: auth, payload });
    return response.statusCode;
  };
  const publication = (id: string) => owner.auditEvent.count({
    where: { projectId, entityId: "proposal:" + id, eventType: { startsWith: "truth_inbox." } }
  });
  const pin = { reviewedDigest: proposalReviewDigest(proposal), stateDigest: (await read(proposal.id)).stateDigest };
  assert.equal((await read(proposal.id)).reviewDigest, pin.reviewedDigest);
  assert.equal(await post(proposal.id, "request_clarification", { note: "No draft pin" }), 409);
  assert.equal(await state(proposal.id), null);
  const note = "Restricted customer wording " + randomUUID();
  assert.equal(await post(proposal.id, "request_clarification", { ...pin, note }), 200);
  assert.equal((await read(proposal.id)).clarification.note, note);
  const audit = await owner.auditEvent.findFirstOrThrow({ where: {
    projectId, entityId: "proposal:" + proposal.id, eventType: "truth_inbox.request_clarification"
  } });
  assert.deepEqual(audit.payloadJson, { sourceType: "proposal", acceptedTruthMutation: false });
  assert.equal(await post(proposal.id, "defer", pin), 200);
  await owner.specChangeProposal.update({ where: { id: proposal.id },
    data: { summary: "New scope", updatedAt: proposal.updatedAt } });
  const later = await read(proposal.id);
  assert.equal(later.status, "active");
  assert.equal(later.clarification, null);
  assert.notEqual(later.reviewDigest, pin.reviewedDigest);
  assert.equal(await post(proposal.id, "assign_owner", { ...pin, assignedUserId: actor }), 409);
  const current = { reviewedDigest: later.reviewDigest, stateDigest: later.stateDigest };
  assert.equal(await post(proposal.id, "assign_owner", { ...current, assignedUserId: actor }), 200);
  const reset = await state(proposal.id);
  assert(reset && reset.assignedUserId === actor && reset.status === "active" && reset.clarificationNote === null &&
    reset.clarificationRequestedAt === null && reset.clarificationRequestedByUserId === null);
  console.log("PASS signed inbox protects clarification text, same-clock revision and replacement state");

  // A legacy manager feed cannot depend on the current readability of an
  // arbitrary note or document title. Retain useful event metadata only.
  const withdrawn = await create();
  assert.equal(await post(withdrawn.id, "request_clarification",
    { reviewedDigest: proposalReviewDigest(withdrawn), stateDigest: (await read(withdrawn.id)).stateDigest, note }), 200);
  const checksum = randomUUID(), archivedTitle = "Historical document " + randomUUID();
  const legacy = ["truth_inbox.request_clarification", "document_uploaded", "document_upload_deduplicated", "memory_document_archived"];
  await owner.auditEvent.createMany({ data: legacy.map(eventType => ({
    orgId, projectId, eventType, actorUserId: actor,
    entityType: eventType.startsWith("truth_inbox.") ? "truth_inbox_item" : "document",
    entityId: eventType.startsWith("truth_inbox.") ? "proposal:" + withdrawn.id : randomUUID(),
    payloadJson: { sourceType: "proposal", note, title: archivedTitle, checksumSha256: checksum }
  })) });
  await owner.specChangeProposal.delete({ where: { id: withdrawn.id } });
  assert.equal((await engine.app.inject({ url: path(withdrawn.id), headers })).statusCode, 404);
  const history = await engine.app.inject({ url: "/v1/projects/" + projectId + "/audit-events", headers });
  assert.equal(history.statusCode, 200);
  for (const eventType of legacy) assert(history.json().data.some((row: { eventType: string }) => row.eventType === eventType));
  assert(![note, archivedTitle, checksum].some(value => history.body.includes(value)));
  console.log("PASS signed inbox and document audit history retain metadata only after source withdrawal");

  // Hold the subject, then commit an incompatible change while the signed
  // caller demonstrably waits. The caller must not create a state or audit.
  const waitForLock = async (tx: Prisma.TransactionClient, pattern: string) => {
    const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker`;
    const deadline = Date.now() + 7000;
    for (;;) {
      const [row] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime'
          AND wait_event_type = 'Lock' AND query ILIKE ${pattern} AND ${blocker} = ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      if (row?.blocked) return;
      if (Date.now() >= deadline) assert.fail("Signed inbox writer did not reach the expected lock");
      await delay(15);
    }
  };
  for (const reason of ["project role", "logout", "replacement", "logout during audit"]) {
    const held = await create();
    const stateDigest = (await read(held.id)).stateDigest;
    const login = await engine.context.services.authService.login({ ...credentials, sessionMode: "bearer" });
    const auth = { ...headers, authorization: "Bearer " + login.accessToken };
    const attempts: Array<Promise<number>> = [];
    await owner.$transaction(async tx => {
      const duringAudit = reason === "logout during audit";
      if (duringAudit) await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
      else await tx.$queryRaw`SELECT id FROM spec_change_proposals WHERE id = ${held.id}::uuid FOR UPDATE`;
      attempts.push(post(held.id, "request_clarification", { reviewedDigest: proposalReviewDigest(held), stateDigest, note }, auth));
      await waitForLock(tx, duringAudit ? "%INSERT INTO%audit_events%" : "%spec_change_proposals%FOR UPDATE%");
      if (reason === "project role") await tx.projectMember.updateMany({ where: { projectId, userId: actor }, data: { projectRole: "dev" } });
      else if (reason === "logout" || duringAudit) await engine.context.services.authService.logout(login.refreshToken);
      else await tx.specChangeProposal.update({ where: { id: held.id }, data: { summary: "Different source", updatedAt: held.updatedAt } });
    }, { timeout: 14000 });
    const [code] = await Promise.all(attempts);
    if (reason === "project role") await owner.projectMember.updateMany({ where: { projectId, userId: actor }, data: { projectRole: "manager" } });
    assert(code && [401, 403, 409].includes(code), "wrong denial after " + reason + " " + code);
    assert.equal(await state(held.id), null);
    assert.equal(await publication(held.id), 0);
    console.log("PASS signed inbox writer rejected after concurrent " + reason);
  }

  // A developer's independent delegation can disappear while the review
  // row is locked. This race must not leave a new proposal, state or audit.
  const parent = await owner.agentRun.create({ data: {
    projectId, orgId, createdByUserId: actor, taskTitle: "Review input", taskType: "review",
    filesChangedJson: [], modulesTouchedJson: [], testsRunJson: [], docsUpdatedJson: [],
    risksFoundJson: [], followUpQuestionsJson: [], limitationsJson: [], warningsJson: []
  } });
  const __lineage = await sealLineage(owner, projectId, actor, [{ kind: "agent_run", id: parent.id }]);
  const review = await owner.agentQualityReview.create({ data: {
    projectId, orgId, createdByUserId: actor, agentRunId: parent.id, reviewType: "agent_run_review",
    scoreLabel: "needs_improvement", overallScore: 50, recommendation: "needs_human_review",
    summary: "Check the revised scope", fallbackMetadataJson: { __lineage, runBinding: lineageDigest(parent) },
    scoresJson: {}, findingsJson: [], matchedRequirementsJson: [], missingRequirementsJson: [],
    hallucinatedAssumptionsJson: [], driftFindingsJson: [], riskFindingsJson: [], testGapsJson: [], docsGapsJson: [],
    openQuestionsJson: [], carryForwardNotesJson: [], openTargetsJson: [], limitationsJson: [], warningsJson: [],
    citationsJson: [{ sourceType: "agent_run", id: parent.id, label: "Run" }]
  } });
  const reviewPath = "/v1/projects/" + projectId + "/truth-inbox/agent_drift%3A" + review.id;
  const membership = { projectId, userId: actor };
  await owner.projectMember.updateMany({ where: membership, data: { projectRole: "dev", canApproveTruthChanges: true } });
  const evidence = await engine.app.inject({ url: reviewPath, headers });
  assert.equal(evidence.statusCode, 200);
  assert.equal(evidence.json().data.capabilities.create_review_item, true);
  const convert = async () => (await engine.app.inject({ method: "POST", url: reviewPath + "/actions/create_review_item",
    headers, payload: { reviewedDigest: evidence.json().data.sourceFingerprint } })).statusCode;
  const attempts: Array<Promise<number>> = [];
  const outputs = async () => Promise.all([
    owner.specChangeProposal.count({ where: { projectId } }),
    owner.truthInboxItemState.count({ where: { projectId, sourceId: review.id } }),
    owner.auditEvent.count({ where: { projectId, entityId: "agent_drift:" + review.id } })
  ]);
  const prior = await outputs();
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM agent_quality_reviews WHERE id = ${review.id}::uuid FOR UPDATE`;
    attempts.push(convert());
    await waitForLock(tx, "%agent_quality_reviews%FOR SHARE%");
    await tx.projectMember.updateMany({ where: membership, data: { canApproveTruthChanges: false } });
  }, { timeout: 14000 });
  assert.equal(await attempts[0], 403);
  assert.deepEqual(await outputs(), prior);
  await owner.projectMember.updateMany({ where: membership, data: { projectRole: "manager" } });
  assert.equal(await convert(), 200);
  assert.deepEqual(await outputs(), [prior[0] + 1, 1, 2]);
  console.log("PASS signed inbox approval delegation rechecked during review creation, with a clean retry");

  // Force the last audit insert to fail, after the core row and its own
  // audit were staged. The earlier writes must disappear with that insert.
  const watchTarget = await create();
  await owner.specChangeProposal.update({ where: { id: watchTarget.id },
    data: { title: "Outstanding review", updatedAt: new Date(Date.now() - 5 * 86_400_000) } });
  // The Inbox suppresses duplicates of the 200 recent proposal cards.
  // Use a real older pending signal outside that window.
  await owner.specChangeProposal.createMany({ data: Array.from({ length: 200 }, (_, index) => ({
    projectId, title: "Closed review " + index, summary: "Closed", proposalType: "clarification" as const,
    status: "rejected" as const
  })) });
  const base = "/v1/projects/" + projectId;
  const queue = await engine.app.inject({ url: base + "/truth-inbox?source=suggestion", headers });
  assert.equal(queue.statusCode, 200);
  const signal = queue.json().data.items.find((item: { title: string }) => item.title === "Pending review is stale: Outstanding review");
  assert(signal && signal.sourceType === "suggestion" && signal.sourceFingerprint);
  const promoteDirect = async () => (await engine.app.inject({ method: "POST", headers, payload: {},
    url: base + "/suggestions/" + signal.sourceId + "/promote-to-timeline" })).statusCode;
  const promoteViaInbox = async () => (await engine.app.inject({ method: "POST", headers,
    url: base + "/truth-inbox/" + encodeURIComponent(signal.id) + "/actions/promote_to_timeline",
    payload: { reviewedDigest: signal.sourceFingerprint } })).statusCode;
  const actions = () => owner.projectSuggestionAction.count({ where: {
    projectId, suggestionId: signal.sourceId, actionType: "promote_to_timeline"
  } });
  const timeline = await create();
  const timelinePin = { reviewedDigest: proposalReviewDigest(timeline) };
  const events = () => owner.projectEvent.count({ where: { projectId } });
  const before = await events(), publications = await publication(proposal.id);
  await owner.$executeRawUnsafe(`CREATE FUNCTION fail_inbox_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic inbox failure'; END $$`);
  await owner.$executeRawUnsafe(`CREATE TRIGGER fail_inbox_audit BEFORE INSERT ON audit_events
    FOR EACH ROW WHEN (NEW.event_type IN ('truth_inbox.reject', 'truth_inbox.promote_to_timeline', 'suggestion.promoted_to_timeline'))
    EXECUTE FUNCTION fail_inbox_audit()`);
  try {
    assert.equal(await post(proposal.id, "reject", current), 500);
    assert.equal(await post(timeline.id, "promote_to_timeline", timelinePin), 500);
    assert.equal(await promoteDirect(), 500);
    assert.equal(await actions(), 0);
    assert.deepEqual(await state(proposal.id), reset);
    assert.equal(await state(timeline.id), null);
    assert.equal(await publication(proposal.id), publications);
    assert.equal(await events(), before);
    assert.equal((await owner.specChangeProposal.findUniqueOrThrow({ where: { id: proposal.id } })).status, "needs_review");
    assert.equal(await owner.auditEvent.count({ where: { projectId,
      eventType: { in: ["change_proposal_rejected", "project_timeline_event_created"] } } }), 0);
  } finally {
    await owner.$executeRawUnsafe("DROP TRIGGER fail_inbox_audit ON audit_events");
    await owner.$executeRawUnsafe("DROP FUNCTION fail_inbox_audit()");
  }
  assert.equal(await post(proposal.id, "reject", current), 200);
  const resolved = await read(proposal.id);
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.owner?.userId, actor);
  assert.equal((await state(proposal.id))?.sourceFingerprint, resolved.reviewDigest);
  const promoted = await Promise.all([1, 2].map(() => post(timeline.id, "promote_to_timeline", timelinePin)));
  assert.equal(promoted.filter(code => code === 200).length, 1);
  assert(promoted.every(code => [200, 403, 409].includes(code)));
  assert.equal(await events(), before + 1);
  assert.equal(await publication(timeline.id), 1);
  assert.equal((await state(timeline.id))?.status, "converted_to_timeline");
  console.log("PASS signed inbox reject and timeline rollback, owner propagation and single concurrent promotion");

  const [direct, inbox] = await Promise.all([promoteDirect(), promoteViaInbox()]);
  assert.equal(direct, 200);
  assert([200, 403, 409].includes(inbox));
  assert.equal(await promoteDirect(), 200);
  assert.equal(await actions(), 1);
  assert.equal(await events(), before + 2);
  assert.equal(await owner.auditEvent.count({ where: { projectId, eventType: "suggestion.promoted_to_timeline" } }), 1);
  console.log("PASS signed inbox and Watchtower share a single promotion and retry without duplicate events");
}
