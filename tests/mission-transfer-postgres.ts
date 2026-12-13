import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { restoreSnapshotSql, syntheticGuardSql, verifySnapshots } from "../scripts/desktop/operator-restore-check.js";
import { compareHistory, compareSparse, expectedHistory, historySql, sparseSql } from "../scripts/desktop/operator-restore-schema.js";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readFile, stat, rename, writeFile, unlink } from "node:fs/promises";
import type { PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { openProjectTransfer, sealProjectTransfer } from "../src/desktop/project-transfer.js";
import { ProjectTransferService } from "../src/desktop/project-transfer-service.js";
import { transferPath, verifiedExportProtocol, type TransferAction } from "../src/desktop/transfer-contract.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { readLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { bindRevision, revisionRef, validRevisionBody } from "../src/lib/retrieval/revision-identity.js";
import { encryptBackup } from "../src/lib/storage/encrypted-backup.js";
import { projectionProposalSelect, requireProjectedChange } from "../src/modules/brain/projection.js";
import { sealShared } from "../src/modules/live-doc/access.js";

type Options = { databaseUrl: string; installationRoot: string };
type Engine = Awaited<ReturnType<typeof createLocalEngine>>;
type Identity = { userId: string; projectId: string; orgId: string; email: string; password: string };

async function initialize(engine: Engine, name: string): Promise<Identity> {
  const { prisma: db, services } = engine.context;
  const org = await db.organization.create({ data: { name, slug: name } });
  const password = randomUUID() + randomUUID();
  const email = name === "receiver" ? "owner@qualification.invalid" : name + "@qualification.invalid";
  const profile = { globalRole: "owner" as const, workspaceRoleDefault: "manager" as const };
  const user = await db.user.create({ data: {
    orgId: org.id, displayName: name, email, normalizedEmail: email, passwordHash: await hashPassword(password, 4), ...profile
  } });
  const membership = { organizationId: org.id, userId: user.id };
  await db.organizationMembership.upsert({ where: { organizationId_userId: membership },
    create: { ...membership, ...profile }, update: profile });
  const project = await services.projectService.createProject({ name, orgId: org.id, actorUserId: user.id });
  return { projectId: project.id, userId: user.id, orgId: org.id, email, password };
}

async function connect(engine: Engine, identity: Identity) {
  const { email, password, projectId } = identity;
  const { accessToken } = await engine.context.services.authService.login({ email, password, sessionMode: "bearer" });
  const headers = { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + accessToken };
  const send = (method: "POST" | "PATCH" | "GET", path: string, payload?: object) =>
    engine.app.inject({ method, url: "/v1/projects/" + projectId + path, headers, payload });
  const transfer = async (action: TransferAction, payload: object, expected = 200) => {
    const response = await engine.app.inject({ method: "POST", url: transferPath(projectId, action), headers, payload });
    assert.equal(response.statusCode, expected, action + " HTTP status");
    assert.match(response.headers["cache-control"] as string, /no-store/);
    if (expected !== 200) {
      assert.ok(!response.body.includes("archiveBase64") && !response.body.includes("TRN-"), "denial must not return source data");
      return;
    }
    return response.json().data;
  };
  return { send, transfer };
}

// Keep the real private storage driver. Observe keys, never token or object contents.
function observe(engine: Engine) {
  const { storage } = engine.context;
  const accesses: string[] = [];
  const get = storage.getObject.bind(storage);
  const put = storage.putObject.bind(storage);
  const stream = storage.getObjectStream.bind(storage);
  storage.getObject = async key => {
    accesses.push("read " + key);
    const bytes = await get(key);
    if (key.startsWith("transfers/")) {
      assert.equal(createHash("sha256").update(bytes).digest("hex"), basename(key),
        "each staged read, including the final check before removal, must match its key");
    }
    return bytes;
  };
  storage.putObject = input => { accesses.push("write " + input.key); return put(input); };
  storage.getObjectStream = key => { accesses.push("stream " + key); return stream(key); };
  storage.getSignedUrl = async () => { throw new Error("Unexpected signed URL request"); };
  const remove = storage.deleteObjectIfCurrent!.bind(storage);
  storage.deleteObject = async () => { throw new Error("Transfer attempted unconditional cleanup"); };
  storage.deleteObjectIfCurrent = async (receipt,digest) => {
    const {key} = receipt;
    assert.match(key, /^transfers\/[a-f0-9-]+\/[a-f0-9-]+\/[a-f0-9]{64}$/);
    assert.ok(receipt.version && basename(key) === digest);
    accesses.push("remove " + key);
    assert.equal(await remove(receipt,digest), true);
    await assert.rejects(get(key));
    return true;
  };
  return (expected: string[] | { discardedIn: string }) => {
    if (!Array.isArray(expected)) {
      const key = accesses[0]?.slice(6);
      assert.ok(key?.startsWith("transfers/" + expected.discardedIn + "/"));
      assert.match(key, /^transfers\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9]{64}$/);
      // Verify on staging and then again after the locked import failed.
      // A cleanup read of any other object, or a missing read, must fail.
      expected = ["write " + key, "read " + key, "read " + key, "remove " + key];
    }
    assert.deepEqual(accesses.splice(0), expected, "only the expected private objects may be accessed");
  };
}

async function drain(engine: Engine) {
  for (let n = 0; n < 100; n++) {
    if (await engine.worker.runOnce()) continue;
    const failed = await engine.context.prisma.desktopJob.findMany({
      where: { status: "failed" }, select: { name: true, failureCode: true }
    });
    assert.deepEqual(failed, [], "offline source and decision jobs");
    return;
  }
  assert.fail("Offline worker did not reach idle");
}

const original = "# Release review\n\nTRN-PRD — the café release workflow requires three reviewers and ninety days of retention.";
const initial = "TRN-INITIAL";
const approved = "TRN-APPROVED";
const old = "TRN-REVOKED";
const independent = "TRN-DECISION";
const note = "TRN-NOTE";
const typed = "TRN-PINNED";

