// Runs only in the disposable, socket-only history qualification. Use two real
// signed actors, the restricted runtime and the fixture's already parsed files.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { readLineage } from "../src/lib/retrieval/lineage.js";
import { revisionRef, validRevisionBody } from "../src/lib/retrieval/revision-identity.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;
type Actor = { id: string; headers: Record<string, string> };
type Base = { documentSectionId: string; content: string; revisionId: string | null };

export async function verifySectionReviews(engine: Engine, db: PrismaClient, manager: Actor, fixture: {
  orgId: string; projectId: string; nodeId: string; originalVersionId: string; independent: Base;
}) {
  const { orgId, projectId, nodeId, independent } = fixture;
  const email = randomUUID() + "@example.invalid", password = randomUUID() + randomUUID();
  const peer = await db.user.create({ data: { orgId, email, normalizedEmail: email, displayName: "Section approver",
    passwordHash: await hashPassword(password, 4), globalRole: "member", workspaceRoleDefault: "dev" } });
  const membership = { organizationId: orgId, userId: peer.id };
  await db.organizationMembership.upsert({ where: { organizationId_userId: membership }, update: {},
    create: { ...membership, globalRole: "member", workspaceRoleDefault: "dev" } });
  await db.projectMember.create({ data: { projectId, userId: peer.id, projectRole: "dev",
    canApproveTruthChanges: true, truthApprovalGrantedAt: new Date(), truthApprovalGrantedByUserId: manager.id } });
  const session = await engine.context.services.authService.login({ email, password, sessionMode: "bearer" });
  const delegate = { id: peer.id, headers: { ...manager.headers, authorization: "Bearer " + session.accessToken } };
  const original = await db.documentSection.findFirstOrThrow({
    where: { projectId, documentVersionId: fixture.originalVersionId }, orderBy: { orderIndex: "asc" }
  });
  const start: Base = { documentSectionId: original.id, content: original.normalizedText, revisionId: null };
  assert(start.content && start.content === start.content.trim());
  assert.notEqual(independent.documentSectionId, start.documentSectionId);

  const path = "/v1/projects/" + projectId + "/change-proposals";
  const create = (base: Base, text: string, title: string) => engine.app.inject({
    method: "POST", url: path, headers: manager.headers, payload: {
      title, summary: "Manual review of the next section wording", proposalType: "decision_change",
      oldUnderstanding: { content: base.content }, newUnderstanding: { text },
      affectedDocumentSectionIds: [base.documentSectionId], affectedBrainNodeIds: [nodeId],
      externalEvidenceRefs: ["document_section:" + base.documentSectionId]
    }
  });
  const review = async (base: Base, text: string, actor: Actor) => {
    const title = "Section review " + randomUUID();
    const created = await create(base, text, title);
    assert.equal(created.statusCode, 200);
    const id: string = created.json().data.id;
    const url = path + "/" + id;
    const read = async () => {
      const response = await engine.app.inject({ url, headers: actor.headers });
      assert.equal(response.statusCode, 200);
      const row = response.json().data;
      assert.equal(row.status, "needs_review");
      assert.deepEqual(row.oldUnderstandingJson, base);
      assert.equal(row.newUnderstandingJson.text, text);
      assert(!("lineageJson" in row));
      assert.match(row.reviewDigest, /^[a-f0-9]{64}$/);
      return row.reviewDigest as string;
    };
    const reviewedDigest = await read();
    assert.equal(reviewedDigest, created.json().data.reviewDigest);
    const accept = async () => {
      const result = await engine.app.inject({ method: "POST", url: url + "/accept", headers: actor.headers,
        payload: { reviewedDigest } });
      return { status: result.statusCode, code: result.json().error?.code };
    };
    return { id, title, base, text, actor, reviewedDigest, read, accept };
  };
  type Review = Awaited<ReturnType<typeof review>>;

  // Queue the two requests in a known order. Require both to have reached
  // their database row locks before releasing the fixture's transaction.
  const contend = async (first: Review, second: Review) => {
    const waiting: ReturnType<Review["accept"]>[] = [];
    await db.$transaction(async tx => {
      const a = first.base.documentSectionId, b = second.base.documentSectionId;
      const held = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM document_sections WHERE project_id=${projectId}::uuid
          AND id IN (${a}::uuid, ${b}::uuid) ORDER BY id FOR NO KEY UPDATE`;
      assert.equal(held.length, a === b ? 1 : 2);
      for (const item of [first, second]) {
        waiting.push(item.accept());
        const deadline = Date.now() + 3_000;
        while (true) {
          const [{ count }] = await db.$queryRaw<{ count: number }[]>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
              AND query ILIKE '%FROM document_sections%FOR NO KEY UPDATE%'`;
          if (count === waiting.length) break;
          if (Date.now() >= deadline) assert.fail("Expected both signed approvals to reach the section lock");
          await delay(10);
        }
      }
    }, { timeout: 10_000 });
    return Promise.all(waiting);
  };

  const effects = async (item: Review, won: boolean) => {
    const { id, title, actor, base, text } = item;
    const idempotencyKey = jobKeys.applyAcceptedChange(id);
    const [row, decisions, audits, revisions, jobs, ledger] = await Promise.all([
      db.specChangeProposal.findUniqueOrThrow({ where: { id } }),
      db.decisionRecord.findMany({ where: { projectId, title } }),
      db.auditEvent.findMany({ where: { projectId, entityId: id, eventType: "change_proposal_accepted" } }),
      db.liveDocSectionRevision.findMany({ where: { projectId, proposalId: id } }),
      db.desktopJob.findMany({ where: { name: JobNames.applyAcceptedChange, idempotencyKey } }),
      db.jobRun.findMany({ where: { idempotencyKey } })
    ]);
    assert.deepEqual([decisions.length, audits.length, revisions.length, jobs.length, ledger.length],
      won ? [1, 1, 1, 1, 1] : [0, 0, 0, 0, 0]);
    assert.equal(row.acceptedBrainVersionId, null);
    assert.deepEqual(row.oldUnderstandingJson, base);
    if (!won) {
      assert.deepEqual([row.status, row.acceptedBy, row.acceptedAt, row.decisionRecordId], ["needs_review", null, null, null]);
      assert.equal(await item.read(), item.reviewedDigest);
      return;
    }
    assert.equal(row.status, "accepted");
    assert.equal(row.decisionRecordId, decisions[0].id);
    assert.equal(decisions[0].statement, text);
    assert.deepEqual(decisions[0].acceptedAt, row.acceptedAt);
    assert(row.acceptedAt);
    const revision = revisions[0];
    assert.deepEqual([row.acceptedBy, decisions[0].acceptedBy, audits[0].actorUserId, revision.actorUserId],
      [actor.id, actor.id, actor.id, actor.id]);
    assert.deepEqual([jobs[0].status, ledger[0].status], ["queued", "pending"]);
    assert(validRevisionBody(revision));
    assert.deepEqual([revision.documentSectionId, revision.previousContent, revision.nextContent],
      [base.documentSectionId, base.content, text]);
    const prior = base.revisionId ? await db.liveDocSectionRevision.findUniqueOrThrow({ where: { id: base.revisionId } }) : null;
    for (const source of [row, revision]) {
      const pins = readLineage(source.lineageJson);
      assert(pins?.some(pin => prior ? pin.kind === "revision" && pin.id === prior.id && pin.hash === revisionRef(prior).hash
        : pin.kind === "document_passage" && pin.id === base.documentSectionId && pin.hash));
    }
    const effective = await engine.context.services.liveDocService.getSectionHistory(projectId, "doc:" + base.documentSectionId, manager.id);
    assert.equal(effective.section.currentContent, text);
    return { documentSectionId: base.documentSectionId, content: text, revisionId: revision.id };
  };
  const stale = { status: 409, code: "proposal_section_changed" };
  const race = async (base: Base, reverse: boolean) => {
    const a = await review(base, "Require five reviewers.", manager);
    const b = await review(base, "Require six reviewers.", delegate);
    const [winner, loser] = reverse ? [b, a] : [a, b];
    const [accepted, rejected] = await contend(winner, loser);
    assert.equal(accepted.status, 200);
    assert.deepEqual(rejected, stale);
    const current = await effects(winner, true);
    assert(current);
    await effects(loser, false);
    assert.deepEqual(await loser.accept(), stale);
    await effects(loser, false);
    const mismatch = await create(base, loser.text, "Stale section author");
    assert.equal(mismatch.statusCode, 409);
    assert.equal(mismatch.json().error.code, stale.code);
    console.log("PASS signed same-base replacements, winner", reverse ? "delegate" : "manager",
      "with one decision, audit, revision and queued apply, no loser effects");
    return { current, loser };
  };

  const first = await race(start, false);
  const revert = await review(first.current, start.content, delegate);
  const unrelated = await review(independent, "A separate section changed independently.", manager);
  assert.deepEqual((await contend(revert, unrelated)).map(result => result.status), [200, 200]);
  const restored = await effects(revert, true);
  assert(restored);
  await effects(unrelated, true);
  assert.deepEqual(await first.loser.accept(), stale);
  await effects(first.loser, false);
  console.log("PASS different sections both committed, original passage review blocked after identical restoration");

  const second = await race(restored, true);
  const again = await review(second.current, start.content, manager);
  assert.equal((await again.accept()).status, 200);
  const newBase = await effects(again, true);
  assert(newBase && newBase.revisionId !== restored.revisionId && newBase.content === restored.content);
  assert.deepEqual(await second.loser.accept(), stale);
  await effects(second.loser, false);
  const fresh = await review(newBase, second.loser.text, manager);
  assert.equal((await fresh.accept()).status, 200);
  await effects(fresh, true);
  await effects(second.loser, false);
  console.log("PASS repeated text under another revision required a fresh signed review");
}
