// The --history harness has already verified both principals and the
// socket-only disposable cluster. No token or project content is logged.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { proposalReviewDigest } from "../src/modules/changes/decision-snapshot.js";

type Engine = Awaited<ReturnType<typeof createLocalEngine>>;

export async function verifyClientShareGuard(
  engine: Engine, owner: PrismaClient, sourceProjectId: string, actor: string,
  credentials: {email: string; password: string}
) {
  const services = engine.context.services;
  const { orgId } = await owner.project.findUniqueOrThrow({ where: { id: sourceProjectId } });
  const { id: projectId } = await services.projectService.createProject({ orgId, actorUserId: actor, name: "Client scope" });
  const base = "/v1/projects/" + projectId;
  const login = await services.authService.login({ ...credentials, sessionMode: "bearer" });
  const local = { "x-orchestra-local-token": engine.localToken };
  const headers = { ...local, authorization: "Bearer " + login.accessToken };
  const drain = async () => {
    for (let n = 0; n < 50; n++) if (!await engine.worker.runOnce()) return;
    assert.fail("The client share fixture did not drain");
  };
  const upload = async (title: string, body: string) => {
    const response = await engine.app.inject({ method: "POST", url: base + "/documents/upload", headers,
      payload: { title, kind: "prd", visibility: "shared_with_client", pastedText: "# " + title + "\n\n" + body } });
    assert.equal(response.statusCode, 200);
    await drain();
    const { documentId, documentVersionId } = response.json().data;
    const section = await owner.documentSection.findFirstOrThrow({ where: { projectId, documentVersionId } });
    return { documentId, documentVersionId, section };
  };
  const shared = await upload("Launch policy", "The launch workflow must follow the review policy.");
  const manager = base + "/client-shares";
  const created = await engine.app.inject({ method: "POST", url: manager, headers, payload: {
    name: "Allowlisted documents", config: { showAcceptedChangeSummaries: true, showPreview: false,
      allowedDocumentIds: [shared.documentId] }
  } });
  assert.equal(created.statusCode, 200);
  const { token, share } = created.json().data;
  assert(token && !("tokenHash" in share));
  const where = { id: share.id as string };
  const grant = await owner.projectClientShare.findUniqueOrThrow({ where });
  const patch = async (config: Record<string, unknown>) => engine.app.inject({
    method: "PATCH", headers, url: manager + "/" + share.id, payload: { config }
  });
  const access = (path: string, key = token) => engine.app.inject({ url: "/v1/client/" + key + path, headers: local });
  const read = async (path: string) => {
    const response = await access(path);
    assert.equal(response.statusCode, 200, "Shared route denied " + path.split("/")[1] + " " + response.statusCode);
    assert(!(response.body.includes(token) || response.body.includes(grant.tokenHash) || response.body.includes(actor)));
    assert.equal(response.headers["cache-control"], "private, no-store");
    return response.json().data;
  };
  const initial = await read("/bootstrap");
  assert(initial.project.id === projectId && !initial.capabilities.preview);
  assert((await read("/brain/graph")).nodes.length > 0);
  const list = "/documents", preview = list + "/" + shared.documentId;
  const anchor = preview + "/anchors/" + encodeURIComponent(shared.section.anchorId);
  assert.equal((await read(list)).length, 1);
  assert((await read(preview + "/view")).sections.length > 0);
  assert((await read(preview + "/search?q=launch")).length > 0);
  const node = await owner.brainNode.findFirstOrThrow({ where: { projectId, artifactVersion: { status: "accepted" } } });
  const description = "Require two reviewers.";
  const statement = "Require five reviewers.";
  const proposed = await services.changeProposalService.create(projectId, actor, {
    title: "Launch review", summary: description, proposalType: "decision_change", newUnderstanding: { statement },
    affectedDocumentSectionIds: [shared.section.id], affectedBrainNodeIds: [node.id],
    communicationMessageIds: [], externalEvidenceRefs: ["manual-review"]
  });
  const pending = await owner.specChangeProposal.findUniqueOrThrow({ where: { id: proposed.id },
    include: { links: true, decisionRecord: true } });
  const accepted = await engine.app.inject({ method: "POST", headers,
    url: base + "/change-proposals/" + proposed.id + "/accept",
    payload: { reviewedDigest: proposalReviewDigest(pending) } });
  assert.equal(accepted.statusCode, 200);
  await drain();
  for (const path of ["/project-summary", "/brain", preview + "/view", anchor, anchor + "/provenance"]) {
    const text = JSON.stringify(await read(path));
    assert(text.includes(statement) && !text.includes(description) && !text.includes(proposed.id),
      "Unverified client wording " + path.split("/")[1]);
  }
  for (const artifactType of ["product_brain", "live_doc"] as const) {
    const artifact = await owner.artifactVersion.findFirstOrThrow({ where: { projectId, artifactType, status: "accepted" } });
    const text = JSON.stringify(artifact.payloadJson);
    assert(text.includes(statement) && !text.includes(description));
  }
  const privateTitle = "Restricted prospect discovery";
  const other = await upload(privateTitle, "The private workflow must use an undisclosed coordinator.");
  const partial = await patch({ showGraph: false });
  assert.equal(partial.statusCode, 200);
  assert.equal(partial.json().data.config.showPreview, false);
  assert.deepEqual(partial.json().data.config.allowedDocumentIds, [shared.documentId]);
  assert.equal((await access("/brain/graph")).statusCode, 403);
  assert.equal((await patch({ showGraph: true })).statusCode, 200);
  assert.equal((await read("/brain/graph")).nodes.length, 0);
  assert.equal((await read(list)).length, 1);
  assert.equal((await read("/project-summary")).summary.sharedDocumentCount, 1);
  assert.equal((await access(list + "/" + other.documentId + "/view")).statusCode, 404);
  for (const path of ["/project-summary", "/brain", "/brain/graph", list]) {
    const body = JSON.stringify(await read(path));
    assert(!body.includes(privateTitle) && !body.includes(other.documentId) && !body.includes("undisclosed coordinator"));
  }
  console.log("PASS token reads preserve approved wording and reject hidden Brain dependencies and partial-update expansion");

  // Reject a foreign current-version pointer, archived document, missing
  // provider binding and a visible document derived from a restricted one.
  const version = await owner.documentVersion.findUniqueOrThrow({ where: { id: shared.documentVersionId } });
  const restricted = await owner.documentVersion.findUniqueOrThrow({ where: { id: other.documentVersionId } });
  const docWhere = { id: shared.documentId };
  for (const kind of ["alias", "archive", "provider", "derived"] as const) {
    try {
      if (kind === "alias") await owner.document.update({ where: docWhere, data: { currentVersionId: other.documentVersionId } });
      if (kind === "archive") await owner.document.update({ where: docWhere, data: { archivedAt: new Date() } });
      if (kind === "provider") await owner.documentVersion.update({ where: { id: version.id }, data: { sourceLabel: "google_drive" } });
      if (kind === "derived") await owner.documentVersion.update({ where: { id: version.id }, data: {
        lineageJson: { __lineage: { v: 1, refs: [{ kind: "document_version", id: restricted.id,
          hash: restricted.checksumSha256, revision: restricted.parseRevision }] } }
      } });
      assert.equal((await read(list)).length, 0);
      assert.equal((await read("/project-summary")).summary.sharedDocumentCount, 0);
      const denied = await access(preview + "/view");
      assert.equal(denied.statusCode, 404);
      assert(!denied.body.includes(shared.section.normalizedText));
    } finally {
      await owner.document.update({ where: docWhere, data: { currentVersionId: version.id, archivedAt: null } });
      await owner.documentVersion.update({ where: { id: version.id }, data: { sourceLabel: version.sourceLabel,
        lineageJson: version.lineageJson == null ? Prisma.DbNull : version.lineageJson as Prisma.InputJsonObject } });
    }
    assert.equal((await read(list)).length, 1);
  }
  console.log("PASS token list, count and preview enforce reciprocal ownership, withdrawal and derived access");

  const waitForLock = async (tx: Prisma.TransactionClient, pattern: string) => {
    const [{ blocker }] = await tx.$queryRaw<{ blocker: number }[]>`SELECT pg_backend_pid() AS blocker`;
    const deadline = Date.now() + 7000;
    for (;;) {
      const [row] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE usename = 'decision_runtime' AND wait_event_type = 'Lock'
        AND query ILIKE ${pattern} AND ${blocker} = ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      if (row.blocked) return;
      if (Date.now() >= deadline) assert.fail("Client share request did not reach the expected lock");
      await delay(15);
    }
  };
  const calls: Array<Promise<number>> = [];
  const count = () => owner.projectClientShare.count({ where: {projectId} });
  const before = await count();
  try {
    await owner.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
      calls.push(engine.app.inject({ method: "POST", url: manager, headers, payload: { name: "Withdrawn grant" } })
        .then(response => response.statusCode));
      await waitForLock(tx, "%INSERT INTO%audit_events%");
      await tx.projectMember.updateMany({ where: { projectId, userId: actor }, data: { projectRole: "dev" } });
    }, { timeout: 14000 });
    assert.deepEqual(await Promise.all(calls), [403]);
    assert.equal(await count(), before);
  } finally {
    await owner.projectMember.updateMany({ where: { projectId, userId: actor }, data: { projectRole: "manager" } });
  }
  console.log("PASS client share grant rolled back after manager demotion during audit");

  for (const reason of ["visibility", "scope", "rotation"] as const) {
    const pending: Array<ReturnType<typeof access>> = [];
    let replacement: string | undefined;
    try {
      await owner.$transaction(async tx => {
        await tx.$executeRaw`LOCK TABLE document_sections IN ACCESS EXCLUSIVE MODE`;
        pending.push(access(anchor));
        await waitForLock(tx, "%SELECT%document_sections%");
        if (reason === "visibility") await tx.document.update({ where: docWhere, data: { visibility: "internal" } });
        if (reason === "scope") assert.equal((await patch({ allowedDocumentIds: [other.documentId] })).statusCode, 200);
        if (reason === "rotation") {
          const changed = await engine.app.inject({ method: "POST", headers, url: manager + "/" + share.id + "/rotate-token" });
          assert.equal(changed.statusCode, 200);
          replacement = changed.json().data.token;
        }
      }, { timeout: 14000 });
      const [denied] = await Promise.all(pending);
      assert.equal(denied.statusCode, 404);
      assert(!denied.body.includes(statement) && !denied.body.includes(shared.section.normalizedText));
    } finally {
      if (reason === "visibility") await owner.document.update({ where: docWhere, data: { visibility: "shared_with_client" } });
      if (reason === "scope") assert.equal((await patch({ allowedDocumentIds: [shared.documentId] })).statusCode, 200);
    }
    if (reason === "rotation") {
      assert(replacement && replacement !== token);
      assert.equal((await access("/bootstrap", replacement)).statusCode, 200);
      const revoked = await engine.app.inject({ method: "POST", headers, url: manager + "/" + share.id + "/revoke" });
      assert.equal(revoked.statusCode, 200);
      assert.equal((await access("/bootstrap", replacement)).statusCode, 410);
      assert.equal((await engine.app.inject({ method: "POST", headers, url: manager + "/" + share.id + "/rotate-token" })).statusCode, 410);
    } else assert.equal((await access(anchor)).statusCode, 200);
    console.log("PASS token response withheld during hydration after concurrent " + reason);
  }
}
