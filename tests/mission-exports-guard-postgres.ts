// Imported only by the socket-only editor qualification. Use the real
// restricted runtime, a separate owner connection and signed login sessions.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { createLocalEngine } from "../src/desktop/engine.js";
import { sealLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { sha256 } from "../src/modules/agent-files/sync.js";

type Block = <T>(lock: (tx: Prisma.TransactionClient) => Promise<unknown>, pattern: string,
  requests: () => Promise<T>[], change?: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<T[]>;

export async function verifyExportGuard(db: PrismaClient, sql: (query: string) => string,
  engine: Awaited<ReturnType<typeof createLocalEngine>>, projectId: string,
  actor: { userId: string; orgId: string }, block: Block) {
  const login = async () => {
    const session = await db.refreshToken.create({ data: {
      ...actor, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 600_000)
    } });
    return { id: session.id, jwt: engine.app.jwt.sign({ ...actor, typ: "access", sessionId: session.sessionId,
      exp: Math.floor(Date.now() / 1000) + 300 }) };
  };
  const active = await login();
  const send = async (url: string, payload?: object, token = active.jwt) =>
    engine.app.inject({ method: payload ? "POST" : "GET", url, payload,
      headers: { "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + token } });
  const root = "/v1/projects/" + projectId + "/agent-files";
  const generate = (jwt = active.jwt) => send(root + "/default/generate", {}, jwt);
  const member = { projectId_userId: { projectId, userId: actor.userId } };
  const before = await db.projectMember.findUniqueOrThrow({ where: member });
  const tables = async () => {
    const where = { projectId }, orderBy = { id: "asc" as const };
    return lineageDigest(await Promise.all([
      db.agentMarkdownFileSet.findMany({ where, orderBy }), db.agentMarkdownFile.findMany({ where, orderBy }),
      db.agentMarkdownFileVersion.findMany({ where, orderBy }), db.agentMarkdownSyncRun.findMany({ where, orderBy }),
      db.agentMarkdownFileQualityReport.findMany({ where, orderBy }), db.agentMarkdownFileDriftReport.findMany({ where, orderBy }),
      db.auditEvent.findMany({ where: { ...where, eventType: { startsWith: "agent_file" } }, orderBy })
    ]));
  };
  const empty = await tables();
  const missing = await send(root + "/default");
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.json().data, null);
  for (const route of ["preview", "generate"]) {
    assert.equal((await send(root + "/default/" + route, { includeContent: "false" })).statusCode, 400);
  }
  for (const redactionMode of ["implementation_only", "client_safe"]) {
    assert.equal((await send(root + "/file-sets", { redactionMode })).statusCode, 400);
  }
  const unsaved = await send(root + "/default/preview", {});
  assert.equal(unsaved.statusCode, 200);
  assert.equal(unsaved.json().data.fileSetId, null);
  assert.equal(unsaved.json().data.files.length, 7);
  assert.equal(await tables(), empty);
  const holdSets = (tx: Prisma.TransactionClient) => tx.$executeRaw`LOCK TABLE agent_markdown_file_sets IN ACCESS EXCLUSIVE MODE`;
  const denied = (response: Awaited<ReturnType<typeof send>>) => {
    assert.ok([401, 403, 409].includes(response.statusCode), "Expected withdrawal, got " + response.statusCode);
    assert.doesNotMatch(response.body, /contentMarkdown|fileSetId|Require five reviewers|signed-review-repo|totalCount/);
  };
  for (const path of [root, root + "/default"]) {
    const session = await login();
    const [result] = await block(holdSets, "%SELECT%agent_markdown_file_sets%",
      () => [send(path, undefined, session.jwt)],
      tx => tx.refreshToken.update({ where: { id: session.id }, data: { revokedAt: new Date() } }));
    denied(result);
  }
  assert.equal(await tables(), empty);
  console.log("PASS invalid export inputs, GET and unsaved previews leave six tables and audits unchanged. Empty reads deny logout");

  // A genuine, separately recorded decision and historical proposal pair.
  // The records disagree by design, reproducing pre-fix stored descriptions.
  const approved = { projectId, acceptedBy: actor.userId, acceptedAt: new Date(), status: "accepted" as const };
  const decision = await db.decisionRecord.create({ data: {
    ...approved, title: "Release approval", statement: "Require five reviewers."
  } });
  const change = await db.specChangeProposal.create({ data: {
    ...approved, proposalType: "decision_change", decisionRecordId: decision.id, title: "Release approval",
    summary: "Require two reviewers.", newUnderstandingJson: { statement: decision.statement, note: "Private explanation" }
  } });
  await db.specChangeProposal.createMany({ data: [
    { ...approved, title: "Linked historical decision", summary: "Require six reviewers.",
      proposalType: "decision_change", decisionRecordId: decision.id },
    { ...approved, title: "Disputed wording", summary: "Require seven reviewers.", proposalType: "clarification",
      newUnderstandingJson: { text: "Require eight reviewers.", statement: "Require nine reviewers." } }
  ] });
  // A pending source can appear transitively in a verified snapshot.
  // It is still a dependency and is never a directly approved claim.
  const pending = await db.specChangeProposal.create({ data: {
    projectId, title: "Pending exception", summary: "Require ten reviewers.", status: "needs_review", proposalType: "clarification"
  } });
  const __lineage = await sealLineage(db, projectId, actor.userId, [{ kind: "change_proposal", id: pending.id }]);
  await db.artifactVersion.create({ data: {
    projectId, artifactType: "product_brain", status: "accepted", versionNumber: 1, payloadJson: { __lineage, summary: "Release policy" }
  } });
  const incorrect = /Require (two|six|seven|eight|nine|ten) reviewers|Private explanation/;

  // Fail after one version is already written, then at a status update.
  // Rollback must cover default creation as well as publication.
  for (const cause of ["version", "status"] as const) {
    const trigger = cause === "version"
      ? "BEFORE INSERT ON agent_markdown_file_versions FOR EACH ROW WHEN (NEW.content_markdown LIKE '%File Path: ORCHESTRA_CONTEXT.md%')"
      : "BEFORE UPDATE ON agent_markdown_files FOR EACH ROW WHEN (NEW.file_path='ORCHESTRA_CONTEXT.md')";
    const table = cause === "version" ? "agent_markdown_file_versions" : "agent_markdown_files";
    sql(`CREATE FUNCTION reject_agent_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic publication interruption'; END $$;
      CREATE TRIGGER reject_agent_write ${trigger} EXECUTE FUNCTION reject_agent_write();`);
    try {
      assert.equal((await generate()).statusCode, 500, cause);
      assert.equal(await tables(), empty, "Partial publication after " + cause + " error");
    } finally {
      sql(`DROP TRIGGER reject_agent_write ON ${table}; DROP FUNCTION reject_agent_write();`);
    }
  }
  const holdAudit = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT pg_advisory_xact_lock(81051659)::text`;
  sql(`CREATE FUNCTION hold_agent_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(81051659); RETURN NEW; END $$;
    CREATE TRIGGER hold_agent_write BEFORE INSERT ON audit_events FOR EACH ROW
    WHEN (NEW.event_type IN ('agent_file.generated', 'agent_file.refreshed', 'agent_file.previewed'))
    EXECUTE FUNCTION hold_agent_write();`);
  let setId: string;
  try {
    for (const loss of ["logout", "role", "source"] as const) {
      const session = await login();
      try {
        const [response] = await block(holdAudit, "%INSERT INTO%audit_events%", () => [generate(session.jwt)], async tx => {
          if (loss === "logout") await tx.refreshToken.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
          if (loss === "role") await tx.projectMember.update({ where: member, data: { projectRole: "dev" } });
          if (loss === "source") await tx.specChangeProposal.update({ where: { id: change.id }, data: {
            newUnderstandingJson: { statement: "A different decision." }, updatedAt: change.updatedAt
          } });
        });
        denied(response);
        assert.equal(await tables(), empty, "Partial publication after " + loss);
      } finally {
        if (loss === "role") await db.projectMember.update({ where: member, data: { projectRole: before.projectRole } });
        if (loss === "source") await db.specChangeProposal.update({ where: { id: change.id }, data: {
          newUnderstandingJson: change.newUnderstandingJson as Prisma.InputJsonObject, updatedAt: change.updatedAt
        } });
      }
    }
    const generated = await send(root + "/default/generate", { includeContent: false });
    assert.equal(generated.statusCode, 200, generated.json().error?.code);
    assert.doesNotMatch(generated.body, /contentMarkdown|sourceRefs|citations|openTargets|Require five reviewers/);
    setId = generated.json().data.fileSetId;
    assert.equal(await db.agentMarkdownFileSet.count({ where: { projectId } }), 1);
    assert.equal(await db.agentMarkdownFileVersion.count({ where: { projectId } }), 7);
    assert.equal(await db.agentMarkdownSyncRun.count({ where: { projectId } }), 1);
    assert.equal(await db.auditEvent.count({ where: { projectId, eventType: "agent_file.version_created" } }), 7);
    const set = root + "/file-sets/" + setId;
    const original = await tables();
    for (const command of ["generate", "preview", "refresh"]) {
      const session = await login();
      const [response] = await block(holdAudit, "%INSERT INTO%audit_events%",
        () => [send(set + "/" + command, {}, session.jwt)],
        tx => tx.refreshToken.update({ where: { id: session.id }, data: { revokedAt: new Date() } }));
      denied(response);
      assert.equal(await tables(), original, "Saved file set changed after denied " + command);
    }
    console.log("PASS late signed role, logout and source replacement rolled back new and existing sets. Version and status errors left zero effects");
  } finally {
    sql("DROP TRIGGER hold_agent_write ON audit_events; DROP FUNCTION hold_agent_write();");
  }

  const set = root + "/file-sets/" + setId;
  const where = { id: setId };
  await db.agentMarkdownFileSet.update({ where, data: { repoName: "signed-review-repo" } });
  for (const path of [root, root + "/default"]) {
    try {
      const [result] = await block(holdSets, "%SELECT%agent_markdown_file_sets%", () => [send(path)],
        tx => tx.projectMember.update({ where: member, data: { projectRole: "dev" } }));
      denied(result);
    } finally {
      await db.projectMember.update({ where: member, data: { projectRole: before.projectRole } });
    }
    const current = await send(path);
    assert.equal(current.statusCode, 200);
    assert.ok(current.body.includes("signed-review-repo"));
  }
  const version = await db.agentMarkdownFileVersion.findFirstOrThrow({ where: { projectId, file: { fileKind: "product_brain" } } });
  const file = set + "/files/" + version.fileId;
  const exact = file + "/versions/" + version.id;
  const initial = await tables();
  for (const path of [set, set + "/staleness", set + "/diff", set + "/download", set + "/manifest",
    set + "/github-readiness", set + "/quality", set + "/drift", set + "/release-gate",
    set + "/sync-runs", file + "/latest", file + "/versions", exact]) {
    const response = await send(path);
    assert.equal(response.statusCode, 200, path + " " + response.json().error?.code);
    assert.doesNotMatch(response.body, incorrect);
  }
  assert.equal(await tables(), initial);
  assert.ok((await send(exact)).body.includes(decision.statement));
  console.log("PASS signed list and default withhold populated pages on role replacement. Thirteen GETs leave all tables and receipts unchanged");

  const token = await send("/v1/mcp/tokens", { label: "Signed export checks", mode: "team_internal",
    projectIds: [projectId], allowedTools: ["orchestra.get_accepted_changes", "orchestra.list_agent_files", "orchestra.get_agent_file"],
    allowControlledWrites: false });
  assert.equal(token.statusCode, 201);
  const grant = token.json().data;
  const tool = (name: string) => send("/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "orchestra." + name, arguments: { projectId, filePath: "docs/orchestra/PRODUCT_BRAIN.md" }
  } }, grant.token);
  try {
    for (const name of ["get_accepted_changes", "get_agent_file"]) {
      const current = await tool(name);
      assert.equal(current.statusCode, 200, name + " " + current.json().error?.code);
      assert.ok(current.body.includes(decision.statement));
      assert.doesNotMatch(current.body, incorrect);
    }
    const holdMember = (tx: Prisma.TransactionClient) => tx.$queryRaw`
      SELECT id FROM project_members WHERE project_id=${projectId}::uuid AND user_id=${actor.userId}::uuid FOR UPDATE`;
    const [hidden] = await block(holdMember, "%WITH current_credential%", () => [tool("list_agent_files")],
      tx => tx.agentMarkdownFileSet.update({ where, data: { repoName: "updated-review-repo" } }));
    denied(hidden);
    assert.ok((await tool("list_agent_files")).body.includes("updated-review-repo"));

    const heading = "## Accepted Decisions\n\n- " + decision.title + ": ";
    const staleDecision = version.contentMarkdown.replace(heading + decision.statement, heading + change.summary);
    assert.notEqual(staleDecision, version.contentMarkdown);
    assert.ok(staleDecision.includes(heading + change.summary));
    assert.ok(staleDecision.includes("## Accepted Changes\n\n- " + change.title + ": " + decision.statement));
    await db.agentMarkdownFileVersion.update({ where: { id: version.id },
      data: { contentMarkdown: staleDecision, contentHash: sha256(staleDecision) } });
    assert.equal((await send(exact)).statusCode, 409);
    const stale = version.contentMarkdown.replace(decision.statement, change.summary);
    assert.notEqual(stale, version.contentMarkdown);
    await db.agentMarkdownFileVersion.update({ where: { id: version.id }, data: { contentMarkdown: stale, contentHash: sha256(stale) } });
    for (const response of [await send(exact), await send(file + "/latest"), await tool("get_agent_file")]) {
      assert.equal(response.statusCode, 409);
      assert.doesNotMatch(response.body, incorrect);
    }
    const regenerated = await send(set + "/download");
    assert.equal(regenerated.statusCode, 200);
    assert.doesNotMatch(regenerated.body, incorrect);
    assert.ok(regenerated.body.includes(decision.statement));
    await db.agentMarkdownFileVersion.update({ where: { id: version.id }, data: { contentMarkdown: version.contentMarkdown, contentHash: version.contentHash } });
    for (const mode of ["implementation_only", "client_safe"]) {
      await db.agentMarkdownFileSet.update({ where, data: { redactionMode: mode } });
      for (const response of [await send(exact), await send(set + "/download"), await send(set + "/preview", {}),
        await send(set + "/generate", {}), await tool("get_agent_file")]) {
        assert.equal(response.statusCode, 409);
        assert.ok(!response.body.includes(decision.statement));
      }
    }
    console.log("PASS signed generated Markdown and MCP agree on five reviewers. Altered bodies, late metadata and unsupported historical modes withheld");
  } finally {
    await db.agentMarkdownFileSet.update({ where, data: { redactionMode: "internal" } });
    assert.equal((await send("/v1/mcp/tokens/" + grant.tokenRecord.id + "/revoke", {})).statusCode, 200);
  }
}