async function prepareOrigin(engine: Engine, identity: Identity, api: Awaited<ReturnType<typeof connect>>) {
  const { prisma: db, services } = engine.context;
  const { projectId, userId } = identity;
  const live = services.liveDocService;
  const upload = await api.send("POST", "/documents/upload", {
    kind: "prd", title: "Release review", visibility: "internal", pastedText: original
  });
  assert.equal(upload.statusCode, 200, "upload synthetic PRD");
  await drain(engine);
  const { documentId, documentVersionId } = upload.json().data as { documentId: string; documentVersionId: string };
  const version = await db.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId } });
  assert.equal(version.checksumSha256, createHash("sha256").update(original).digest("hex"));
  assert.ok((await engine.context.storage.getObject(version.fileKey)).equals(Buffer.from(original)));
  const section = await db.documentSection.findFirstOrThrow({ where: { projectId, documentVersionId } });
  const node = await db.brainNode.findFirstOrThrow({ where: { projectId,
    artifactVersion: { status: "accepted", artifactType: "brain_graph" }
  } });
  const sectionKey = "doc:" + section.id;
  await live.setPrimarySource(projectId, userId, documentId);
  const edit = async (marker: string) => {
    const content = marker + " Release review " + node.title + ". The release workflow needs four reviewers.";
    const response = await api.send("PATCH", "/live-doc/sections/" + encodeURIComponent(sectionKey), {
      content, ...(marker === initial ? { comment: note } : {})
    });
    assert.equal(response.statusCode, 200, "PRD edit " + marker);
    const proposalId = response.json().data.linkedProposal?.id as string | undefined;
    assert.ok(proposalId, "edit must stage a proposal");
    return { proposalId, content };
  };
  const first = await edit(initial);
  const editResult = await edit(approved);
  const { proposalId, content } = editResult;
  assert.equal(proposalId, first.proposalId);
  const reviewed = await api.send("GET", "/change-proposals/" + proposalId);
  assert.equal(reviewed.statusCode, 200);
  assert.match(reviewed.json().data.reviewDigest, /^[a-f0-9]{64}$/);
  const approval = await api.send("POST", "/change-proposals/" + proposalId + "/accept",
    { reviewedDigest: reviewed.json().data.reviewDigest });
  assert.equal(approval.statusCode, 200, "manager approval");
  await drain(engine);
  const draft = await db.liveDocSectionDraft.findUniqueOrThrow({ where: { projectId_sectionKey: { projectId, sectionKey } } });
  assert.equal(draft.status, "accepted");
  const revision = await db.liveDocSectionRevision.findFirstOrThrow({
    where: { projectId, proposalId, eventType: "proposal_accepted", draftId: draft.id }
  });
  assert.equal(revision.nextContent, content);
  assert.ok(validRevisionBody(revision) && Object.hasOwn(revision.lineageJson as object, "__revision"),
    "A newly approved edit needs a body receipt before export");
  const current = await live.getSectionHistory(projectId, sectionKey, userId);
  assert.equal(current.section.currentContent, content, "approved source text must be visible before export");
  assert.ok(current.revisions.some(row => row.eventType === "draft_updated" && row.previousContent === first.content));
  await live.createComment(projectId, userId, { sectionKey, draftId: draft.id, bodyText: "TRN-FOLLOWUP" });
  // Independent approval is an explicit fixture. A clarification does not
  // itself grant a new truth decision. Pin a consumer of both histories.
  const decision = await db.decisionRecord.create({ data: {
    projectId, title: "Reviewed rule", statement: independent, status: "accepted",
    acceptedAt: new Date(), acceptedBy: userId, sourceSummary: "TRN-NOT-PORTABLE"
  } });
  const witness = [{ kind: "revision", id: revision.id }, { kind: "decision_record", id: decision.id }];
  const pins = await sealShared(db, projectId, userId, witness);
  for (const kind of ["revision", "decision_record", "change_proposal", "brain_node", "artifact", "document_section", "document_version"])
    assert.ok(pins.refs.some(ref => ref.kind === kind && ref.hash), "missing input " + kind);
  const comment = await db.liveDocComment.create({ data: {
    projectId, sectionKey, commentType: "review", authorUserId: userId, bodyText: typed, lineageJson: { __lineage: pins }
  } });
  // Attach independent historical text to a second document. Withdrawing it
  // must hide the text even though the current draft remains readable.
  const oldId = randomUUID(), oldVersion = randomUUID(), bytes = Buffer.from(old + " document bytes");
  const checksumSha256 = createHash("sha256").update(bytes).digest("hex");
  const key = projectId + "/documents/" + oldVersion + "/" + checksumSha256 + ".txt";
  await engine.context.storage.putObject({ key, body: bytes, contentType: "text/plain" });
  await db.document.create({ data: { id: oldId, projectId, uploadedBy: userId, currentVersionId: oldVersion,
    visibility: "internal", kind: "prd", title: old + " source" } });
  await db.documentVersion.create({ data: {
    id: oldVersion, documentId: oldId, projectId, fileKey: key, checksumSha256, mimeType: "text/plain",
    fileSize: BigInt(bytes.length), status: "ready", parseRevision: 1, uploadedBy: userId, sourceLabel: "manual"
  } });
  const priorPins = await sealShared(db, projectId, userId, [
    ...pins.refs, { kind: "document_version", id: oldVersion }
  ]);
  const prior = { projectId, sectionKey, draftId: draft.id, lineageJson: { __lineage: priorPins } };
  await db.liveDocComment.create({ data: {
    ...prior, commentType: "review", authorUserId: userId, bodyText: old + " comment"
  } });
  const priorInput = bindRevision({
    ...prior, eventType: "draft_updated", actorUserId: userId, proposalId, sourceDocumentId: documentId,
    sourceDocumentVersionId: documentVersionId, documentSectionId: section.id, anchorId: section.anchorId,
    previousContent: old + " historical edit", nextContent: content
  });
  const priorRow = await db.liveDocSectionRevision.create({ data: priorInput });
  const read = async () => [
    await live.listComments(projectId, userId, { sectionKey }), await live.getSectionHistory(projectId, sectionKey, userId)
  ];
  for (const result of await read()) assert.ok(JSON.stringify(result).includes(old), "prior source must initially be readable");
  // The input manifest proves where the words came from. Without a write
  // receipt it cannot certify which words the author actually submitted.
  await db.liveDocSectionRevision.update({ where: { id: priorRow.id }, data: { lineageJson: prior.lineageJson } });
  const [intactComments, strippedHistory] = await read();
  assert.ok(JSON.stringify(intactComments).includes(old));
  assert.ok(!JSON.stringify(strippedHistory).includes(old), "missing revision receipt exposed historical wording");
  await db.liveDocSectionRevision.update({ where: { id: priorRow.id }, data: { lineageJson: priorInput.lineageJson } });
  for (const result of await read()) assert.ok(JSON.stringify(result).includes(old), "exact receipt must restore visibility");
  console.log("PASS independent comment stays visible while a revision with missing write receipt is withheld");
  await db.document.update({ where: { id: oldId }, data: { archivedAt: new Date() } });
  for (const result of await read()) assert.ok(!JSON.stringify(result).includes(old), "archived source leaked into history");
  console.log("PASS real upload, offline worker, two edits, approval and old-source withdrawal before export");
  return { documentId, documentVersionId, fileKey: version.fileKey, sectionKey, draftId: draft.id, content, proposalId,
    witness, pins, commentId: comment.id, decisionId: decision.id, revisionId: revision.id };
}

