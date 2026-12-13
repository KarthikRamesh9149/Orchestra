// The guarded history runner verifies the isolated database, socket, builder
// and restricted runtime before handing us these connections.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import type { TruthInboxItem } from "../src/modules/truth-inbox/truth-inbox.types.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;

export async function verifyInboxGuard(...args: Parameters<typeof exercise>) {
  try {
    await exercise(...args);
  } catch (error) {
    // Keep synthetic authorization headers and private content out of logs.
    const failure = error as { stack?: string; actual?: unknown; expected?: unknown; code?: string };
    const line = failure.stack?.match(/mission-inbox-guard-postgres\.ts:(\d+):/)?.[1] ?? "unknown";
    console.error("Signed inbox guard", line, failure.code && /^[A-Za-z_0-9]{1,60}$/.test(failure.code) ? failure.code : "",
      typeof failure.actual === "number" && typeof failure.expected === "number"
        ? { actual: failure.actual, expected: failure.expected } : {});
    throw error;
  }
}

async function exercise(engine: Engine, db: PrismaClient, orgId: string, actor: string,
  headers: Record<string, string>, credentials: { email: string; password: string }) {
  const { authService } = engine.context.services;
  const peerEmail = randomUUID() + "@example.invalid", password = randomUUID() + randomUUID();
  const peer = await db.user.create({ data: { orgId, email: peerEmail, normalizedEmail: peerEmail, displayName: "Second manager",
    passwordHash: await hashPassword(password, 4), globalRole: "member", workspaceRoleDefault: "manager" } });
  const key = { organizationId: orgId, userId: peer.id };
  await db.organizationMembership.upsert({ where: { organizationId_userId: key }, update: {},
    create: { ...key, globalRole: "member", workspaceRoleDefault: "manager" } });
  const other = await authService.login({ email: peerEmail, password, sessionMode: "bearer" });
  const colleague = { ...headers, authorization: "Bearer " + other.accessToken };
  const { id: projectId } = await db.project.create({ data: {
    orgId, name: "Shared inbox", slug: "inbox-" + randomUUID(), status: "active", createdBy: actor,
    members: { create: [{ userId: actor, projectRole: "manager" }, { userId: peer.id, projectRole: "manager" }] }
  } });
  const document = async () => {
    const versionId = randomUUID();
    const doc = await db.document.create({ data: {
      projectId, uploadedBy: actor, title: "Inbox source " + randomUUID(), visibility: "internal", kind: "reference",
      currentVersionId: versionId
    } });
    await db.documentVersion.create({ data: {
      id: versionId, projectId, documentId: doc.id, uploadedBy: actor, fileKey: "fixture/" + doc.id,
      checksumSha256: createHash("sha256").update(doc.id).digest("hex"), fileSize: 12, mimeType: "text/plain", status: "ready"
    } });
    const section = await db.documentSection.create({ data: {
      projectId, documentVersionId: versionId, sectionKey: "intro", headingPath: ["Project"], anchorId: "intro",
      normalizedText: "Source " + randomUUID(), orderIndex: 0
    } });
    return { doc, section };
  };
  const direct = await document(), indirect = await document();
  const artifact = await db.artifactVersion.create({ data: {
    projectId, artifactType: "brain_graph", versionNumber: 1, status: "accepted", acceptedAt: new Date(),
    payloadJson: { __lineage: { v: 1, refs: [] } }
  } });
  const node = await db.brainNode.create({ data: {
    projectId, artifactVersionId: artifact.id, nodeKey: "flow", nodeType: "flow",
    title: "Launch", summary: "Original review", status: "active"
  } });
  const affected = (linkRefId: string) => ({
    projectId, linkType: "document_section" as const, relationship: "affected" as const, linkRefId
  });
  const wrong = "Obsolete two-reviewer summary " + randomUUID(), approved = "Five reviewers " + randomUUID();
  const prior = await db.specChangeProposal.create({ data: {
    projectId, title: "Older decision", summary: wrong, proposalType: "requirement_change", status: "accepted",
    acceptedBy: actor, acceptedAt: new Date(), newUnderstandingJson: { statement: approved, description: wrong },
    links: { create: [affected(direct.section.id), affected(indirect.section.id)] }
  } });
  const proposal = await db.specChangeProposal.create({ data: {
    projectId, title: "Pending review " + randomUUID(), summary: "Scope " + randomUUID(),
    proposalType: "clarification", status: "needs_review",
    links: { create: [affected(direct.section.id), {
      projectId, linkType: "brain_node", relationship: "affected", linkRefId: node.id
    }] }
  } });
  const base = "/v1/projects/" + projectId + "/truth-inbox";
  const path = base + "/proposal%3A" + proposal.id;
  const get = async (url = path, auth: Record<string, string> = headers) =>
    engine.app.inject({ url, headers: auth });
  const read = async (auth = headers): Promise<TruthInboxItem> => {
    const response = await get(path, auth);
    assert.equal(response.statusCode, 200);
    const item = response.json().data as TruthInboxItem;
    assert.match(item.stateDigest, /^[0-9a-f]{64}$/);
    assert.equal(item.sourceFingerprint, item.reviewDigest);
    return item;
  };
  const initial = await read(), second = await read(colleague);
  assert.equal(second.stateDigest, initial.stateDigest);
  const command = async (auth: Record<string, string>, item: TruthInboxItem,
    fields: { note: string } | { assignedUserId: string | null }) =>
    engine.app.inject({ method: "POST", url: path + "/actions/" + ("note" in fields ? "request_clarification" : "assign_owner"),
      headers: auth, payload: { ...fields, reviewedDigest: item.reviewDigest, stateDigest: item.stateDigest } });
  const state = () => db.truthInboxItemState.findFirstOrThrow({ where: { projectId, sourceType: "proposal", sourceId: proposal.id } });
  const audits = () => db.auditEvent.findMany({ where: { projectId, entityId: initial.id, eventType: { startsWith: "truth_inbox." } } });
  const candidates = [
    { headers, owner: actor, note: "Private question " + randomUUID() },
    { headers: colleague, owner: peer.id, note: "Alternative question " + randomUUID() }
  ];
  const race = async (item: TruthInboxItem, action: "note" | "owner") => {
    const attempts = candidates.map(person => () => command(person.headers, item,
      action === "note" ? { note: person.note } : { assignedUserId: person.owner }));
    const replies = await Promise.all(attempts.map(send => send()));
    assert.deepEqual(replies.map(response => response.statusCode).sort(), [200, 409]);
    const index = replies.findIndex(response => response.statusCode === 200);
    const loser = replies[1 - index];
    assert.equal(loser.json().error.code, "truth_inbox_edit_conflict");
    assert(!candidates.some(candidate => loser.body.includes(candidate.note)));
    const saved = await state(), winner = candidates[index];
    assert.equal(saved.actorUserId, winner.owner);
    if (action === "note") assert.equal(saved.clarificationNote, winner.note);
    else assert.equal(saved.assignedUserId, winner.owner);
    const replay = await attempts[index]();
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().data.replayed, true);
    assert.equal(replay.json().data.item.stateDigest, replies[index].json().data.item.stateDigest);
    assert.deepEqual(await state(), saved);
    const events = await audits();
    assert.equal(events.length, action === "note" ? 1 : 2);
    assert(!candidates.some(candidate => JSON.stringify(events).includes(candidate.note)));
    const fresh = await read();
    assert.equal(fresh.stateDigest, replay.json().data.item.stateDigest);
    assert.notEqual(item.stateDigest, fresh.stateDigest);
    assert.equal(item.sourceFingerprint, fresh.sourceFingerprint);
    return fresh;
  };
  const clarified = await race(initial, "note");
  const owned = await race(clarified, "owner");
  assert.deepEqual(owned.clarification, clarified.clarification);
  assert.equal((await command(headers, clarified, { assignedUserId: null })).statusCode, 409);
  assert.equal((await command(colleague, initial, { note: "Overwritten" })).statusCode, 409);
  assert.equal((await audits()).length, 2);
  console.log("PASS signed competing clarification and owner edits retain a single winner, exact retry and private audit");
  const archived = await get(base + "/proposal%3A" + prior.id + "/packet");
  assert.equal(archived.statusCode, 200);
  assert.deepEqual(archived.json().data.item.reviewWording, [approved]);
  assert.equal(archived.json().data.item.comparison.acceptedWording, approved);
  assert(!archived.body.includes(wrong));
  const packet = await get(path + "/packet");
  assert.equal(packet.statusCode, 200);
  assert(packet.body.includes(approved) && !packet.body.includes(wrong));
  console.log("PASS signed packet and impact map distinguish explicit approval wording from its summary and description");

  // Wait for an observed database lock. The access change is committed
  // before the command can read past that statement.
  const blocked = async (kind: "source" | "state" | "impact" | "audit", start: () => ReturnType<typeof get>,
    change: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const attempts: ReturnType<typeof get>[] = [];
    await db.$transaction(async tx => {
      if (kind === "state") await tx.$executeRaw`LOCK TABLE truth_inbox_item_states IN ACCESS EXCLUSIVE MODE`;
      if (kind === "impact") await tx.$executeRaw`LOCK TABLE agent_markdown_file_versions IN ACCESS EXCLUSIVE MODE`;
      if (kind === "audit") await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
      if (kind === "source") await tx.$queryRaw`SELECT id FROM spec_change_proposals WHERE id = ${proposal.id}::uuid FOR UPDATE`;
      const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker`;
      const pattern = { state: "%truth_inbox_item_states%", impact: "%agent_markdown_file_versions%",
        source: "%spec_change_proposals%FOR UPDATE%", audit: "%INSERT INTO%audit_events%" }[kind];
      attempts.push(start());
      const deadline = Date.now() + 8000;
      for (;;) {
        const [row] = await db.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
            AND query ILIKE ${pattern} AND ${blocker} = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
        if (row.waiting) break;
        if (Date.now() >= deadline) assert.fail("No runtime lock observed");
        await delay(15);
      }
      await change(tx);
    }, { timeout: 15000 });
    return attempts[0];
  };
  const denied = (response: Awaited<ReturnType<typeof get>>) => {
    assert([401, 403, 404, 409].includes(response.statusCode), "Unexpected response status");
    assert(!response.json().data);
    for (const marker of [proposal.title, proposal.summary, ...candidates.map(person => person.note), approved, wrong,
      direct.section.normalizedText, "awaitingDecision", "countsByCategory"]) assert(!response.body.includes(marker));
  };
  const before = await state();
  const member = await db.projectMember.findFirstOrThrow({ where: { projectId, userId: peer.id } });
  denied(await blocked("source", () => command(colleague, owned, { note: "Late edit" }), tx =>
    tx.projectMember.update({ where: { id: member.id }, data: { canApproveTruthChanges: !member.canApproveTruthChanges } })));
  assert.deepEqual(await state(), before);
  assert.equal((await audits()).length, 2);
  const changeVisibility = (tx: Prisma.TransactionClient, id: string, hidden: boolean) =>
    tx.document.update({ where: { id }, data: { archivedAt: hidden ? new Date() : null } });
  denied(await blocked("audit", () => command(headers, owned, { note: "Before withdrawal" }),
    tx => changeVisibility(tx, direct.doc.id, true)));
  assert.deepEqual(await state(), before);
  assert.equal((await audits()).length, 2);
  await changeVisibility(db, direct.doc.id, false);
  console.log("PASS signed write rejects a changed same-role grant or source withdrawal during audit and rolls back state and audit");

  // Withdrawing the earlier proposal's independent source must invalidate
  // the impact map without taking away the directly backed pending item.
  denied(await blocked("impact", () => get(path + "/packet"), tx => changeVisibility(tx, indirect.doc.id, true)));
  const reduced = await get(path + "/packet", colleague);
  assert.equal(reduced.statusCode, 200);
  assert(reduced.body.includes(proposal.title) && !reduced.body.includes(approved));
  await changeVisibility(db, indirect.doc.id, false);
  console.log("PASS signed packet withholds a withdrawn secondary source during impact hydration and preserves the direct item");

  for (const url of [base, base + "?source=proposal", path, path + "/packet", base + "?severity=critical"]) {
    const login = await authService.login({ ...credentials, sessionMode: "bearer" });
    const auth = { ...headers, authorization: "Bearer " + login.accessToken };
    const loggedOut = await blocked("state", () => get(url, auth), async () => authService.logout(login.refreshToken));
    denied(loggedOut);
    assert.equal((await read(colleague)).stateDigest, owned.stateDigest);
    denied(await blocked("state", () => get(url), tx => changeVisibility(tx, direct.doc.id, true)));
    assert.equal((await get(path, colleague)).statusCode, 404);
    await changeVisibility(db, direct.doc.id, false);
    assert.equal((await read(colleague)).stateDigest, owned.stateDigest);
  }
  console.log("PASS signed recent, filtered history, detail, packet and empty-filter totals reject logout and source withdrawal");

  // An unrelated project edit may advance the cluster snapshot. The scoped
  // re-read must preserve this viewer's legitimate result.
  const intact = await blocked("state", () => get(base), tx => tx.organization.create({ data: {
    slug: "other-" + randomUUID(), name: "Unrelated tenant"
  } }));
  assert.equal(intact.statusCode, 200);
  assert(intact.body.includes(proposal.title));
  await db.specChangeProposal.createMany({ data: Array.from({ length: 201 }, (_, index) => ({
    projectId, title: "Other " + index, summary: "Closed", proposalType: "clarification" as const, status: "rejected" as const
  })) });
  assert.equal((await read()).stateDigest, owned.stateDigest);
  const olderLogin = await authService.login({ ...credentials, sessionMode: "bearer" });
  const older = { ...headers, authorization: "Bearer " + olderLogin.accessToken };
  denied(await blocked("state", () => get(path, older), () => authService.logout(olderLogin.refreshToken)));
  assert.equal((await read(colleague)).stateDigest, owned.stateDigest);
  console.log("PASS signed unrelated writes permit unchanged projections and older-item fallback still verifies its viewer");
}
