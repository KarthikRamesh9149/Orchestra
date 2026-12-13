import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { hashPassword } from "../src/lib/auth/password.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { ingestDesktopSlack } from "../src/desktop/slack-ingest.js";
import { ingestDesktopGitHub } from "../src/desktop/github-ingest.js";
import { findStoredDesktopDriveRevision, ingestDesktopDrive } from "../src/desktop/drive-ingest.js";
import { applyDesktopSourceAccess } from "../src/desktop/source-access.js";
import type { DesktopSourceAccess } from "../src/desktop/source-access-contract.js";
import { authorizeLineage, readLineage, sealLineage } from "../src/lib/retrieval/lineage.js";
import { authorizeDocumentEvidence, readableCommunicationSelect, readableCommunicationWhere,
  canReadCommunicationMessage, readableCommunicationSql } from "../src/lib/retrieval/source-access.js";

// No network provider. Exercise native ingestion, the local worker, real
// authorization, signed Fastify calls and the durable private command handler.
export async function verifyConnectors(db: PrismaClient, options: { databaseUrl: string; installationRoot: string }) {
  let engine = await createLocalEngine(options);
  try {
    const org = await db.organization.create({ data: { name: "Fixture A", slug: "connectors-a" } });
    const foreign = await db.organization.create({ data: { name: "Fixture B", slug: "connectors-b" } });
    const newUser = async (name: string, orgId: string) => {
      const email = name + "@example.invalid";
      const user = await db.user.create({ data: {
        email, normalizedEmail: email, orgId, globalRole: "owner", displayName: name, workspaceRoleDefault: "manager"
      } });
      const key = { organizationId: orgId, userId: user.id };
      await db.organizationMembership.upsert({ where: { organizationId_userId: key },
        create: { ...key, globalRole: "owner", workspaceRoleDefault: "manager" }, update: {} });
      return { id: user.id, orgId };
    };
    const actor = await newUser("native", org.id);
    const colleague = await newUser("other", org.id);
    const outsider = await newUser("foreign", foreign.id);
    const { id: projectId } = await engine.context.services.projectService.createProject({
      orgId: org.id, actorUserId: actor.id, name: "Native bindings"
    });
    const member = await db.projectMember.create({ data: { projectId, userId: colleague.id, projectRole: "manager" } });
    const slackInput = (id: string, indexes: number[], deleted: number[] = []) => {
      const stamp = (i: number) => `178900000${i}.000001`;
      return { operation: "desktop.slack.ingest", projectId, teamName: "Synthetic", teamId: "TBOUND",
        channel: { id, name: id.toLowerCase() },
        messages: indexes.map(i => ({ ts: stamp(i), threadTs: stamp(i), user: "UTEST",
          text: `Indigo Lantern gate ${id}${i} requires an independent reviewer for every release.` })),
        deletedTimestamps: deleted.map(stamp) };
    };
    const driveInput = (fileId: string, version = "1") => ({
      operation: "desktop.drive.ingest", projectId, fileId, version, modifiedTime: "2026-09-13T01:00:00Z",
      name: "Marigold " + fileId, fileName: "Marigold.txt", mimeType: "text/plain", contentType: "text/plain",
      base64: Buffer.from(`Marigold clinic ${fileId} requires a regional inspector for each release. Revision ${version}.`).toString("base64")
    });
    const githubInput = (id: number, prs: number[]) => ({
      operation: "desktop.github.ingest", projectId, repository: {
        id, installationId: 41, full_name: "test/fixture" + id, private: true, default_branch: "main"
      }, items: prs.map(number => ({
        evidenceType: "github_pull_request", providerId: `pr:${id}:${number}`, title: `Amethyst canopy ${id}-${number}`,
        summary: "Amethyst canopy needs a signed review from the branch maintainer.", sha: "d".repeat(40),
        branch: "main", pullRequestNumber: number, status: "open", occurredAt: "2026-09-12T01:00:00Z",
        sourceUrl: `https://github.com/test/fixture${id}/pull/${number}`
      }))
    });
    const slack = (id: string, indexes: number[], deleted?: number[]) =>
      ingestDesktopSlack(engine.context.prisma, actor, slackInput(id, indexes, deleted));
    const drive = (id: string) => ingestDesktopDrive(engine.context.prisma, actor, driveInput(id), engine.context.services.documentService);
    const github = (id: number, prs: number[]) => ingestDesktopGitHub(engine.context.prisma, actor, githubInput(id, prs));
    const update = (change: Omit<DesktopSourceAccess, "operation"> & { teamId?: string; visibleResourceIds?: string[] }, owner = actor) =>
      applyDesktopSourceAccess(engine.context.prisma, owner, { operation: "desktop.source.access", ...change });
    const drain = async () => {
      for (let i = 0; i < 120; i++) if (!await engine.worker.runOnce()) return;
      assert.fail("Worker did not finish");
    };
    await slack("CALPHA", [1, 2]);
    await slack("CBETA", [3]);
    await drive("paperalpha");
    await drive("paperbeta");
    await github(51, [1, 2]);
    await github(52, [3]);
    await drain();
    const messages = await db.communicationMessage.findMany({ where: { projectId }, orderBy: { providerMessageId: "asc" } });
    const documents = await db.projectDriveFile.findMany({ where: { projectId }, orderBy: { driveFileId: "asc" } });
    const evidence = await db.gitHubEngineeringEvidence.findMany({ where: { projectId }, orderBy: { providerId: "asc" } });
    assert.deepEqual([messages.length, documents.length, evidence.length], [3, 2, 3]);
    const refs = [
      ...messages.map(item => ({ kind: "message", id: item.id })),
      ...documents.map(item => ({ kind: "document_version", id: item.documentVersionId! })),
      ...evidence.map(item => ({ kind: "github_evidence", id: item.id })),
      ...documents.map(item => ({ kind: "drive_file", id: item.id }))
    ];
    const view = async (owner = actor) => (await authorizeLineage(engine.context.prisma, projectId, owner.id,
      refs.map(ref => [ref]))).map(Boolean).map(Number).join("");
    // Check both query surfaces. The lexical shortlist uses SQL before its
    // limit and the Prisma path validates correlated sources in memory.
    const readers = async (expectedMessageIndexes: number[], expectedFileIndexes: number[]) => {
      const context = engine.context.prisma;
      const allowed = await context.communicationMessage.findMany({
        where: readableCommunicationWhere(projectId), select: { id: true, ...readableCommunicationSelect }
      });
      const fromPrisma = allowed.filter(canReadCommunicationMessage).map(row => row.id).sort();
      const fromSql = await context.$queryRaw<Array<{id: string}>>`
        SELECT DISTINCT cm.id FROM communication_message_chunks cmc
        JOIN communication_messages cm ON cm.id = cmc.message_id
        JOIN communication_threads ct ON ct.id = cmc.thread_id
        JOIN communication_connectors cc ON cc.id = cmc.connector_id
        WHERE cmc.project_id = ${projectId}::uuid AND ${Prisma.raw(readableCommunicationSql)}`;
      const expected = expectedMessageIndexes.map(i => messages[i].id).sort();
      assert.deepEqual(fromPrisma, expected);
      assert.deepEqual(fromSql.map(row => row.id).sort(), expected);
      for (const requireRoots of [true, false]) {
        const accessible = await authorizeDocumentEvidence(context, projectId, documents.map(file => ({
          documentVersionId: file.documentVersionId, documentVersion: { sourceLabel: "google_drive" }
        })), requireRoots);
        assert.deepEqual(accessible.map(row => row.documentVersionId).sort(),
          expectedFileIndexes.map(i => documents[i].documentVersionId).sort());
      }
    };
    // Message 1, 2 and 3, file revisions A and B, pull requests 1, 2 and 3,
    // then the explicit Drive file bindings A and B, in the same order as refs.
    const all = "1111111111";
    assert.equal(await view(), all);
    const seal = await sealLineage(engine.context.prisma, projectId, actor.id, refs);
    const mixed = async () => (await authorizeLineage(engine.context.prisma, projectId, actor.id, [seal.refs]))[0];
    assert.equal(await mixed(), true);
    const lookup = () => findStoredDesktopDriveRevision(engine.context.prisma, actor, {
      operation: "desktop.drive.revision", projectId, fileId: "paperalpha", modifiedTime: "2026-09-13T01:00:00Z", version: "1"
    });
    assert.ok(await lookup());
    const api = async (method: "GET" | "POST", path: string, payload?: object) => engine.app.inject({
      method, url: `/v1/projects/${projectId}/socrates/${path}`, payload,
      headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + engine.app.jwt.sign({
        userId: actor.id, orgId: actor.orgId, typ: "access", globalRole: "owner", workspaceRoleDefault: "manager"
      }) }
    });
    const ask = async (source: "slack" | "google_drive" | "github", question: string, ids: string[]) => {
      const response = await api("POST", "v1/ask", { question, selectedSources: [source], maxEvidence: 10,
        includeArtifacts: false, includeHistory: false });
      assert.equal(response.statusCode, 200, `${source} answer: ${response.statusCode}`);
      const answer = response.json().data;
      assert.equal(answer.costEstimate.modelCalls, 0);
      const stored = await db.socratesMessage.findUniqueOrThrow({ where: { id: answer.messageId } });
      const seen = readLineage(stored.answerPayloadJson)?.map(ref => ref.id) ?? [];
      assert.ok(ids.some(id => seen.includes(id)), `${source} retrieval skipped all current sources`);
      return { id: answer.messageId as string, sessionId: answer.sessionId as string, answer: answer.answer_md as string };
    };
    const askAll = () => Promise.all([
      ask("slack", "Which independent reviewer does Indigo Lantern require?", messages.map(m => m.id)),
      ask("google_drive", "What does the Marigold clinic require for each release?", documents.map(f => f.documentVersionId!)),
      ask("github", "Who reviews the Amethyst canopy?", evidence.map(item => item.id))
    ]);
    await readers([0, 1, 2], [0, 1]);
    const stories = await askAll();
    console.log("PASS desktop ingestion, content processing and three deterministic Socrates source selections");
    assert.equal(await view(outsider), "0000000000");
    for (const other of [colleague, outsider]) {
      await assert.rejects(ingestDesktopDrive(engine.context.prisma, other, driveInput("paperalpha"), engine.context.services.documentService));
      await assert.rejects(ingestDesktopSlack(engine.context.prisma, other, slackInput("CALPHA", [1])));
      await assert.rejects(ingestDesktopGitHub(engine.context.prisma, other, githubInput(51, [2])));
      await update({ provider: "drive", action: "withdraw" }, other);
      await update({ provider: "slack", teamId: "TBOUND", action: "withdraw" }, other);
      await update({ provider: "github", action: "withdraw" }, other);
    }
    assert.equal(await view(), all);
    console.log("PASS foreign tenants and other local identities cannot overwrite or withdraw existing grants");
    const disconnect = async () => {
      await update({ provider: "slack", teamId: "TBOUND", action: "retain" });
      await update({ provider: "drive", action: "retain" });
      await update({ provider: "github", action: "retain" });
    };
    await disconnect();
    await disconnect();
    await engine.close();
    engine = await createLocalEngine(options);
    await readers([0, 1, 2], [0, 1]);
    assert.equal(await view(), all);
    assert.equal(await mixed(), true);
    assert.equal(await lookup(), null);
    assert.equal((await db.communicationConnector.findUniqueOrThrow({ where: { id: messages[0].connectorId } })).status, "revoked");
    assert.equal((await db.projectDriveConnection.findUniqueOrThrow({ where: { id: documents[0].connectionId } })).status, "disconnected");
    await askAll();
    for (const story of stories) {
      const history = await api("GET", `sessions/${story.sessionId}/messages`);
      assert.equal(history.statusCode, 200);
      assert.ok(history.body.includes(story.id));
      assert.ok(history.body.includes(story.answer.split("\n")[0]));
    }
    console.log("PASS confirmed local retention survives duplicate disconnect, private engine restart, history and new questions");
    assert.equal(await view(colleague), all);
    await db.projectMember.update({ where: { id: member.id }, data: { isActive: false } });
    assert.equal(await view(colleague), "0000000000");
    await db.projectMember.update({ where: { id: member.id }, data: { isActive: true, projectRole: "client" } });
    assert.equal(await view(colleague), "0000000000");
    console.log("PASS retained imports require a current internal project membership");
    await slack("CALPHA", [1, 2]);
    await drive("paperalpha");
    await github(51, [1, 2]);
    assert.equal(await view(), all);
    assert.ok(await lookup());
    await update({ provider: "slack", teamId: "TBOUND", action: "withdraw" });
    await update({ provider: "drive", action: "withdraw" });
    await update({ provider: "github", action: "withdraw" });
    assert.equal(await view(), "0010100101");
    await readers([2], [1]);
    assert.equal(await mixed(), false);
    assert.equal(await lookup(), null);
    await disconnect();
    assert.equal(await view(), "0010100101");
    for (const story of stories) {
      const history = await api("GET", `sessions/${story.sessionId}/messages`);
      assert.equal(history.statusCode, 200);
      assert.ok(!history.body.includes(story.answer.split("\n").find(line => line.trim().length > 24)!));
    }
    console.log("PASS a fresh grant covers only reselected resources, provider withdrawal restricts their history and mixed dependencies");
    await slack("CALPHA", [1]);
    await github(51, [1]);
    await drive("paperalpha");
    assert.equal(await view(), "1011110111");
    assert.equal(await db.communicationMessageChunk.count({ where: { messageId: messages[0].id } }), 0);
    await drain();
    await readers([0, 2], [0, 1]);
    console.log("PASS renewed access queued a fresh index of the observed revision without restoring withdrawn sibling chunks");
    assert.ok(await lookup());
    console.log("PASS re-import restores only newly observed rows, leaving unseen Slack and GitHub evidence unavailable");
    await slack("CALPHA", [], [1]);
    await update({ provider: "drive", action: "trash", resourceId: "paperalpha" });
    await db.gitHubEngineeringEvidence.update({ where: { id: evidence[0].id }, data: { evidenceStatus: "deleted" } });
    assert.equal(await view(), "0010100101");
    await readers([2], [1]);
    const disabled = await authorizeDocumentEvidence(engine.context.prisma, projectId, [{
      documentVersionId: documents[0].documentVersionId, documentVersion: { sourceLabel: "google_drive" }
    }], false);
    assert.equal(disabled.length, 0);
    assert.equal(await lookup(), null);
    console.log("PASS explicit deletion blocks each source even with optional Drive roots");
    await slack("CALPHA", [1, 2]);
    await drive("paperalpha");
    await github(51, [1, 2]);
    assert.equal(await view(), all);
    await update({ provider: "slack", teamId: "TBOUND", action: "withdraw", visibleResourceIds: ["CALPHA"] });
    await update({ provider: "github", action: "withdraw", visibleResourceIds: ["51"] });
    assert.equal(await view(), all);
    await update({ provider: "slack", teamId: "TBOUND", action: "withdraw", visibleResourceIds: [] });
    await update({ provider: "github", action: "withdraw", visibleResourceIds: [] });
    assert.equal(await view(), "0011100111");
    console.log("PASS complete inventories checked live database grants without any refresh targets and preserved retained copies");
    await slack("CALPHA", [1, 2]);
    await github(51, [1, 2]);
    await update({ provider: "slack", teamId: "TBOUND", resourceId: "CALPHA", action: "withdraw" });
    await update({ provider: "github", resourceId: "51", action: "withdraw" });
    await update({ provider: "drive", resourceId: "paperalpha", action: "withdraw" });
    assert.equal(await view(), "0010100101");
    assert.equal((await db.projectDriveFile.findUniqueOrThrow({ where: { id: documents[0].id } })).trashed, false);
    assert.equal((await db.communicationMessage.findUniqueOrThrow({ where: { id: messages[0].id } })).isDeletedByProvider, false);
    console.log("PASS individual resource loss is distinct from deletion and preserves unrelated retained copies");
    await drive("paperalpha");
    await assert.rejects(ingestDesktopDrive(engine.context.prisma, actor, driveInput("paperalpha", "2"), {
      uploadFile: input => engine.context.services.documentService.uploadFile({
        ...input, bindSource: async (tx, revision) => {
          await update({ provider: "drive", resourceId: "paperalpha", action: "withdraw" });
          await input.bindSource!(tx, revision);
        }
      })
    }));
    assert.equal(await lookup(), null);
    assert.equal(await db.projectDriveSyncRoot.count({ where: { projectId, googleFileId: "paperalpha", selected: true } }), 0);
    assert.equal(await view(), "0010100101");
    console.log("PASS withdrawal during Drive upload cannot restore a denied root");
    await assert.rejects(ingestDesktopDrive(engine.context.prisma, actor, driveInput("pendingapproval"), {
      uploadFile: input => engine.context.services.documentService.uploadFile({
        ...input, bindSource: async (tx, revision) => {
          await db.projectMember.updateMany({ where: { projectId, userId: actor.id }, data: { projectRole: "dev" } });
          await input.bindSource!(tx, revision);
        }
      })
    }), /Manager access changed/);
    assert.equal(await db.projectDriveSyncRoot.count({ where: { projectId, googleFileId: "pendingapproval" } }), 0);
    await db.projectMember.updateMany({ where: { projectId, userId: actor.id }, data: { projectRole: "manager" } });
    await db.gitHubInstallation.update({ where: { id: evidence[0].installationId }, data: { suspendedAt: new Date() } });
    await assert.rejects(github(52, [3]), /not active/);
    assert.equal(await view(), "0010100001");
    console.log("PASS mid-upload role downgrade and suspended installation cannot publish or resurrect a source");
    await verifyDirectUploads(engine, db, await newUser("uploads", org.id));
  } finally {
    await engine.close();
  }
}