type Origin = Awaited<ReturnType<typeof prepareOrigin>>;

async function checkReopened(engine: Engine, identity: Identity, origin: Origin, root: string) {
  const { prisma: db, services, storage } = engine.context;
  const { projectId, userId } = identity;
  const live = services.liveDocService;
  const history = await live.getSectionHistory(projectId, origin.sectionKey, userId);
  assert.equal(history.section.currentContent, origin.content);
  assert.ok(history.revisions.some(row => row.revisionId === origin.revisionId && row.actor?.userId === userId));
  assert.ok(history.revisions.some(row => row.eventType === "draft_updated" && row.previousContent?.includes(initial)));
  const current = await live.getCurrent(projectId, userId);
  const comments = await live.listComments(projectId, userId, { sectionKey: origin.sectionKey });
  assert.ok(JSON.stringify(current).includes(approved));
  assert.ok(!JSON.stringify([current, history, comments]).includes(old));
  assert.deepEqual(comments.map(comment => comment.bodyText).sort(), [note, "TRN-FOLLOWUP", typed].sort());
  assert.ok(comments.every(comment => comment.author?.userId === userId));
  const draft = await db.liveDocSectionDraft.findUniqueOrThrow({ where: { id: origin.draftId } });
  assert.equal(draft.projectId, projectId);
  assert.equal(draft.createdBy, userId);
  assert.equal(draft.status, "accepted");
  assert.equal(draft.proposedContent, origin.content);
  const stored = await db.liveDocComment.findUniqueOrThrow({ where: { id: origin.commentId } });
  const expected = await sealShared(db, projectId, userId, origin.witness);
  assert.deepEqual(readLineage(stored.lineageJson), expected.refs, "stored typed inputs must match a fresh server read");
  const revision = await db.liveDocSectionRevision.findUniqueOrThrow({ where: { id: origin.revisionId } });
  assert.equal(revision.actorUserId, userId);
  assert.ok(validRevisionBody(revision) && Object.hasOwn(revision.lineageJson as object, "__revision"),
    "Imported approval must have a valid receipt for the mapped actor");
  assert.equal(expected.refs.find(ref => ref.kind === "revision" && ref.id === revision.id)?.hash, revisionRef(revision).hash);
  assert.equal(revision.projectId, projectId);
  const proposal = await services.changeProposalService.get(projectId, origin.proposalId, userId);
  assert.equal(proposal.acceptedBy, userId);
  const approval = await db.specChangeProposal.findUniqueOrThrow({
    where: { id: origin.proposalId },
    select: { ...projectionProposalSelect, acceptedBrainVersionId: true, acceptedBrainVersion: true }
  });
  const acknowledged = approval.acceptedBrainVersion;
  assert.ok(acknowledged && acknowledged.id === approval.acceptedBrainVersionId && acknowledged.projectId === projectId &&
    acknowledged.artifactType === "product_brain" && acknowledged.acceptedAt && ["accepted", "superseded"].includes(acknowledged.status));
  requireProjectedChange(acknowledged.payloadJson, approval);
  const version = await db.documentVersion.findUniqueOrThrow({ where: { id: origin.documentVersionId } });
  assert.equal(version.projectId, projectId);
  const path = join(root, "data", "files", version.fileKey);
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.ok((await readFile(path)).equals(Buffer.from(original)));
  assert.ok((await storage.getObject(version.fileKey)).equals(Buffer.from(original)));
  return { expected, key: version.fileKey, receipt: (revision.lineageJson as { __revision: string }).__revision };
}

// Seed actual nonzero pgvector values, without using a model or trusting
// that this installation's embedding model exists on the receiving side.
async function setCoverage(db: PrismaClient, versionId: string, mode: "embedded" | "lexical" | "partial") {
  await db.$executeRaw`UPDATE document_chunks SET embedding=CASE
    WHEN ${mode}='embedded' OR (${mode}='partial' AND chunk_index=0)
      THEN array_fill(0.125::real,ARRAY[1536])::extensions.vector ELSE NULL END
    WHERE document_version_id=${versionId}::uuid`;
  const [row] = await db.$queryRaw<{ chunks: number; vectors: number }[]>`
    SELECT count(*)::int AS chunks,count(embedding)::int AS vectors
    FROM document_chunks WHERE document_version_id=${versionId}::uuid`;
  assert.ok(row.chunks > 0);
  if (mode === "partial") assert.ok(row.vectors > 0 && row.vectors < row.chunks);
  else assert.equal(row.vectors, mode === "embedded" ? row.chunks : 0);
  await db.documentVersion.update({ where: { id: versionId }, data: { status: mode === "embedded" ? "ready" : "partial" } });
}

