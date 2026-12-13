// Only invoked by scripts/desktop/mission-decisions.ts --context in a fresh, socket-only database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import { PostgresWorker } from "../src/lib/jobs/postgres-worker.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { DocumentService } from "../src/modules/documents/service.js";
import { hashPassword } from "../src/lib/auth/password.js";

export async function verifyContext(db: PrismaClient, options: { databaseUrl: string; installationRoot: string },
  sql: (statement: string) => string) {
  const root = new URL(options.databaseUrl).searchParams.get("host");
  assert(root && /^\/(?:private\/)?tmp\/orch-dec-[a-zA-Z0-9]+$/.test(root));
  assert.equal(options.installationRoot, join(root, "app"));
  assert.equal(sql("SHOW data_directory").trim(), join(root, "pg"));
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  assert.equal(await db.project.count(), 0);
  const engine = await createLocalEngine(options);
  try {
    const { storage, services, prisma } = engine.context;
    const [{ role }] = await prisma.$queryRaw<Array<{role:string}>>`SELECT current_user AS role`;
    assert.equal(role, "decision_runtime");
    const { id: orgId } = await db.organization.create({ data: { name: "Synthetic evidence", slug: "synthetic-evidence" } });
    const email = "context-check@example.invalid", password = randomUUID() + randomUUID();
    const roles = { globalRole: "owner" as const, workspaceRoleDefault: "manager" as const };
    const { id: userId } = await db.user.create({ data: { email, normalizedEmail: email, displayName: "Synthetic owner",
      orgId, passwordHash: await hashPassword(password, 4), ...roles } });
    const membership = { userId, organizationId: orgId };
    await db.organizationMembership.upsert({ where: { organizationId_userId: membership }, create: { ...membership, ...roles }, update: roles });
    const { id: projectId } = await db.project.create({ data: { name: "Archive control", status: "active", orgId,
      slug: "archive-control", createdBy: userId, members: { create: [{ userId, projectRole: "manager" }] } } });
    // A desktop worker owns an old snapshot. Change only the workspace,
    // leaving the current document and the registered bytes untouched.
    const dispatcher = new PostgresJobDispatcher(prisma);
    for (const phase of ["archive-before", "archive-mid", "active"]) {
      const id = randomUUID(), documentVersionId = randomUUID(), parseRevision = 1;
      await db.document.create({ data: { id, projectId, kind: "reference", title: "Project boundary " + phase,
        visibility: "internal", currentVersionId: documentVersionId, uploadedBy: userId } });
      await db.documentVersion.create({ data: { id: documentVersionId, documentId: id, projectId, uploadedBy: userId,
        fileKey: "synthetic/" + id, mimeType: "text/plain", fileSize: 20, checksumSha256: id.replaceAll("-", "").repeat(2),
        status: "processing", parseRevision } });
      await db.documentChunk.createMany({ data: [0,1].map(chunkIndex => ({
        documentVersionId, projectId, parseRevision, chunkIndex, tokenCount: 2,
        content: "Synthetic chunk " + chunkIndex, lexicalContent: "Synthetic chunk " + chunkIndex
      })) });
      const failures: unknown[] = [];
      let sends = 0, archived = false;
      const worker = new PostgresWorker(prisma, tx => ({
        [JobNames.embedDocumentChunks]: async () => {
          const archive = async () => {
            assert.equal(archived, false);
            await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
            archived = true;
            assert.equal((await tx.project.findUniqueOrThrow({ where: { id: projectId } })).status, "active");
          };
          const service = new DocumentService(tx, storage, new PostgresJobDispatcher(tx), {
            async embedText() {
              if (phase === "archive-before") await archive();
              await verifyAiDispatch();
              sends++;
              if (phase === "archive-mid" && sends === 1) await archive();
              return Array<number>(1536).fill(0.002);
            }
          }, engine.context.transcriptionProvider, services.projectService, services.auditService,
          engine.context.telemetry, engine.context.env);
          await service.embedDocumentChunks(documentVersionId, parseRevision);
        }
      }), error => failures.push(error));
      await dispatcher.enqueue(JobNames.embedDocumentChunks, { documentVersionId, parseRevision },
        jobKeys.embedDocumentChunks(documentVersionId, parseRevision));
      try { assert.equal(await worker.runOnce(), true); } finally { await worker.close(); }
      const [{ count }] = await db.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::integer AS count FROM document_chunks
        WHERE document_version_id = ${documentVersionId}::uuid AND embedding IS NOT NULL`;
      assert.equal(archived, phase !== "active");
      assert.equal(sends, phase === "archive-before" ? 0 : phase === "archive-mid" ? 1 : 2);
      assert.equal(count, archived ? 0 : 2);
      if (archived) {
        assert.equal(failures.length, 1);
        assert.equal((failures[0] as { code?: string }).code, "source_access_changed");
        await db.project.update({ where: { id: projectId }, data: { status: "active" } });
      } else assert.deepEqual(failures, []);
      console.log("PASS direct document worker", phase, "synthetic sends", sends, "visible vectors", count);
    }
    const user = { projectId_userId: { projectId, userId } };
    const login = async () => services.authService.login({ email, password, sessionMode: "bearer" });
    let session = await login();
    const headers = () => ({ "x-orchestra-local-token": engine.localToken, authorization: "Bearer " + session.accessToken });
    const route = "/v1/projects/" + projectId + "/context";
    const fetch = (suffix: string) => engine.app.inject({ method: "GET", url: route + suffix, headers: headers() });
    const body = "Restricted workshop minutes for Desk 6234. The lead requested a retained review.";
    const upload = () => {
      const b = "fixture-" + randomUUID();
      const field = (name: string, value: string) => `--${b}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const form = field("type", "chat_export") + field("title", "Workshop review") +
        `--${b}\r\nContent-Disposition: form-data; name="file"; filename="minutes.txt"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n--${b}--\r\n`;
      return engine.app.inject({ method: "POST", url: route, headers: {
        ...headers(), "content-type": "multipart/form-data; boundary=" + b }, payload: Buffer.from(form) });
    };
    const writes = async () => ({
      entries: await db.projectContextEntry.count({ where: { projectId } }),
      attachments: await db.projectContextAttachment.count({ where: { projectId } }),
      events: await db.auditEvent.count({ where: { projectId, eventType: { startsWith: "project_context" } } }),
      jobs: await db.desktopJob.count(), receipts: await db.jobRun.count()
    });
    const denial = (r: { statusCode: number; body: string }) => {
      assert.ok([401,403,409].includes(r.statusCode), "denial returned " + r.statusCode);
      assert(!r.body.includes("Desk 6234") && !r.body.includes("Workshop review") && !r.body.includes("minutes.txt"));
    };
    const put = storage.putObject.bind(storage), get = storage.getObjectStream.bind(storage);
    const audit = services.auditService.recordWithClient.bind(services.auditService);
    for (const phase of ["staging", "audit"]) {
      for (const loss of ["member", "client", "logout"]) {
        let key = "", withdraws = 0;
        const before = await writes();
        const withdraw = async () => {
          assert.equal(++withdraws, 1);
          if (loss === "logout") await services.authService.logout(session.refreshToken);
          else await db.projectMember.update({ where: user, data: loss === "member" ? { isActive: false } : { projectRole: "client" } });
        };
        storage.putObject = async input => {
          const result = await put(input);
          key = result.key;
          assert.equal((await storage.getObject(key)).toString(), body);
          if (phase === "staging") await withdraw();
          return result;
        };
        services.auditService.recordWithClient = async (tx, input) => {
          await audit(tx, input);
          if (phase === "audit" && input.eventType === "project_context_attachment_uploaded") await withdraw();
        };
        try {
          const r = await upload();
          assert(key && withdraws === 1, phase + " boundary was not reached " + r.statusCode);
          denial(r);
          assert.deepEqual(await writes(), before);
          await assert.rejects(storage.getObject(key), { code: "ENOENT" });
        } finally {
          storage.putObject = put;
          services.auditService.recordWithClient = audit;
          await db.projectMember.update({ where: user, data: { isActive: true, projectRole: "manager" } });
          if (loss === "logout") session = await login();
        }
        console.log("PASS signed context", phase, loss, "rolled back metadata, bytes, both audits and jobs");
      }
    }
    const uploaded = await upload();
    assert.equal(uploaded.statusCode, 200, "authorized multipart upload");
    const entry = uploaded.json().data;
    assert.equal(entry.attachments.length, 1);
    const detail = "/" + entry.id, file = detail + "/attachments/" + entry.attachments[0].id;
    const content = file + "/content";
    const receipt = await fetch(file + "/signed-url");
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.json().data.url, route + content);
    assert.equal(receipt.json().data.expiresInSeconds, 0);
    assert.match(String(receipt.headers["cache-control"]), /no-store/);
    const allowed = await fetch(content);
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.body, body);
    assert.match(String(allowed.headers["cache-control"]), /no-store/);
    console.log("PASS active owner opened exact stored bytes through the signed content route");
    const baseline = await writes();
    let opened = 0;
    storage.getObjectStream = async key => {
      const object = await get(key);
      opened++;
      await db.projectMember.update({ where: user, data: { isActive: false } });
      return object;
    };
    try {
      denial(await fetch(content));
      assert.equal(opened, 1);
    } finally {
      storage.getObjectStream = get;
      await db.projectMember.update({ where: user, data: { isActive: true } });
    }
    console.log("PASS removal between object open and release withheld every byte");
    await db.project.update({ where: { id: projectId }, data: { status: "archived" } });
    assert((await db.projectMember.findUniqueOrThrow({ where: user })).isActive);
    for (const suffix of ["", detail, file+"/signed-url", content]) denial(await fetch(suffix));
    denial(await upload());
    for (const method of ["PATCH","DELETE"] as const) {
      denial(await engine.app.inject({ method, url: route + detail, headers: headers(),
        ...(method === "PATCH" ? { payload: { title: "Replacement" } } : {}) }));
    }
    assert.deepEqual(await writes(), baseline);
    await db.project.update({ where: { id: projectId }, data: { status: "active" } });
    assert.equal((await fetch(content)).body, body);
    assert((await fetch(detail)).body.includes("Desk 6234"));
    console.log("PASS archived workspace denied list, detail, link, bytes, upload, update and deletion. Reopening preserved the original");
    const reindex = () => engine.app.inject({ method:"POST", url:route + detail + "/reindex", headers:headers() });
    const indexJobs = async () => db.desktopJob.findMany({
      where: { name:JobNames.indexProjectContextEntry, idempotencyKey:{ startsWith:"context-entry:" + entry.id + ":" } },
      orderBy:{ id:"asc" },
    });
    const initial = await indexJobs();
    assert.equal(initial.length, 1);
    for (let n = 0; n < 12 && (await indexJobs())[0]?.status !== "completed"; n++) {
      assert(await engine.worker.runOnce());
    }
    const settled = await indexJobs();
    assert.equal(settled[0]?.status, "completed");
    const key = settled[0].idempotencyKey;
    const previous = await db.jobRun.findUniqueOrThrow({where:{idempotencyKey:key}});
    const beforeRequest = await writes();
    let interrupted = false;
    services.auditService.recordWithClient = async (tx, input) => {
      await audit(tx, input);
      if (input.eventType === "project_context_reindexed") {
        interrupted = true;
        await db.projectMember.update({where:user, data:{isActive:false}});
      }
    };
    try {
      const blocked = await reindex();
      assert(interrupted, "reindex did not reach the commit barrier, HTTP " + blocked.statusCode);
      denial(blocked);
      assert.deepEqual(await writes(), beforeRequest);
      assert.deepEqual(await indexJobs(), settled);
      assert.deepEqual(await db.jobRun.findUniqueOrThrow({where:{idempotencyKey:key}}), previous,
        "denied request mutated the prior indexing receipt");
    } finally {
      services.auditService.recordWithClient = audit;
      await db.projectMember.update({where:user, data:{isActive:true}});
    }
    console.log("PASS signed reindex lost membership before commit and left no job or ledger effects");
    const accepted = await reindex();
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().data.status, "queued");
    const pending = (await indexJobs()).filter(job => job.status === "queued");
    assert.equal(pending.length, 1, "a successful manual reindex must schedule new work after an earlier completion");
    assert.notEqual(pending[0].idempotencyKey, key);
    for (let n = 0; n < 12 && (await indexJobs()).some(job => job.status === "queued"); n++) {
      assert(await engine.worker.runOnce());
    }
    assert.deepEqual((await indexJobs()).map(job => job.status), ["completed","completed"]);
    assert.equal((await writes()).events, beforeRequest.events + 1);
    assert(await db.projectContextChunk.count({where:{contextEntryId:entry.id, projectId}}));
    console.log("PASS signed manual reindex completed a distinct job while preserving the earlier completion");
  } finally { await engine.close(); }
}