async function verifyDirectUploads(engine: Awaited<ReturnType<typeof createLocalEngine>>, db: PrismaClient,
  { id: userId, orgId }: { id: string; orgId: string }) {
  const { services, storage } = engine.context;
  const password = randomUUID() + randomUUID();
  const { email } = await db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password, 4) } });
  const { id: projectId } = await services.projectService.createProject({
    name: "Direct upload qualification", actorUserId: userId, orgId
  });
  const member = { projectId_userId: { projectId, userId } };
  const org = { organizationId_userId: { organizationId: orgId, userId } };
  const login = async () => {
    const { accessToken } = await services.authService.login({ email, password, sessionMode: "bearer" });
    return { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + accessToken };
  };
  let headers = await login();
  const url = `/v1/projects/${projectId}/documents/upload`;
  const payload = { kind: "prd", title: "Direct upload review", visibility: "internal", makePrimaryLiveDoc: true,
    pastedText: "# Project review\n\nOnly a current project member can publish the upload." };
  const submit = async (id: string) => engine.app.inject({
    method: "POST", url, payload, headers: { ...headers, "x-idempotency-key": id }
  });
  const counts = async () => ({
    documents: await db.document.count({ where: { projectId } }),
    versions: await db.documentVersion.count({ where: { projectId } }),
    sources: await db.projectLiveDocSource.count({ where: { projectId } }),
    audit: await db.auditEvent.count({ where: { projectId, eventType: {
      in: ["document_uploaded", "document_upload_deduplicated", "live_doc_primary_source_set"]
    } } }),
    queue: await db.desktopJob.count(),
    ledger: await db.jobRun.count()
  });
  const put = storage.putObject.bind(storage);
  const baseline = await counts();
  for (const loss of ["member", "role", "organization", "workspace", "user", "session"] as const) {
    let key = "";
    storage.putObject = async input => {
      const result = await put(input);
      key = result.key;
      assert.deepEqual(await storage.getObject(key), input.body);
      // Hold the response after the real private write. Commit the revocation
      // on a separate connection before the upload may publish its version.
      if (loss === "member") await db.projectMember.update({ where: member, data: { isActive: false } });
      if (loss === "role") await db.projectMember.update({ where: member, data: { projectRole: "dev" } });
      if (loss === "organization") await db.organizationMembership.update({ where: org, data: { isActive: false } });
      if (loss === "workspace") await db.organizationMembership.update({ where: org, data: { workspaceRoleDefault: "client" } });
      if (loss === "user") await db.user.update({ where: { id: userId }, data: { isActive: false } });
      if (loss === "session") {
        const result = await db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
        assert.ok(result.count > 0);
      }
      return result;
    };
    try {
      const response = await submit(randomUUID());
      assert.ok(key, "the signed request reached storage for " + loss);
      assert.equal(response.statusCode, loss === "session" ? 401 : 403, loss);
      assert.deepEqual(await counts(), baseline);
      await assert.rejects(storage.getObject(key), { code: "ENOENT" });
    } finally {
      storage.putObject = put;
      await db.user.update({ where: { id: userId }, data: { isActive: true } });
      await db.organizationMembership.update({ where: org, data: { isActive: true, workspaceRoleDefault: "manager" } });
      await db.projectMember.update({ where: member, data: { isActive: true, projectRole: "manager" } });
    }
  }
  console.log("PASS signed storage writes rolled back on project, role, organization, workspace, actor and session loss without files or jobs");

  headers = await login();
  const id = randomUUID();
  const good = await submit(id);
  assert.equal(good.statusCode, 200);
  assert.equal(good.json().data.documentVersionId, id);
  const published = await counts();
  assert.equal(published.documents, 1);
  assert.equal(published.sources, 1);
  assert.equal(published.audit, 2);
  const source = await db.projectLiveDocSource.findUniqueOrThrow({ where: { projectId } });
  const version = await db.documentVersion.findUniqueOrThrow({ where: { id } });
  const original = await storage.getObject(version.fileKey);
  // Distinct id means content deduplication. The same id exercises the HTTP
  // operation lookup that can return before the ordinary upload method runs.
  for (const operation of [randomUUID(), id]) {
    const attempts: Array<ReturnType<typeof submit>> = [];
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM project_members WHERE user_id=${userId}::uuid AND project_id=${projectId}::uuid FOR UPDATE`;
      attempts.push(submit(operation));
      const deadline = Date.now() + 3500;
      while (true) {
        const [waiting] = await db.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND usename='decision_runtime' AND wait_event_type='Lock'
            AND query ILIKE '%FROM project_members pm%FOR SHARE%') AS waiting`;
        if (waiting.waiting) break;
        if (Date.now() > deadline) assert.fail("Signed duplicate never waited on the membership lock");
        await delay(10);
      }
      await tx.projectMember.update({ where: member, data: { isActive: false } });
    });
    assert.equal((await attempts[0]).statusCode, 403);
    assert.deepEqual(await counts(), published);
    assert.deepEqual(await db.projectLiveDocSource.findUniqueOrThrow({ where: { projectId } }), source);
    assert.deepEqual(await storage.getObject(version.fileKey), original);
    await db.projectMember.update({ where: member, data: { isActive: true } });
  }
  const duplicate = await submit(randomUUID());
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().data.documentVersionId, id);
  assert.equal(duplicate.json().data.deduplicated, true);
  assert.equal((await counts()).versions, 1);
  assert.equal((await submit(id)).statusCode, 200);
  console.log("PASS signed duplicate, operation lookup and primary selection rechecked the grant after locks and preserved the original version");

  // This is a project grant only. The signed account has neither a workspace
  // manager default nor an organization-wide administrative role.
  const developer = { workspaceRoleDefault: "dev", globalRole: "member" } as const;
  await db.user.update({ where: { id: userId }, data: developer });
  await db.organizationMembership.update({ where: org, data: developer });
  const session = await services.authService.login({ email, password, sessionMode: "bearer" });
  assert.equal(session.user.workspaceRoleDefault, "dev");
  assert.equal(session.user.globalRole, "member");
  assert.equal(engine.context.env.MVP_MODE && engine.context.env.MVP_EQUAL_PROJECT_ACCESS, false);
  const signed = { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + session.accessToken };
  const operation = randomUUID();
  const upload = () => engine.app.inject({
    method: "POST", url, headers: { ...signed, "x-idempotency-key": operation },
    payload: { kind: "reference", title: "Project manager upload", visibility: "internal",
      pastedText: "The project manager can upload a reference while retaining a developer workspace role." }
  });
  const lookup = (versionId = operation) => engine.app.inject({
    method: "GET", url: `/v1/projects/${projectId}/documents/uploads/${versionId}`, headers: signed
  });
  const previous = await lookup(id);
  const result = await upload();
  assert.deepEqual([previous.statusCode, result.statusCode], [200, 200],
    "signed project manager lookup and upload with workspace developer default");
  assert.equal(previous.json().data.documentVersionId, id);
  const uploaded = result.json().data;
  assert.equal(uploaded.documentVersionId, operation);
  for (const replay of [await lookup(), await upload()]) {
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().data.documentId, uploaded.documentId);
    assert.equal(replay.json().data.documentVersionId, operation);
  }
  const afterUpload = await counts();
  assert.equal(afterUpload.versions, published.versions + 1);
  for (const loss of ["role", "client"] as const) {
    if (loss === "role") await db.projectMember.update({ where: member, data: { projectRole: "dev" } });
    else await db.organizationMembership.update({ where: org, data: { workspaceRoleDefault: "client" } });
    try {
      for (const denied of [await lookup(), await upload()]) {
        assert.equal(denied.statusCode, 403, loss);
        assert.ok(!denied.body.includes(uploaded.documentId));
      }
      assert.deepEqual(await counts(), afterUpload);
    } finally {
      await db.projectMember.update({ where: member, data: { projectRole: "manager" } });
      await db.organizationMembership.update({ where: org, data: developer });
    }
  }
  assert.equal((await lookup()).statusCode, 200);
  console.log("PASS signed project manager with workspace developer default uploaded, looked up and retried once. Project downgrade and workspace client denied.");

  const target = `/v1/projects/${projectId}/documents/${uploaded.documentId}`;
  type Mutation = "archive" | "reprocess";
  const mutate = (action: Mutation) => engine.app.inject({
    method: action === "archive" ? "DELETE" : "POST",
    url: action === "archive" ? target : target + "/reprocess",
    headers
  });
  const mutationState = async () => ({
    document: await db.document.findUniqueOrThrow({ where: { id: uploaded.documentId } }),
    revision: await db.documentVersion.findUniqueOrThrow({ where: { id: operation } }),
    effects: await counts(),
    audits: await db.auditEvent.count({ where: { projectId, eventType: { in: ["memory_document_archived", "document_reprocessed"] } } })
  });
  const before = await mutationState();
  for (const loss of ["role", "session"] as const) {
    const statuses = [];
    for (const action of ["reprocess", "archive"] as const) {
      headers = await login();
      const requests: Array<ReturnType<typeof mutate>> = [];
      await db.$transaction(async tx => {
        const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        if (action === "archive") {
          await tx.$queryRaw`SELECT id FROM documents WHERE id=${uploaded.documentId}::uuid FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM document_versions WHERE id=${operation}::uuid FOR UPDATE`;
        }
        requests.push(mutate(action));
        // Wait for this exact connection to block the signed mutation.
        const deadline = Date.now() + 3500;
        while (true) {
          const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND usename='decision_runtime' AND wait_event_type='Lock'
              AND ${holder.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
          if (row.waiting) break;
          if (Date.now() > deadline) assert.fail(action + " never waited for its target row");
          await delay(10);
        }
        if (loss === "role") await tx.projectMember.update({ where: member, data: { projectRole: "dev" } });
        else {
          const revoked = await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
          assert.ok(revoked.count > 0);
        }
      });
      statuses.push((await requests[0]).statusCode);
      if (loss === "role") await db.projectMember.update({ where: member, data: { projectRole: "manager" } });
    }
    assert.deepEqual(statuses, loss === "role" ? [403, 403] : [401, 401], "reprocess and archive after " + loss + " loss");
    assert.deepEqual(await mutationState(), before, "no revision, archive, audit or job changes after " + loss + " loss");
    console.log("PASS signed reprocess and archive rolled back after target row waits and " + loss + " loss");
  }
  headers = await login();
  assert.equal((await mutate("reprocess")).statusCode, 200);
  const reprocessed = await mutationState();
  assert.equal(reprocessed.revision.parseRevision, before.revision.parseRevision + 1);
  assert.equal(reprocessed.audits, before.audits + 1);
  const idempotencyKey = jobKeys.parseDocument(operation, reprocessed.revision.parseRevision);
  assert.equal(await db.jobRun.count({ where: { idempotencyKey } }), 1);
  assert.equal(await db.desktopJob.count({ where: { idempotencyKey } }), 1);
  assert.equal((await mutate("archive")).statusCode, 200);
  const archived = await mutationState();
  assert.ok(archived.document.archivedAt);
  assert.equal(archived.audits, before.audits + 2);
  console.log("PASS authorized signed reprocess queued one parse revision and archive recorded one removal");
}