async function transferOtherModes(source: Engine, target: Engine, author: Identity, recipient: Identity) {
  const freshProject = async (engine: Engine, actor: Identity) => ({ ...actor, projectId:
    (await engine.context.services.projectService.createProject({
      name: "Lexical and partial vectors", orgId: actor.orgId, actorUserId: actor.userId
    })).id });
  const maker = await freshProject(source, author);
  const owner = await freshProject(target, recipient);
  const from = await connect(source, maker), to = await connect(target, owner);
  for (const mode of ["lexical", "partial"] as const) {
    const pastedText = "# " + mode + " review\n\n" + "Evidence for the pilot review remains internal. ".repeat(85) +
      "\n\n## Timing\n\nThe next review will occur in a week.";
    const upload = await from.send("POST", "/documents/upload", {
      kind: "prd", title: "Coverage " + mode, visibility: "internal", pastedText
    });
    assert.equal(upload.statusCode, 200);
    await drain(source);
    await setCoverage(source.context.prisma, upload.json().data.documentVersionId, mode);
  }
  const passphrase = randomUUID() + randomUUID();
  const { archiveBase64 } = await from.transfer("export", { protocol: verifiedExportProtocol, passphrase });
  const preview = await to.transfer("preview", { passphrase, archiveBase64 });
  assert.equal(preview.counts.Document, 2);
  for (const failure of ["chunks", "section"] as const) {
    const broken = openProjectTransfer(Buffer.from(archiveBase64, "base64"), passphrase).transfer;
    if (failure === "chunks") broken.records.DocumentChunk = [];
    else broken.records.DocumentChunk![0]!.sectionId = null;
    const invalid = sealProjectTransfer(broken, passphrase).toString("base64");
    const reviewed = await to.transfer("preview", { passphrase, archiveBase64: invalid });
    await to.transfer("import", { passphrase, archiveBase64: invalid, digest: reviewed.digest,
      identityMap: { [maker.userId]: owner.userId }, acknowledgeHistoricalTruth: true }, 400);
    assert.equal(await target.context.prisma.document.count({ where: { projectId: owner.projectId } }), 0);
    assert.equal(await target.context.prisma.auditEvent.count({ where: { projectId: owner.projectId,
      eventType: "desktop.project_transfer.imported" } }), 0);
  }
  console.log("PASS verified archives without current chunks or section bindings left no receipt or document");
  const result = await to.transfer("import", { passphrase, archiveBase64, digest: preview.digest,
    identityMap: { [maker.userId]: owner.userId }, acknowledgeHistoricalTruth: true });
  assert.equal(result.replayed, false);
  const rows = await target.context.prisma.documentVersion.findMany({ where: { projectId: owner.projectId } });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.status, "partial");
    const bytes = await target.context.storage.getObject(row.fileKey);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), row.checksumSha256);
    assert.equal(BigInt(bytes.length), row.fileSize);
  }
  const again = await to.transfer("export", { protocol: verifiedExportProtocol, passphrase });
  const roundTrip = openProjectTransfer(Buffer.from(again.archiveBase64, "base64"), passphrase).transfer;
  assert.equal(roundTrip.history.length, 1);
  assert.ok(!JSON.stringify(roundTrip).includes("indexReceipt"));
  console.log("PASS lexical and mixed-vector inputs reopened as verified keyword-search sources without exporting local receipts");
}

function recoveryReader(sql: (input: string) => string, database: "transfer_destination" | "transfer_recovered") {
  const read = (query: string) => sql("\\connect " + database + "\n" + query + "\n");
  assert.equal(read(syntheticGuardSql + ";").trim().split("\n").at(-1), "t");
  const json = (query: string) => {
    const line = read(query).split("\n").find(row => row.startsWith("{"));
    assert.ok(line, "Expected a synthetic JSON recovery snapshot");
    return JSON.parse(line);
  };
  return {
    snapshot: (change?: string) => json(change ? restoreSnapshotSql
      .replace("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;", "BEGIN; " + change + ";")
      .replace("COMMIT;", "ROLLBACK;") : restoreSnapshotSql),
    sparse: () => json(sparseSql(2) + ";"),
    history: () => json(historySql + ";")
  };
}

// Restricted to the ephemeral Unix socket validated at runner entry. No
// application configuration, database environment or saved credentials apply.
function dumpReceiver(root: string, sql: (input: string) => string) {
  const bin = fileURLToPath(new URL("../.desktop/runtime/native/pgsql/bin/", import.meta.url));
  const archive = join(root, "receiver.pgdump");
  const run = (name: string, options: string[]) => execFileSync(join(bin, name), [
    "-w", "-U", "builder", "-h", root, ...options
  ], { cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin", LANG: "C" }, timeout: 60_000 });
  run("pg_dump", ["-Fc", "-f", archive, "-d", "transfer_destination"]);
  sql("CREATE DATABASE transfer_recovered TEMPLATE template0;");
  sql("ALTER DATABASE transfer_recovered SET search_path=public,extensions;");
  run("pg_restore", ["--exit-on-error", "--single-transaction", "-d", "transfer_recovered", archive]);
}

// Registered only by scripts/desktop/mission-decisions.ts --transfer. The
// socket directory and both installation roots are private to that run.
export async function verifyTransfer(owner: PrismaClient, options: Options, sql: (input: string) => string) {
  const root = dirname(options.installationRoot);
  const destinationUrl = new URL(options.databaseUrl);
  assert.match(basename(root), /^orch-dec-[A-Za-z0-9]+$/);
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(destinationUrl.searchParams.get("host"), root);
  assert.equal(destinationUrl.pathname, "/postgres");
  assert.equal(destinationUrl.username, "decision_runtime");
  assert.equal(destinationUrl.password, "");
  await owner.$disconnect();
  // UUIDs are preserved on transfer. A second project in the same database
  // would intentionally collide on all of the origin's primary keys.
  sql("CREATE DATABASE transfer_destination TEMPLATE postgres;");
  sql("ALTER DATABASE transfer_destination SET search_path=public,extensions;");
  destinationUrl.pathname = "/transfer_destination";
  const destination: Options = { installationRoot: join(root, "receiver"), databaseUrl: destinationUrl.toString() };
  const fetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async () => { outbound++; throw new Error("Offline qualification must not fetch"); };
  let source: Engine | undefined, target: Engine | undefined;
  try {
    source = await createLocalEngine(options);
    target = await createLocalEngine(destination);
    const author = await initialize(source, "origin");
    const recipient = await initialize(target, "receiver");
    assert.notEqual(author.orgId, recipient.orgId);
    assert.notEqual(author.userId, recipient.userId);
    assert.notEqual(author.projectId, recipient.projectId);
    const from = await connect(source, author), to = await connect(target, recipient);
    const origin = await prepareOrigin(source, author, from);
    await setCoverage(source.context.prisma, origin.documentVersionId, "embedded");
    const checkSource = observe(source), checkTarget = observe(target);
    const passphrase = randomUUID() + randomUUID();
    await from.transfer("export", { passphrase }, 400);
    await from.transfer("export", { protocol: "project-export-verify-v0", passphrase }, 400);
    checkSource([]);
    const { archiveBase64, release } = await from.transfer("export", { protocol: verifiedExportProtocol, passphrase });
    const archive = Buffer.from(archiveBase64, "base64");
    checkSource(["read " + origin.fileKey]);
    assert.equal(release.archiveSha256, createHash("sha256").update(archive).digest("hex"));
    assert.deepEqual(await from.transfer("export", { verify: release }), { verified:true, digest:release.digest });
    checkSource(["read " + origin.fileKey]);
    const sourcePath = join(options.installationRoot, "data", "files", origin.fileKey);
    const held = sourcePath + "." + randomUUID() + ".pending";
    await rename(sourcePath, held);
    try {
      await from.transfer("export", { verify: release }, 400);
    } finally {
      await rename(held, sourcePath);
    }
    checkSource(["read " + origin.fileKey]);
    const otherSession = await connect(source, author);
    await otherSession.transfer("export", { verify: release }, 400);
    const documents = source.context.prisma.document;
    const beforeSave = await documents.findUniqueOrThrow({ where: { id: origin.documentId } });
    try {
      await documents.update({ where: { id: origin.documentId }, data: { archivedAt: new Date() } });
      await from.transfer("export", { verify: release }, 400);
    } finally {
      await documents.update({ where: { id: origin.documentId },
        data: { archivedAt: beforeSave.archivedAt, updatedAt: beforeSave.updatedAt } });
    }
    checkSource([]);
    assert.equal((await from.transfer("export", { verify: release })).verified, true);
    checkSource(["read " + origin.fileKey]);
    console.log("PASS export publication rejected a missing original, second session and withdrawn source, retained the unchanged receipt");
    for (const text of [original, approved, old, typed, independent]) assert.ok(!archive.includes(text));
    const { transfer, digest } = openProjectTransfer(archive, passphrase);
    const priorPublications = await source.context.prisma.liveDocSectionRevision.count({
      where: { projectId: author.projectId, artifactVersion: { status: "superseded" } }
    });
    assert.ok(priorPublications > 0, "the decision must have refreshed generated history");
    assert.equal(transfer.files.length, 1);
    assert.equal(transfer.records.DocumentVersion![0].status, "ready");
    assert.ok(transfer.records.DocumentChunk!.every(row => !("embedding" in row)));
    assert.ok(Buffer.from(transfer.files[0]!.base64, "base64").equals(Buffer.from(original)));
    assert.equal(transfer.withheld?.LiveDocComment, 1);
    assert.equal(transfer.withheld?.LiveDocSectionRevision, priorPublications + 1);
    assert.equal(transfer.withheld?.ArtifactVersion, 1);
    const liveDoc = transfer.records.ArtifactVersion!.find(row => row.artifactType === "live_doc");
    assert.ok(liveDoc?.status === "accepted" && liveDoc.parentVersionId === null);
    // Both targets are real versions with valid pins. Changing only the
    // acknowledgement leaves every proposal, revision and artifact hash intact.
    const previousBrain = transfer.records.ArtifactVersion!.find(row => row.artifactType === "product_brain" &&
      row.status === "superseded" && !readLineage(row.payloadJson)?.some(pin =>
        pin.kind === "change_proposal" && pin.id === origin.proposalId));
    assert.ok(previousBrain?.acceptedAt, "expected the genuine pre-approval Brain");
    const proposals = source.context.prisma.specChangeProposal;
    const saved = await proposals.findUniqueOrThrow({ where: { id: origin.proposalId },
      select: { acceptedBrainVersionId: true, updatedAt: true } });
    assert.ok(saved.acceptedBrainVersionId);
    assert.equal(lineageDigest(transfer), digest, "test must use the same canonical archive digest as the importer");
    for (const wrong of [liveDoc.id, previousBrain.id]) {
      assert.equal(typeof wrong, "string");
      assert.notEqual(wrong, saved.acceptedBrainVersionId);
      await proposals.update({ where: { id: origin.proposalId },
        data: { acceptedBrainVersionId: String(wrong), updatedAt: saved.updatedAt } });
      try {
        await from.transfer("export", { protocol: verifiedExportProtocol, passphrase }, 400);
        await from.transfer("export", { verify: release }, 400);
        checkSource([]);
      } finally {
        await proposals.update({ where: { id: origin.proposalId }, data: saved });
      }
      const damaged = structuredClone(transfer);
      damaged.records.SpecChangeProposal!.find(row => row.id === origin.proposalId)!.acceptedBrainVersionId = wrong;
      const invalid = { passphrase, archiveBase64: encryptBackup(Buffer.from(JSON.stringify(damaged)), passphrase).toString("base64") };
      await to.transfer("preview", invalid, 400);
      await to.transfer("import", { ...invalid, digest: lineageDigest(damaged), identityMap: { [author.userId]: recipient.userId },
        acknowledgeHistoricalTruth: true }, 400);
      checkTarget([]);
      assert.equal(await target.context.prisma.specChangeProposal.count({ where: { projectId: recipient.projectId } }), 0);
      assert.equal(await target.context.prisma.auditEvent.count({ where: {
        projectId: recipient.projectId, eventType: "desktop.project_transfer.imported"
      } }), 0);
    }
    assert.equal((await from.transfer("export", { verify: release })).verified, true);
    checkSource(["read " + origin.fileKey]);
    console.log("PASS Live Doc and unrelated prior Brain denied on export, preview and direct import before file access or receipt");
    assert.ok(transfer.records.LiveDocSectionRevision!.some(row =>
      row.artifactVersionId === liveDoc.id && row.eventType === "published_refresh"));
    console.log("Publication history", {
      priorPublications,
      activePublications: transfer.records.LiveDocSectionRevision!.filter(row => row.artifactVersionId === liveDoc.id).length,
      withheld: transfer.withheld
    });
    assert.equal(transfer.withheld?.DocumentVersion, 1);
    assert.ok(!JSON.stringify(transfer).includes(old));
    assert.ok(!JSON.stringify(transfer).includes("TRN-NOT-PORTABLE"));
    assert.ok(transfer.records.LiveDocSectionRevision!.some(row => row.id === origin.revisionId));
    const compact = transfer.records.LiveDocSectionRevision!.filter(row =>
      row.artifactVersionId === liveDoc.id && row.eventType === "published_refresh");
    assert.ok(compact.length > 0 && compact.every(row => readLineage(row.lineageJson)?.length === 1));
    for (const change of ["altered", "missing", "superseded"]) {
      const damaged = structuredClone(transfer);
      const record = damaged.records.ArtifactVersion!.find(row => row.id === liveDoc.id)!;
      if (change === "missing") damaged.records.ArtifactVersion = damaged.records.ArtifactVersion!.filter(row => row.id !== liveDoc.id);
      if (change === "superseded") record.status = "superseded";
      if (change === "altered") (record.payloadJson as { sections: { content: string }[] }).sections[0].content = "Changed report";
      const alteredArchive = encryptBackup(Buffer.from(JSON.stringify(damaged)), passphrase);
      await to.transfer("preview", { passphrase, archiveBase64: alteredArchive.toString("base64") }, 400);
    }
    console.log("PASS published refresh binds one complete live artifact and denies an altered, missing or superseded parent");
    const previewInput = { passphrase, archiveBase64 };
    const corrupted = Buffer.from(archive);
    corrupted[corrupted.length - 1] = corrupted.at(-1)! ^ 1;
    await to.transfer("preview", { passphrase, archiveBase64: corrupted.toString("base64") }, 400);
    await to.transfer("preview", { ...previewInput, passphrase: randomUUID() }, 400);
    // Even a passphrase holder cannot replace the proposal content behind a
    // witnessed revision by retaining its id, updatedAt and original pins.
    const altered = structuredClone(transfer);
    const changed = altered.records.SpecChangeProposal!.find(row => row.id === origin.proposalId)!;
    (changed.newUnderstandingJson as { content: string }).content = "TRN-ALTERED";
    const modified = encryptBackup(Buffer.from(JSON.stringify(altered)), passphrase);
    await to.transfer("preview", { passphrase, archiveBase64: modified.toString("base64") }, 400);
    for (const mutation of [{ previousContent: "TRN-ALTERED" }, { actorUserId: null }]) {
      const forged = structuredClone(transfer);
      Object.assign(forged.records.LiveDocSectionRevision!.find(row => row.id === origin.revisionId)!, mutation);
      const invalid = encryptBackup(Buffer.from(JSON.stringify(forged)), passphrase);
      await to.transfer("preview", { passphrase, archiveBase64: invalid.toString("base64") }, 400);
    }
    const preview = await to.transfer("preview", previewInput);
    assert.equal(preview.digest, digest);
    assert.equal(preview.counts.LiveDocComment, 3);
    assert.equal(preview.counts.LiveDocSectionDraft, 1);
    assert.equal(preview.counts.LiveDocSectionRevision, transfer.records.LiveDocSectionRevision!.length);
    assert.ok(preview.exclusions.some((text: string) => text.includes("1 LiveDocComment records withheld")));
    const body = { ...previewInput, digest, identityMap: { [author.userId]: recipient.userId }, acknowledgeHistoricalTruth: true };
    await to.transfer("import", { ...body, digest: "0".repeat(64) }, 400);
    await to.transfer("import", { ...body, identityMap: { [author.userId]: author.userId } }, 400);
    const db = target.context.prisma;
    const where = { projectId: recipient.projectId };
    assert.equal(await db.document.count({ where }), 0);
    assert.equal(await db.liveDocComment.count({ where }), 0);
    checkTarget([]);
    // Establish a real database snapshot before changing the caller or a
    // mapped identity. The project lock itself never changes the project row.
    const mappedEmail = "mapped@qualification.invalid";
    const mapped = await db.user.create({ data: { orgId: recipient.orgId, displayName: "Mapped author",
      email: mappedEmail, normalizedEmail: mappedEmail, passwordHash: await hashPassword(randomUUID(), 4),
      globalRole: "owner", workspaceRoleDefault: "manager" } });
    const mapping = { organizationId: recipient.orgId, userId: mapped.id };
    await db.organizationMembership.upsert({ where: { organizationId_userId: mapping },
      create: { ...mapping, globalRole: "owner", workspaceRoleDefault: "manager" }, update: { isActive: true } });
    const mappedMember = await db.projectMember.create({ data: { ...where, userId: mapped.id, projectRole: "dev" } });
    const manager = { projectId_userId: { ...where, userId: recipient.userId } };
    const org = { organizationId_userId: { organizationId: recipient.orgId, userId: recipient.userId } };
    const mappedOrg = { organizationId_userId: mapping };
    const service = new ProjectTransferService(db, target.context.storage, recipient.orgId);
    const actorIdentity = { userId: recipient.userId, orgId: recipient.orgId };
    await db.organizationMembership.update({ where: org, data: { workspaceRoleDefault: "client" } });
    assert.equal((await db.projectMember.findUniqueOrThrow({ where: manager })).projectRole, "manager");
    await to.transfer("export", { protocol: verifiedExportProtocol, passphrase }, 403);
    await to.transfer("preview", previewInput, 403);
    await to.transfer("import", body, 403);
    await assert.rejects(service.exportProject(recipient.projectId, actorIdentity, passphrase), /manager/);
    await assert.rejects(service.previewImport(archive, passphrase, recipient.projectId, actorIdentity), /manager/);
    await assert.rejects(service.importProject({ ...body, archive, actor: actorIdentity, targetProjectId: recipient.projectId }), /manager/);
    await db.organizationMembership.update({ where: org, data: { workspaceRoleDefault: "manager" } });
    await db.organizationMembership.update({ where: mappedOrg, data: { workspaceRoleDefault: "client" } });
    const includesMapped = async () => (await to.transfer("preview", previewInput)).targetIdentities
      .some((identity: { id: string }) => identity.id === mapped.id);
    assert.equal(await includesMapped(), false);
    await to.transfer("import", { ...body, identityMap: { [author.userId]: mapped.id } }, 400);
    await db.projectMember.update({ where: { id: mappedMember.id }, data: { projectRole: "client" } });
    assert.equal(await includesMapped(), true);
    await db.projectMember.update({ where: { id: mappedMember.id }, data: { projectRole: "dev" } });
    await db.organizationMembership.update({ where: mappedOrg, data: { workspaceRoleDefault: "manager" } });
    checkTarget([]);
    assert.equal(await db.document.count({ where }), 0);
    assert.equal(await db.auditEvent.count({ where: { ...where, eventType: "desktop.project_transfer.imported" } }), 0);
    console.log("PASS workspace client denied at routes and service with retained manager assignment, stale mappings excluded and valid clients retained");
    await db.project.update({ where: { id: recipient.projectId }, data: { status: "paused" } });
    try {
      await to.transfer("import", body, 400);
      checkTarget([]);
      assert.equal(await db.document.count({ where }), 0);
    } finally {
      await db.project.update({ where: { id: recipient.projectId }, data: { status: "active" } });
    }
    console.log("PASS paused destination denied before staging any bytes");
    const store = target.context.storage;
    const recordPut = store.putObject.bind(store);
    let stagedKey = "";
    store.putObject = async input => {
      const receipt = await recordPut(input);
      if (input.key.startsWith("transfers/")) stagedKey = input.key;
      return receipt;
    };
    for (const scenario of ["replaced", "manager", "mapped", "organization", "workspace", "mapped workspace", "session"] as const) {
      const api = await connect(target, recipient);
      const attempts: Array<Promise<unknown>> = [];
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${recipient.projectId}::uuid FOR UPDATE`;
        attempts.push(api.transfer("import", { ...body, identityMap: { [author.userId]: mapped.id } }, 400));
        const deadline = Date.now() + 6000;
        while (true) {
          const [waiting] = await db.$queryRaw<Array<{ count: number }>>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
              AND query ILIKE '%SELECT id FROM projects WHERE id%FOR UPDATE%'`;
          if (waiting.count === 1) break;
          if (Date.now() > deadline) assert.fail("Transfer did not wait behind the real project lock");
          await delay(10);
        }
        if (scenario === "replaced") {
          assert.match(stagedKey, /^transfers\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9]{64}$/);
          const location = join(destination.installationRoot,"data","files",stagedKey);
          const staged = await stat(location);
          const replacement = location + "." + randomUUID() + ".pending";
          // Identical bytes make the original hash insufficient to detect
          // that this attempt no longer owns the named storage object.
          await writeFile(replacement,await readFile(location),{flag:"wx",mode:0o600});
          await rename(replacement,location);
          assert.notEqual((await stat(location)).ino,staged.ino);
        }
        if (scenario === "manager") await tx.projectMember.update({ where: manager, data: { projectRole: "dev" } });
        if (scenario === "mapped") await tx.projectMember.update({ where: { id: mappedMember.id }, data: { isActive: false } });
        if (scenario === "organization") await tx.organizationMembership.update({ where: org, data: { isActive: false } });
        if (scenario === "workspace" || scenario === "mapped workspace")
          await tx.organizationMembership.update({ where: scenario === "workspace" ? org : mappedOrg, data: { workspaceRoleDefault: "client" } });
        if (scenario === "session") {
          const revoked = await tx.refreshToken.updateMany({ where: { userId: recipient.userId, revokedAt: null },
            data: { revokedAt: new Date() } });
          assert.ok(revoked.count > 0);
        }
      }, { timeout: 12000 });
      await Promise.all(attempts);
      if (scenario === "replaced") {
        checkTarget(["write " + stagedKey, "read " + stagedKey, "read " + stagedKey]);
        const location = join(destination.installationRoot,"data","files",stagedKey);
        assert.equal(createHash("sha256").update(await readFile(location)).digest("hex"),basename(stagedKey));
        await unlink(location); // only this fixture's synthetic replacement
      } else checkTarget({ discardedIn: recipient.projectId });
      assert.equal(await db.document.count({ where }), 0);
      assert.equal(await db.liveDocComment.count({ where }), 0);
      assert.equal(await db.auditEvent.count({ where: { ...where, eventType: "desktop.project_transfer.imported" } }), 0);
      if (scenario === "manager") await db.projectMember.update({ where: manager, data: { projectRole: "manager" } });
      if (scenario === "mapped") await db.projectMember.update({ where: { id: mappedMember.id }, data: { isActive: true } });
      if (scenario === "organization") await db.organizationMembership.update({ where: org, data: { isActive: true } });
      if (scenario === "workspace" || scenario === "mapped workspace")
        await db.organizationMembership.update({ where: scenario === "workspace" ? org : mappedOrg, data: { workspaceRoleDefault: "manager" } });
      if (scenario === "replaced") console.log("PASS replacement under the import lock survived rollback with no rows or audit");
      else console.log("PASS import waiting on project lock rejected concurrent", scenario, "revocation with no rows, audit or files");
    }
    store.putObject = recordPut;
    const current = await connect(target, recipient);
    assert.equal((await current.transfer("import", body)).replayed, false);
    const delivered = await db.documentVersion.findUniqueOrThrow({ where: { id: origin.documentVersionId } });
    assert.ok(delivered.fileKey.startsWith("transfers/" + recipient.projectId + "/"));
    assert.equal(delivered.status, "partial");
    checkTarget(["write " + delivered.fileKey, "read " + delivered.fileKey, "read " + delivered.fileKey]);
    assert.equal((await current.transfer("import", body)).replayed, true);
    await current.transfer("import", { ...body, identityMap: { [author.userId]: mapped.id } }, 400);
    assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: origin.documentVersionId } })).uploadedBy,
      recipient.userId);
    console.log("PASS replay required the original member mapping despite a second eligible recipient");
    checkTarget([]);
    assert.equal(await db.auditEvent.count({ where: { ...where, eventType: "desktop.project_transfer.imported" } }), 1);
    assert.equal(await db.document.count({ where }), 1);
    assert.equal(await db.liveDocSectionRevision.count({ where }), preview.counts.LiveDocSectionRevision);
    assert.equal(await db.liveDocComment.count({ where }), 3);
    checkSource([]);
    console.log("PASS encrypted HTTP round trip, corruption and identity denials, scoped storage reads, staged verification and replay");

    await transferOtherModes(source, target, author, recipient);
    const baseline = recoveryReader(sql, "transfer_destination");
    const before = baseline.snapshot(), beforeSparse = baseline.sparse(), beforeHistory = baseline.history();
    assert.equal(before.fingerprints.job_runs.n, 0);
    assert.equal(before.fingerprints.project_transfer_imports.n, 2);
    assert.ok(before.files.every((file: { verified_import: boolean }) => file.verified_import));
    await source.close();
    await target.close();
    dumpReceiver(root, sql);
    const restored = recoveryReader(sql, "transfer_recovered");
    const copy = restored.snapshot();
    const checked = verifySnapshots(before, copy, "lexical");
    assert.equal(checked.documents, 3);
    assert.equal(checked.imports, 3);
    assert.equal(checked.completedJobs, 0);
    assert.equal(checked.vectors, 0);
    assert.throws(() => verifySnapshots(before, copy, "embedded"), /observed lexical/);
    const schema = compareHistory(beforeHistory, restored.history(), await expectedHistory());
    assert.ok(schema.compact && !schema.missing.length);
    const sparse = compareSparse(beforeSparse, restored.sparse(), checked.chunks, 2);
    assert.equal(sparse.indexed, checked.chunks);
    console.log("PASS independent pg_dump and restore retained all three imports, verified lexical chunks and compact indexes",
      checked.chunks, "without invented jobs");
    for (const change of [
      "UPDATE audit_events SET payload_json=payload_json-'indexReceipt' WHERE event_type='desktop.project_transfer.imported'",
      "UPDATE audit_events SET payload_json=jsonb_set(payload_json,'{digest}',to_jsonb(repeat('0',64))) WHERE event_type='desktop.project_transfer.imported'",
      "UPDATE document_chunks SET lexical_content=lexical_content||' tampered' WHERE chunk_index=0",
      "UPDATE document_versions SET status='ready'",
      "INSERT INTO job_runs(id,job_type,status,idempotency_key,payload_json) SELECT gen_random_uuid(),'parse_document','pending'," +
        "'parse:'||id||':'||parse_revision,jsonb_build_object('documentVersionId',id,'parseRevision',parse_revision) FROM document_versions"
    ]) {
      const bad = restored.snapshot(change);
      assert.throws(() => verifySnapshots(bad, bad, "lexical"), /transfer evidence/);
    }
    assert.deepEqual(restored.snapshot(), copy);
    console.log("PASS missing receipt, wrong archive, altered lexical text, false ready state and incomplete jobs failed strict recovery");
    source = await createLocalEngine(options);
    destinationUrl.pathname = "/transfer_recovered";
    target = await createLocalEngine({ ...destination, databaseUrl: destinationUrl.toString() });
    verifySnapshots(before, restored.snapshot(), "lexical");
    const reopenedSource = await checkReopened(source, author, origin, options.installationRoot);
    const reopenedTarget = await checkReopened(target, recipient, origin, destination.installationRoot);
    assert.deepEqual(reopenedSource.expected, origin.pins);
    assert.equal(reopenedSource.key, origin.fileKey);
    assert.equal(reopenedTarget.key, delivered.fileKey);
    assert.notEqual(reopenedSource.receipt, reopenedTarget.receipt, "The mapped actor and project must change the receipt");
    for (const kind of ["decision_record", "change_proposal", "revision", "brain_node"]) {
      const from = origin.pins.refs.find(ref => ref.kind === kind);
      const to = reopenedTarget.expected.refs.find(ref => ref.kind === kind);
      assert.ok(from && to && from.id === to.id && from.hash !== to.hash, "missing mapped " + kind + " digest");
    }
    const receiverDb = target.context.prisma;
    const history = await receiverDb.decisionRecord.findUniqueOrThrow({ where: { id: origin.decisionId } });
    assert.equal(history.acceptedBy, recipient.userId);
    assert.equal(history.statement, independent);
    assert.equal(history.sourceSummary, null);
    console.log("PASS reopened both engines, validated mapped revision, proposal, Brain and decision pins and exact private file bytes");

    const receiver = await connect(target, recipient);
    const access = observe(target);
    const project = recipient.projectId, actor = recipient.userId;
    const live = target.context.services.liveDocService;
    await receiverDb.document.update({ where: { id: origin.documentId }, data: { archivedAt: new Date() } });
    await assert.rejects(live.getSectionHistory(project, origin.sectionKey, actor), { code: "live_doc_section_not_found" });
    await assert.rejects(target.context.services.changeProposalService.get(project, origin.proposalId, actor),
      { code: "source_access_changed" });
    assert.equal((await live.listComments(project, actor, { sectionKey: origin.sectionKey })).length, 0);
    const after = await receiver.transfer("export", { protocol: verifiedExportProtocol, passphrase });
    const sanitized = openProjectTransfer(Buffer.from(after.archiveBase64, "base64"), passphrase).transfer;
    assert.equal(sanitized.files.length, 0);
    for (const model of ["Document", "DocumentVersion", "SpecChangeProposal", "LiveDocSectionDraft", "LiveDocSectionRevision", "LiveDocComment"])
      assert.equal(sanitized.records[model]!.length, 0, "unexpected record after withdrawal: " + model);
    assert.equal(sanitized.records.DecisionRecord!.find(row => row.id === origin.decisionId)?.statement, independent);
    assert.ok(!JSON.stringify(sanitized).includes(approved));
    await receiverDb.projectMember.update({ where: { projectId_userId: { projectId: project, userId: actor } },
      data: { projectRole: "dev" } });
    await receiver.transfer("export", { protocol: verifiedExportProtocol, passphrase }, 400);
    await receiver.transfer("preview", previewInput, 400);
    await receiver.transfer("import", body, 400);
    access([]);
    const stillVisible = await source.context.services.liveDocService.getSectionHistory(author.projectId, origin.sectionKey, author.userId);
    assert.equal(stillVisible.section.currentContent, origin.content);
    assert.equal(outbound, 0);
    console.log("PASS local withdrawal denied dependent reads and re-export, preserved independent decision and did not mutate the other database");
  } finally {
    globalThis.fetch = fetch;
    try { await target?.close(); } finally { await source?.close(); }
  }
}
