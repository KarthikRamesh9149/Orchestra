import { verifySourcePublication } from "./mission-source-publication-postgres.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { bindRevision, revisionRef, validRevisionBody } from "../src/lib/retrieval/revision-identity.js";
import { stableBodyHash } from "../src/lib/communications/idempotency.js";
import { proposalReviewDigest } from "../src/modules/changes/decision-snapshot.js";
import type { TimelineEventDto } from "../src/modules/beta-timeline/types.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { sourceRefreshSignature } from "../src/modules/documents/source-refresh-signature.js";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createLocalEngine } from "../src/desktop/engine.js";
import { hashPassword } from "../src/lib/auth/password.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { authorizeLineage, readLineage, sealLineage } from "../src/lib/retrieval/lineage.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { JobNames } from "../src/lib/jobs/types.js";

// Invoked only by scripts/desktop/mission-decisions.ts, which owns the disposable cluster.
export async function verifyDecisions(
  db: PrismaClient,
  options: { databaseUrl: string; installationRoot: string },
  sql: (input: string) => string
) {
  let engine = await createLocalEngine(options);
  try {
    const org = await db.organization.create({ data: { name: "Decision QA", slug: "decision-qa" } });
    const secret = randomUUID() + randomUUID();
    const passwordHash = await hashPassword(secret, 4);
    const makeActor = async (name: string, role: "manager" | "dev" | "client", orgId = org.id) => {
      const email = name + "@example.invalid";
      const data = { globalRole: role === "manager" ? "owner" as const : "member" as const, workspaceRoleDefault: role };
      const user = await db.user.create({ data: {
        orgId, email, normalizedEmail: email, displayName: name, passwordHash, ...data
      } });
      const membership = { organizationId: orgId, userId: user.id };
      await db.organizationMembership.upsert({ where: { organizationId_userId: membership },
        create: { ...membership, ...data }, update: data });
      const { accessToken } = await engine.context.services.authService.login({ email, password: secret, sessionMode: "bearer" });
      return { id: user.id, headers: { "x-orchestra-local-token": engine.localToken, authorization: `Bearer ${accessToken}` } };
    };
    const manager = await makeActor("manager", "manager");
    const delegated = await makeActor("delegate", "dev");
    // An isolated project cannot be pre-published by a document worker.
    // Exercise the actual signed GET and its transaction on an empty Live Doc.
    {
      const publisher = await makeActor("publisher", "dev");
      const { id } = await db.project.create({ data: {
        orgId: org.id, createdBy: manager.id, name: "Publication", slug: "publication", status: "active",
        members: { create: [{ userId: manager.id, projectRole: "manager", isActive: true },
          { userId: publisher.id, projectRole: "dev", isActive: true }] }
      } });
      const content = {
        whatTheProductIs: "A synthetic field notebook", whoItIsFor: ["Operators"], mainFlows: ["Record observations"],
        modules: ["Gallery"], constraints: ["Keep provenance"], integrations: [], unresolvedAreas: [],
        acceptedDecisions: [], recentAcceptedChanges: [], evidenceRefs: [], __lineage: { v: 1, refs: [] }
      };
      const brain = await db.artifactVersion.create({ data: {
        projectId: id, artifactType: "product_brain", versionNumber: 1, status: "accepted",
        acceptedAt: new Date(), createdBy: manager.id, payloadJson: content
      } });
      const read = async (actor: typeof manager, forced = false) => {
        const res = await engine.app.inject({ method: "GET", headers: actor.headers,
          url: `/v1/projects/${id}/live-doc/current${forced ? "?forceRefresh=true" : ""}` });
        return { status: res.statusCode, data: res.json().data, code: res.json().error?.code };
      };
      const state = async () => ({
        artifacts: await db.artifactVersion.findMany({ where: { projectId: id, artifactType: "live_doc" } }),
        revisions: await db.liveDocSectionRevision.findMany({ where: { projectId: id, eventType: "published_refresh" },
          orderBy: { sectionKey: "asc" } }),
        events: await db.auditEvent.findMany({ where: { projectId: id, eventType: "live_doc_generated" } })
      });
      const empty = { artifacts: [], revisions: [], events: [] };
      const failPublication = async (revision: boolean) => {
        const table = revision ? "live_doc_section_revisions" : "audit_events";
        const first = revision ? `IF NOT EXISTS (SELECT 1 FROM live_doc_section_revisions
          WHERE artifact_version_id = NEW.artifact_version_id) THEN RETURN NEW; END IF;` : "";
        sql(`CREATE FUNCTION fail_publication() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN ${first} RAISE EXCEPTION 'synthetic publication failure'; END $$;
          CREATE TRIGGER fail_publication BEFORE INSERT ON ${table} FOR EACH ROW
          WHEN (NEW.event_type='${revision ? "published_refresh" : "live_doc_generated"}') EXECUTE FUNCTION fail_publication();`);
        try { assert.equal((await read(manager, !revision)).status, 500); }
        finally { sql(`DROP TRIGGER fail_publication ON ${table}; DROP FUNCTION fail_publication();`); }
      };
      for (const revision of [true, false]) {
        await failPublication(revision);
        assert.deepEqual(await state(), empty);
      }
      console.log("PASS first generated Live Doc lost no history after a second-revision or final-audit failure");

      const duringAudit = async (withdraw: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        const pending: Array<ReturnType<typeof read>> = [];
        await db.$transaction(async tx => {
          await tx.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
          const [{ blocker }] = await tx.$queryRaw<Array<{ blocker: number }>>`SELECT pg_backend_pid() AS blocker`;
          pending.push(read(publisher, true));
          const deadline = Date.now() + 3000;
          while (true) {
            const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`
              SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename='decision_runtime'
                AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO%audit_events%'
                AND ${blocker}=ANY(pg_blocking_pids(pid))) AS waiting`;
            if (waiting) break;
            if (Date.now() > deadline) assert.fail("Expected the generated Live Doc audit to wait");
            await delay(10);
          }
          await withdraw(tx);
        }, { timeout: 10_000 });
        return pending[0];
      };
      const changed = await duringAudit(tx => tx.artifactVersion.update({ where: { id: brain.id },
        data: { payloadJson: { ...content, whatTheProductIs: "Withdrawn during audit" } } }));
      assert.equal(changed.code, "source_access_changed");
      assert.deepEqual(await state(), empty);
      await db.artifactVersion.update({ where: { id: brain.id }, data: { payloadJson: content } });
      const revoked = await duringAudit(tx => tx.refreshToken.updateMany({ where: { userId: publisher.id },
        data: { revokedAt: new Date() } }));
      assert.equal(revoked.code, "session_revoked");
      assert.deepEqual(await state(), empty);
      console.log("PASS a changed Brain and logout during publication rolled back all writes");

      const retried = await Promise.all([read(manager), read(manager, true)]);
      assert.deepEqual(retried.map(r => r.status), [200, 200]);
      const published = await state();
      assert.equal(published.artifacts.length, 1);
      const [artifact] = published.artifacts;
      assert.equal(artifact.status, "accepted");
      assert.equal(artifact.versionNumber, 1);
      assert.ok(retried.every(r => r.data.version.artifactVersionId === artifact.id));
      const sections = (artifact.payloadJson as { sections: { sectionKey: string; content: string }[] }).sections;
      assert.ok(sections.length > 1);
      assert.deepEqual(published.revisions.map(r => r.sectionKey), sections.map(s => s.sectionKey).sort());
      for (const row of published.revisions) {
        assert.equal(row.artifactVersionId, artifact.id);
        assert.equal(row.actorUserId, manager.id);
        assert.equal(row.nextContent, sections.find(s => s.sectionKey === row.sectionKey)?.content);
        assert.ok(readLineage(row.lineageJson)?.some(pin => pin.id === artifact.id && pin.hash));
        assert.deepEqual(readLineage(row.lineageJson), [
          { kind: "artifact", id: artifact.id, hash: lineageDigest(artifact.payloadJson) }
        ]);
      }
      const verifyRevisions = () => authorizeLineage(db, id, manager.id, published.revisions.map(row => [revisionRef(row)]));
      assert.deepEqual(await verifyRevisions(), published.revisions.map(() => true));
      await db.artifactVersion.update({ where: { id: brain.id },
        data: { payloadJson: { ...content, whatTheProductIs: "The linked source changed" } } });
      assert.deepEqual(await verifyRevisions(), published.revisions.map(() => false));
      await db.artifactVersion.update({ where: { id: brain.id }, data: { payloadJson: content } });
      assert.deepEqual(await verifyRevisions(), published.revisions.map(() => true));
      console.log("PASS published revision pins verified all linked sources after alteration and restoration");
      assert.deepEqual(published.events.map(e => [e.entityId, e.actorUserId]), [[artifact.id, manager.id]]);
      assert.equal((await read(manager, true)).status, 200);
      assert.deepEqual(await state(), published);

      await db.artifactVersion.update({ where: { id: brain.id }, data: { status: "superseded" } });
      await db.artifactVersion.create({ data: {
        projectId: id, artifactType: "product_brain", versionNumber: 2, status: "accepted",
        acceptedAt: new Date(), createdBy: manager.id, payloadJson: { ...content, whatTheProductIs: "A replacement" }
      } });
      await failPublication(false);
      assert.deepEqual(await state(), published, "A failed replacement must leave the first publication accepted");
      const replacement = await read(manager);
      assert.equal(replacement.status, 200);
      assert.equal(replacement.data.version.versionNumber, 2);
      const final = await state();
      assert.equal(final.events.length, 2);
      assert.equal(final.artifacts.filter(a => a.status === "accepted").length, 1);
      assert.equal(final.artifacts.find(a => a.id === artifact.id)?.status, "superseded");
      console.log("PASS concurrent retries published exactly once and a failed replacement retained the original");
    }
    const client = await makeActor("client", "client");
    const otherOrg = await db.organization.create({ data: { name: "Foreign tenant", slug: "other-tenant" } });
    const foreignManager = await makeActor("foreign", "manager", otherOrg.id);
    const otherProject = await engine.context.services.projectService.createProject({
      name: "Foreign project", orgId: otherOrg.id, actorUserId: foreignManager.id
    });
    const { id: projectId } = await engine.context.services.projectService.createProject({
      name: "Synthetic approval", orgId: org.id, actorUserId: manager.id
    });
    // Compare the database calculation against the original JavaScript
    // projection. Roll back the whole fixture before the signed upload.
    const expectedKey = (input: unknown[]) =>
      createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
    const signatureRollback = new Error("finished signature controls");
    await assert.rejects(db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Australia/Sydney'`;
      assert.equal(await sourceRefreshSignature(tx, projectId), expectedKey([]));
      const ordered: unknown[] = [];
      const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
      for (const index of [2,1,0,3]) {
        const documentId = ids[index];
        await tx.document.create({ data: {
          id: documentId, projectId, kind: "reference", title: "Signature control", visibility: "internal", uploadedBy: manager.id,
          createdAt: new Date("2025-06-01T00:00:00.000Z")
        } });
        const version = { projectId, documentId, mimeType: "text/plain", fileSize: 8n, uploadedBy: manager.id };
        await tx.documentVersion.create({ data: {
          ...version, status: "ready", fileKey: randomUUID(), checksumSha256: randomUUID()
        } });
        const current = await tx.documentVersion.create({ data: {
          ...version, status: (["ready","partial","failed","pending"] as const)[index],
          checksumSha256: "Unicode—" + index + '"', parseRevision: index + 3, fileKey: randomUUID()
        } });
        if (index === 0) await tx.$executeRaw`UPDATE document_versions SET processed_at =
          '2026-12-13T05:12:43.456789+11'::timestamptz WHERE id=${current.id}::uuid`;
        await tx.document.update({ where: { id: documentId }, data: { currentVersionId: current.id } });
        if (index <= 1) ordered[index] = {
          id: current.id, checksumSha256: current.checksumSha256, parseRevision: current.parseRevision,
          processedAt: index === 0 ? "2026-12-12T18:12:43.456Z" : null
        };
      }
      assert.equal(await sourceRefreshSignature(tx, projectId), expectedKey(ordered));
      assert.equal(await sourceRefreshSignature(tx, otherProject.id), expectedKey([]));
      throw signatureRollback;
    }), error => error === signatureRollback);
    console.log("PASS legacy refresh hash on current versions, timestamp precision, nulls, ties, old versions and tenant scope");
    const projectMember = await db.projectMember.create({ data: {
      projectId, userId: delegated.id, projectRole: "dev", canApproveTruthChanges: true,
      truthApprovalGrantedAt: new Date(), truthApprovalGrantedByUserId: manager.id
    } });
    await db.projectMember.create({ data: { projectId, userId: client.id, projectRole: "client" } });
    const path = `/v1/projects/${projectId}`;
    const source = await engine.app.inject({ method: "POST", url: path + "/documents/upload", headers: manager.headers,
      payload: { kind: "prd", title: "Review", visibility: "internal", pastedText: "# Pilot review\n\nThe launch approval workflow requires exactly three reviewers. The retention period is ninety days." } });
    assert.equal(source.statusCode, 200);
    const drain = async () => {
      for (let n = 0; n < 80; n++) if (!(await engine.worker.runOnce())) return;
      assert.fail("Worker did not reach idle state");
    };
    await drain();
    const { documentId, documentVersionId } = source.json().data;
    const ready = await db.documentVersion.findUniqueOrThrow({ where: { id: documentVersionId } });
    const signedKey = expectedKey([{ id: ready.id, checksumSha256: ready.checksumSha256,
      parseRevision: ready.parseRevision, processedAt: ready.processedAt?.toISOString() ?? null }]);
    assert.equal(await db.desktopJob.count({ where: {
      name: JobNames.generateSourcePackage, idempotencyKey: jobKeys.generateSourcePackage(projectId, signedKey), status: "completed"
    } }), 1);
    console.log("PASS signed upload queued and completed the original source refresh identity once");
    const section = await db.documentSection.findFirstOrThrow({ where: { documentVersionId } });
    const failed = await db.desktopJob.findMany({ where: { status: "failed" }, select: { name: true, failureCode: true } });
    assert.deepEqual(failed, [], "The real source worker must finish successfully");
    const node = await db.brainNode.findFirstOrThrow({ where: { projectId, artifactVersion: { status: "accepted" } } });
    const proposal = async (name: string) => engine.context.services.changeProposalService.create(projectId, manager.id, {
      title: name, summary: name + " requires three reviewers", proposalType: "decision_change",
      newUnderstanding: { text: "The launch approval workflow requires exactly three reviewers. The retention period is ninety days." }, affectedDocumentSectionIds: [section.id],
      affectedBrainNodeIds: [node.id], communicationMessageIds: [], externalEvidenceRefs: ["synthetic-source:" + documentVersionId]
    });
    const decide = async (id: string, actor: typeof manager, action: "accept" | "reject") => {
      const reviewedDigest = proposalReviewDigest(await db.specChangeProposal.findUniqueOrThrow({
        where: { id }, include: { links: true, decisionRecord: true }
      }));
      const response = await engine.app.inject({ method: "POST", url: `${path}/change-proposals/${id}/${action}`,
        headers: actor.headers, payload: { reviewedDigest } });
      return { action, actor: actor.id, status: response.statusCode, code: response.json().error?.code };
    };
    // Hold the target row until each HTTP request is demonstrably waiting on its mutation.
    // This fixes the race order without relying on sleeps or mock transaction timing.
    const contend = async <Result extends { status: number }>(id: string, start: () => Array<Promise<Result>>, beforeRelease?: (lock: Prisma.TransactionClient) => Promise<unknown>) => {
      const pending: Array<Promise<Result>> = [];
      await db.$transaction(async lock => {
        await lock.$queryRaw`SELECT id FROM spec_change_proposals WHERE id = ${id}::uuid FOR UPDATE`;
        pending.push(...start());
        const deadline = Date.now() + 3_000;
        while (true) {
          const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE usename='decision_runtime' AND wait_event_type='Lock'
              AND (query ILIKE '%UPDATE%spec_change_proposals%' OR query ILIKE '%FROM spec_change_proposals%FOR UPDATE%')`;
          if (row.waiting === pending.length) break;
          if (Date.now() > deadline) {
            const states = await Promise.all(pending.map(p => Promise.race([p.then(r => r.status), delay(5, "waiting")])));
            assert.fail(`Expected ${pending.length} blocked writes, saw ${row.waiting}, results ${states}`);
          }
          await delay(10);
        }
        await beforeRelease?.(lock);
      }, { timeout: 10_000 });
      return Promise.all(pending);
    };
    const persisted = (id: string) => db.specChangeProposal.findUniqueOrThrow({ where: { id } });
    const audits = (id: string) => db.auditEvent.findMany({ where: { projectId, entityId: id,
      eventType: { in: ["change_proposal_accepted", "change_proposal_rejected"] } } });
    const projection = (id: string) => db.desktopJob.findUnique({ where: {
      name_idempotencyKey: { name: JobNames.applyAcceptedChange, idempotencyKey: jobKeys.applyAcceptedChange(id) }
    } });
    const unchanged = async (id: string) => {
      const row = await persisted(id);
      assert.equal(row.status, "needs_review");
      assert.equal(row.acceptedBy, null);
      assert.equal(row.decisionRecordId, null);
      assert.equal((await audits(id)).length, 0);
      assert.equal(await db.liveDocSectionRevision.count({ where: { proposalId: id } }), 0);
      assert.equal(await projection(id), null);
      assert.equal(await db.jobRun.count({ where: { idempotencyKey: jobKeys.applyAcceptedChange(id) } }), 0);
    };
    const trial = (await proposal("Revocation")).id;
    assert.equal((await decide(trial, client, "accept")).status, 403);
    await unchanged(trial);
    console.log("PASS client role denied with no effects");
    assert.equal((await decide(trial, foreignManager, "accept")).status, 403);
    const foreignRead = await engine.app.inject({ method: "GET", headers: foreignManager.headers,
      url: `${path}/change-proposals/${trial}` });
    assert.equal(foreignRead.statusCode, 403);
    assert.ok(!foreignRead.body.includes("Revocation"));
    await unchanged(trial);
    const foreignDecision = await db.decisionRecord.create({ data: {
      projectId: otherProject.id, title: "Foreign title", statement: "Foreign tenant statement", status: "open"
    } });
    const contaminated = (await proposal("Mismatched reference")).id;
    await db.specChangeProposal.update({ where: { id: contaminated }, data: { decisionRecordId: foreignDecision.id } });
    const mismatch = await decide(contaminated, manager, "accept");
    assert.equal(mismatch.code, "proposal_decision_changed");
    assert.equal((await decide(contaminated, manager, "reject")).code, "proposal_decision_changed");
    const visible = await engine.app.inject({ method: "GET", headers: manager.headers, url: `${path}/change-proposals` });
    assert.equal(visible.statusCode, 200);
    assert.ok(visible.body.includes(trial));
    assert.ok(!visible.body.includes(contaminated));
    assert.ok(!visible.body.includes("Foreign tenant statement"));
    assert.equal((await persisted(contaminated)).status, "needs_review");
    assert.equal((await audits(contaminated)).length, 0);
    assert.equal(await projection(contaminated), null);
    assert.deepEqual(await db.decisionRecord.findUniqueOrThrow({ where: { id: foreignDecision.id } }), foreignDecision);
    const readMismatch = await engine.app.inject({ method: "GET", headers: manager.headers,
      url: `${path}/change-proposals/${contaminated}` });
    assert.equal(readMismatch.statusCode, 409);
    assert.ok(!readMismatch.body.includes("Foreign tenant statement"));
    await db.specChangeProposal.update({ where: { id: contaminated }, data: { decisionRecordId: null } });
    console.log("PASS foreign tenant reads, writes and a mismatched decision reference denied");

    const grant = (canApproveTruthChanges: boolean) => db.projectMember.update({
      where: { id: projectMember.id }, data: { canApproveTruthChanges }
    });
    const [revoked] = await contend(trial, () => [decide(trial, delegated, "accept")], () => grant(false));
    assert.equal(revoked.status, 403, "An in-flight acceptance committed after its grant was revoked");
    await unchanged(trial);
    await grant(true);
    console.log("PASS delegated grant revoked before commit");

    const active = (isActive: boolean) => db.projectMember.update({
      where: { id: projectMember.id }, data: { isActive }
    });
    const [suspended] = await contend(trial, () => [decide(trial, delegated, "accept")], () => active(false));
    assert.equal(suspended.status, 403);
    await unchanged(trial);
    await active(true);
    console.log("PASS project membership withdrawn during approval");
    const actorMembership = { organizationId: org.id, userId: delegated.id };
    const setActive = (isActive: boolean) => db.organizationMembership.update({
      where: { organizationId_userId: actorMembership }, data: { isActive }
    });
    const [removed] = await contend(trial, () => [decide(trial, delegated, "reject")], () => setActive(false));
    assert.equal(removed.status, 403);
    await unchanged(trial);
    await setActive(true);
    console.log("PASS organization membership withdrawn before rejection");
    const [logout] = await contend(trial, () => [decide(trial, delegated, "accept")], () =>
      db.refreshToken.updateMany({ where: { userId: delegated.id, revokedAt: null }, data: { revokedAt: new Date() } }));
    assert.equal(logout.status, 401);
    assert.equal(logout.code, "session_revoked");
    await unchanged(trial);
    const nextSession = await engine.context.services.authService.login({
      email: "delegate@example.invalid", password: secret, sessionMode: "bearer"
    });
    delegated.headers.authorization = "Bearer " + nextSession.accessToken;
    console.log("PASS session revoked before acceptance");

    const role = (projectRole: "dev" | "manager") => db.projectMember.update({
      where: { projectId_userId: { projectId, userId: manager.id } },
      data: { projectRole, canApproveTruthChanges: projectRole === "manager" }
    });
    const [downgraded] = await contend(trial, () => [decide(trial, manager, "reject")], () => role("dev"));
    assert.equal(downgraded.status, 403);
    await unchanged(trial);
    await role("manager");
    console.log("PASS manager demoted during rejection");
    const archive = (archivedAt: Date | null) => db.document.update({ where: { id: documentId }, data: { archivedAt } });
    const [archived] = await contend(trial, () => [decide(trial, manager, "accept")], () => archive(new Date()));
    assert.equal(archived.status, 409);
    assert.equal(archived.code, "source_access_changed");
    await unchanged(trial);
    await archive(null);
    console.log("PASS source archived after preflight rolled back acceptance");

    // Pause the real audit INSERT, after the proposal claim, source check
    // and (on acceptance) revision seal. Commit the source withdrawal before
    // allowing that request to resume. A post-commit HTTP denial is too late.
    const interruptAudit = async (id: string, action: "accept" | "reject", withdraw: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      const requests: Array<ReturnType<typeof decide>> = [];
      await db.$transaction(async lock => {
        await lock.$executeRaw`LOCK TABLE audit_events IN SHARE MODE`;
        requests.push(decide(id, manager, action));
        const deadline = Date.now() + 3000;
        while (true) {
          const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE usename='decision_runtime' AND wait_event_type='Lock'
                AND query ILIKE '%INSERT INTO%audit_events%'
            ) AS blocked`;
          if (row.blocked) break;
          if (Date.now() > deadline) assert.fail("Expected a decision audit insert to wait");
          await delay(10);
        }
        await withdraw(lock);
      }, { timeout: 10000 });
      return requests[0];
    };
    for (const action of ["accept", "reject"] as const) {
      const records = await db.decisionRecord.count({ where: { projectId } });
      try {
        const result = await interruptAudit(trial, action, lock =>
          lock.document.update({ where: { id: documentId }, data: { archivedAt: new Date() } }));
        const state = await persisted(trial);
        console.log("Late source withdrawal", action, result.status, result.code, state.status,
          "audits", (await audits(trial)).length, "revisions", await db.liveDocSectionRevision.count({ where: { proposalId: trial } }),
          "projection", !!await projection(trial));
        assert.equal(result.status, 409);
        assert.equal(result.code, "source_access_changed");
        await unchanged(trial);
        assert.equal(await db.decisionRecord.count({ where: { projectId } }), records);
      } finally {
        await archive(null);
      }
    }
    console.log("PASS late source withdrawal rolled back both decisions, audit, revision, record and projection");

    const connector = await db.communicationConnector.create({ data: {
      projectId, provider: "manual_import", status: "connected", accountLabel: "Local fixture", createdBy: manager.id
    } });
    const channel = { connectorId: connector.id, projectId, provider: "manual_import" as const };
    const thread = await db.communicationThread.create({ data: {
      ...channel, providerThreadId: "review", participantsJson: []
    } });
    const message = await db.communicationMessage.create({ data: {
      ...channel, threadId: thread.id, providerMessageId: "review-confirmation", senderLabel: "Delegate",
      bodyText: "Three reviewers are required.", bodyHash: stableBodyHash("Three reviewers are required."), messageType: "user", sentAt: new Date()
    } });
    const classification = async (item: typeof message, summary: string, decisionStatement: string | null, other: string[] = []) =>
      db.messageInsight.create({ data: {
        ...channel, messageId: item.id, bodyHash: item.bodyHash, threadId: item.threadId,
        summary, confidence: 0.98, decisionStatement, shouldCreateProposal: true, shouldCreateDecision: !!decisionStatement,
        insightType: decisionStatement ? "decision" : "clarification", proposalType: decisionStatement ? "decision_change" : "clarification",
        evidenceJson: { __lineage: await sealLineage(db, projectId, manager.id, [
          { kind: "message", id: item.id }, { kind: "thread_subject", id: item.threadId },
          ...other.map(id => ({ kind: "message", id }))
        ]) }
      } });
    const reviewInsight = await classification(message, "Three reviewers are required.", null);
    const fromMessage = await engine.context.services.changeProposalService.create(projectId, manager.id, {
      title: "Communication evidence", summary: "Three reviewers are required.", proposalType: "clarification",
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id], communicationMessageIds: [message.id],
      externalEvidenceRefs: []
    });
    const sealed = readLineage((await persisted(fromMessage.id)).lineageJson);
    assert.ok(sealed?.some(ref => ref.kind === "message" && ref.hash === message.bodyHash));
    const linkedMarkers = await engine.app.inject({ method: "GET", url: path + "/live-doc/change-markers", headers: manager.headers });
    assert.equal(linkedMarkers.statusCode, 200);
    assert.ok(linkedMarkers.body.includes(message.bodyText) && linkedMarkers.body.includes(message.id));
    // Real communication-generated proposals contain the whole source thread.
    // Extend this manually imported fixture with the same server-side seal.
    const threadSeal = await sealLineage(db, projectId, manager.id, [
      ...fromMessage.links.map(link => ({ kind: link.linkType, id: link.linkRefId })),
      { kind: "thread", id: thread.id }, { kind: "message_insight", id: reviewInsight.id }
    ]);
    await db.$transaction([
      db.specChangeLink.create({ data: {
        specChangeProposalId: fromMessage.id, projectId, linkType: "thread", linkRefId: thread.id, relationship: "source"
      } }),
      db.specChangeProposal.update({ where: { id: fromMessage.id }, data: { lineageJson: { __lineage: threadSeal } } })
    ]);
    const [withdrawn] = await contend(fromMessage.id, () => [decide(fromMessage.id, manager, "accept")], () =>
      db.communicationConnector.update({ where: { id: connector.id }, data: { status: "revoked" } }));
    assert.equal(withdrawn.code, "source_access_changed");
    await unchanged(fromMessage.id);
    await db.communicationConnector.update({ where: { id: connector.id }, data: { status: "connected" } });
    const [deleted] = await contend(fromMessage.id, () => [decide(fromMessage.id, manager, "accept")], () =>
      db.communicationMessage.update({ where: { id: message.id }, data: { isDeletedByProvider: true } }));
    assert.equal(deleted.code, "source_access_changed");
    await unchanged(fromMessage.id);
    await db.communicationMessage.update({ where: { id: message.id }, data: { isDeletedByProvider: false } });
    const [edited] = await contend(fromMessage.id, () => [decide(fromMessage.id, manager, "accept")], () =>
      db.communicationMessage.update({ where: { id: message.id }, data: { bodyHash: "different-message" } }));
    assert.equal(edited.code, "source_access_changed");
    await unchanged(fromMessage.id);
    await db.communicationMessage.update({ where: { id: message.id }, data: { bodyHash: message.bodyHash } });
    assert.equal((await decide(fromMessage.id, manager, "accept")).status, 200);
    console.log("PASS revoked connector and deleted message blocked linked decisions, restored evidence permitted one");

    const systemInput = {
      title: "Editable review", summary: "Initial wording", proposalType: "clarification" as const,
      affectedDocumentSectionIds: [section.id], affectedBrainNodeIds: [node.id],
      communicationMessageIds: [message.id], externalEvidenceRefs: []
    };
    const changes = engine.context.services.changeProposalService;
    const system = await changes.createOrUpdateSystemProposal(projectId, delegated.id, systemInput);
    const oldSeal = readLineage((await persisted(system.id)).lineageJson);
    assert.ok(oldSeal?.some(ref => ref.kind === "message" && ref.hash === message.bodyHash));
    await db.communicationMessage.update({ where: { id: message.id }, data: { bodyHash: "new-revision" } });
    await assert.rejects(changes.get(projectId, system.id, manager.id), { code: "source_access_changed" });
    const refreshed = await changes.createOrUpdateSystemProposal(projectId, delegated.id, {
      ...systemInput, existingProposalId: system.id, summary: "Revised draft"
    });
    assert.equal(refreshed.id, system.id);
    const newSeal = readLineage((await persisted(system.id)).lineageJson);
    assert.ok(newSeal?.some(ref => ref.kind === "message" && ref.hash === "new-revision"));
    await db.communicationMessage.update({ where: { id: message.id }, data: { bodyHash: message.bodyHash } });
    await assert.rejects(changes.get(projectId, system.id, manager.id), { code: "source_access_changed" });
    console.log("PASS a system proposal refresh replaced stale source pins");

    const rollback = (await proposal("Rollback")).id;
    for (const [table, predicate] of [
      ["audit_events", "NEW.event_type='change_proposal_accepted'"],
      ["desktop_jobs", "NEW.name='apply_accepted_change'"]
    ]) {
      // Fixture-owned failure injection. No production exceptions or network calls.
      sql(`CREATE FUNCTION fail_decision_write() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic decision failure'; END $$;
           CREATE TRIGGER fail_decision_write BEFORE INSERT ON ${table}
           FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION fail_decision_write();`);
      try {
        assert.equal((await decide(rollback, manager, "accept")).status, 500);
        await unchanged(rollback);
        assert.equal(await db.decisionRecord.count({ where: { projectId } }), 0);
      } finally {
        sql(`DROP TRIGGER fail_decision_write ON ${table}; DROP FUNCTION fail_decision_write();`);
      }
      console.log("PASS no partial decision after synthetic failure in", table);
    }

    const stale = await proposal("Concurrent edit");
    const [editedProposal] = await contend(stale.id, () => [decide(stale.id, manager, "accept")], lock =>
      lock.specChangeProposal.update({ where: { id: stale.id }, data: { summary: "Changed while the reviewer waited" } }));
    assert.equal(editedProposal.code, "proposal_state_changed");
    assert.equal((await persisted(stale.id)).summary, "Changed while the reviewer waited");
    await unchanged(stale.id);
    console.log("PASS an intervening content edit invalidated the waiting decision");

    for (const action of ["accept", "reject"] as const) {
      for (const field of ["summary", "newUnderstandingJson", "externalEvidenceRefsJson", "link"] as const) {
        const before = await proposal("Same clock " + action + " " + field);
        const [result] = await contend(before.id, () => [decide(before.id, manager, action)], async lock => {
          if (field === "link") {
            const changed = await lock.specChangeLink.updateMany({
              where: { specChangeProposalId: before.id, linkType: "document_section" }, data: { relationship: "evidence" }
            });
            assert.equal(changed.count, 1);
          } else {
            await lock.specChangeProposal.update({ where: { id: before.id }, data: {
              ...(field === "summary" ? { summary: "A different commitment" } :
                field === "newUnderstandingJson" ? { newUnderstandingJson: { text: "Replacement" } } :
                  { externalEvidenceRefsJson: ["different-evidence"] }),
              updatedAt: before.updatedAt
            } });
          }
        });
        assert.equal(result.status, 409);
        assert.equal(result.code, "proposal_state_changed");
        assert.deepEqual((await persisted(before.id)).updatedAt, before.updatedAt);
        await unchanged(before.id);
      }
      console.log("PASS same-timestamp summary, input, external evidence and link changes blocked", action);
    }

    const scopedInsight = async (suffix: string, parents: string[]) => {
      const scopedThread = await db.communicationThread.create({ data: {
        ...channel, providerThreadId: "only-" + suffix, participantsJson: []
      } });
      const item = await db.communicationMessage.create({ data: {
        ...channel, threadId: scopedThread.id, providerMessageId: "only-" + suffix, senderLabel: "Manager",
        bodyText: "Private candidate " + suffix, bodyHash: stableBodyHash("Private candidate " + suffix), messageType: "user", sentAt: new Date()
      } });
      return classification(item, "Pilot review and decision about the weekly reporting requirement", item.bodyText, parents);
    };
    const convert = async (insight: typeof reviewInsight) =>
      engine.context.services.communicationsService.proposals.createProposalFromMessageInsight(projectId, insight.id, manager.id, {
        insight, messageId: insight.messageId,
        validatedRefs: { documentSectionIds: [section.id], brainNodeIds: [node.id] }
      });
    const origin = await scopedInsight("A", [message.id]);
    const other = await scopedInsight("B", []);
    await db.messageInsight.update({ where: { id: other.id }, data: {
      decisionStatement: "Reclassified before conversion", updatedAt: other.updatedAt
    } });
    await assert.rejects(convert(other), { code: "source_access_changed" });
    assert.equal(await db.decisionRecord.count({ where: { projectId } }), 0);
    assert.equal(await db.specChangeProposal.count({ where: { projectId, title: other.summary } }), 0);
    await db.messageInsight.update({ where: { id: other.id }, data: {
      decisionStatement: other.decisionStatement, updatedAt: other.updatedAt
    } });
    console.log("PASS stale classification rolled back candidate and proposal creation at an identical timestamp");
    const firstConversion = await convert(origin);
    const secondConversion = await convert(other);
    const a = firstConversion.proposalId, b = secondConversion.proposalId;
    const da = firstConversion.decisionId, dbId = secondConversion.decisionId;
    assert.ok(da && dbId && da !== dbId && a !== b);
    assert.deepEqual(await convert(origin), { ...firstConversion, deduped: true });
    assert.equal((await changes.get(projectId, a, manager.id)).decisionRecord?.statement, "Private candidate A");
    assert.equal((await changes.get(projectId, b, manager.id)).decisionRecord?.statement, "Private candidate B");
    console.log("PASS identical summaries and affected links in separate threads produced separate candidates and exact replay");

    const original = await db.decisionRecord.findUniqueOrThrow({ where: { id: dbId } });
    for (const action of ["accept", "reject"] as const) {
      const outcomes: { status: number; code: string }[] = await contend(b, () => [decide(b, delegated, action)], tx =>
        tx.decisionRecord.update({ where: { id: dbId }, data: { statement: "Replacement", updatedAt: original.updatedAt } }));
      assert.equal(outcomes[0].code, "proposal_decision_changed");
      assert.equal((await audits(b)).length, 0);
      assert.equal((await persisted(b)).status, "needs_review");
      await db.decisionRecord.update({ where: { id: dbId }, data: { statement: original.statement, updatedAt: original.updatedAt } });
    }
    console.log("PASS a same-timestamp change to the pending statement blocked both acceptance and rejection");

    const bindB = async (id: string) => db.$transaction([
      db.specChangeProposal.update({ where: { id: b }, data: { decisionRecordId: id } }),
      db.messageInsight.update({ where: { id: other.id }, data: { generatedDecisionId: id } })
    ]);
    await bindB(da); // Reproduce the original fuzzy conversion on an existing installation.
    assert.equal((await changes.get(projectId, b, manager.id)).decisionRecord?.statement, "Private candidate A");
    const withdraw = (id: string, isDeletedByProvider: boolean) =>
      db.communicationMessage.update({ where: { id }, data: { isDeletedByProvider } });
    const lateOrigin = await interruptAudit(b, "accept", lock => lock.communicationMessage.update({
      where: { id: origin.messageId }, data: { isDeletedByProvider: true }
    }));
    assert.equal(lateOrigin.code, "source_access_changed");
    assert.equal((await persisted(b)).status, "needs_review");
    assert.equal((await db.decisionRecord.findUniqueOrThrow({ where: { id: da } })).status, "open");
    assert.equal((await audits(b)).length, 0);
    assert.equal(await db.liveDocSectionRevision.count({ where: { proposalId: b } }), 0);
    assert.equal(await projection(b), null);
    await withdraw(origin.messageId, false);
    console.log("PASS shared candidate promotion rolled back when another origin was withdrawn during the audit");
    const [shared] = await contend(b, () => [decide(b, manager, "accept")], () => withdraw(origin.messageId, true));
    assert.equal(shared.code, "source_access_changed");
    assert.deepEqual(await authorizeLineage(db, projectId, manager.id, [
      [{ kind: "message", id: other.messageId }], [{ kind: "change_proposal", id: b }]
    ]), [true, false]);
    await assert.rejects(changes.get(projectId, b, manager.id), { code: "source_access_changed" });
    const remaining = await changes.list(projectId, manager.id);
    assert.ok(!remaining.some(row => row.id === a || row.id === b));
    assert.ok(!JSON.stringify(remaining).includes("Private candidate A"));
    assert.equal((await decide(b, manager, "reject")).code, "source_access_changed");
    assert.equal((await audits(b)).length, 0);
    assert.equal(await projection(b), null);
    assert.equal((await db.decisionRecord.findUniqueOrThrow({ where: { id: da } })).status, "open");
    const dashboards = engine.context.services.dashboardService;
    const currentViews = await Promise.all([
      dashboards.getGeneralDashboard({ actorUserId: manager.id, orgId: org.id, forceRefresh: true }),
      dashboards.getProjectDashboard(projectId, manager.id, { forceRefresh: true })
    ]);
    for (const view of currentViews) {
      const text = JSON.stringify(view);
      const locate = (data: unknown, path: string): void => {
        if (data && typeof data === "object") {
          for (const [k,v] of Object.entries(data)) locate(v, path+"."+k);
        } else if (typeof data === "string") {
          for (const [key,value] of Object.entries({ a, b, da, phrase: "Private candidate A" })) {
            if (data.includes(value)) console.log("Unexpected dashboard reference", key, path);
          }
        }
      };
      locate(view, "view");
      assert.ok(!text.includes("Private candidate A") && !text.includes(da) && !text.includes(a) && !text.includes(b),
        "A withdrawn decision or proposal was rendered by a dashboard");
    }
    console.log("PASS both dashboards withheld a decision and linked proposals after withdrawal");
    await (await import("./mission-dashboard-postgres.js")).verifyDashboardDelivery(db, engine, sql);
    await bindB(dbId);
    assert.equal((await changes.get(projectId, b, manager.id)).decisionRecord?.statement, "Private candidate B");
    await withdraw(origin.messageId, false);
    console.log("PASS a shared candidate lost read and decision access when the originating message was withdrawn");

    const aSeal = (await persisted(a)).lineageJson;
    assert.ok(aSeal && readLineage(aSeal)?.some(pin => pin.kind === "message" && pin.id === message.id));
    assert.equal(await db.specChangeLink.count({ where: { specChangeProposalId: a, linkRefId: message.id } }), 0);
    await db.specChangeProposal.update({ where: { id: a }, data: { lineageJson: Prisma.DbNull } });
    await withdraw(message.id, true);
    await assert.rejects(changes.get(projectId, a, manager.id), { code: "source_access_changed" });
    assert.equal((await decide(a, manager, "accept")).code, "source_access_changed");
    await withdraw(message.id, false);
    await db.communicationMessage.update({ where: { id: origin.messageId }, data: { bodyHash: "edited" } });
    assert.equal((await decide(a, manager, "reject")).code, "source_access_changed");
    await db.communicationMessage.update({ where: { id: origin.messageId }, data: { bodyHash: origin.bodyHash } });
    await assert.rejects(changes.get(projectId, a, manager.id), { code: "source_access_changed" });
    await db.specChangeProposal.update({ where: { id: a }, data: { lineageJson: aSeal } });
    assert.equal((await changes.get(projectId, a, manager.id)).status, "needs_review");
    console.log("PASS legacy generated rows withheld after unlinked input withdrawal or a linked message edit");

    assert.equal((await decide(b, delegated, "accept")).status, 200);
    const approvedDecision = await db.decisionRecord.findUniqueOrThrow({ where: { id: dbId } });
    assert.equal(approvedDecision.statement, "Private candidate B");
    assert.equal(approvedDecision.acceptedBy, delegated.id);
    const approvedSeal = await sealLineage(db, projectId, manager.id, [{ kind: "change_proposal", id: b }]);
    assert.ok(approvedSeal.refs.some(pin => pin.kind === "decision_record" && pin.id === dbId && pin.hash));
    assert.ok(!approvedSeal.refs.some(pin => pin.kind === "proposal_decision"));
    const bSeal = (await persisted(b)).lineageJson;
    assert.ok(bSeal);
    await db.specChangeProposal.update({ where: { id: b }, data: { lineageJson: Prisma.DbNull } });
    await withdraw(other.messageId, true);
    assert.deepEqual(await authorizeLineage(db, projectId, manager.id, [
      [{ kind: "change_proposal", id: b }], [{ kind: "decision_record", id: dbId }]
    ]), [false, true]);
    assert.deepEqual(await db.decisionRecord.findUniqueOrThrow({ where: { id: dbId } }), approvedDecision);
    await withdraw(other.messageId, false);
    await db.specChangeProposal.update({ where: { id: b }, data: { lineageJson: bSeal } });
    console.log("PASS prior approval remained independently readable without inheriting access to its underlying proposal");

    const conflicting = (await proposal("Conflict")).id;
    const results = await contend(conflicting, () => [
      decide(conflicting, manager, "accept"), decide(conflicting, delegated, "reject")
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const winner = results.find(r => r.status === 200)!;
    const status = winner.action === "accept" ? "accepted" : "rejected";
    assert.equal((await persisted(conflicting)).status, status);
    const conflictEvents = await audits(conflicting);
    assert.equal(conflictEvents.length, 1);
    assert.equal(conflictEvents[0].actorUserId, winner.actor);
    assert.equal(conflictEvents[0].eventType, "change_proposal_" + status);
    assert.equal(!!(await projection(conflicting)), status === "accepted");
    console.log("PASS simultaneous opposing decisions produced a single matching winner and audit");

    const rejected = (await proposal("Reconsider")).id;
    assert.equal((await decide(rejected, delegated, "reject")).status, 200);
    assert.equal((await decide(rejected, manager, "reject")).status, 200);
    assert.equal((await audits(rejected)).length, 1);
    assert.equal(await projection(rejected), null);
    assert.equal((await decide(rejected, manager, "accept")).status, 200);
    assert.equal((await persisted(rejected)).acceptedBy, manager.id);
    assert.deepEqual((await audits(rejected)).map(a => a.eventType).sort(),
      ["change_proposal_accepted", "change_proposal_rejected"]);
    assert.equal((await decide(rejected, delegated, "reject")).status, 409);
    console.log("PASS duplicate rejection, explicit re-approval, immutable acceptance");

    const duplicate = (await proposal("Duplicate")).id;
    const double = await contend(duplicate, () => [
      decide(duplicate, manager, "accept"), decide(duplicate, delegated, "accept")
    ]);
    assert.deepEqual(double.map(r => r.status).sort(), [200, 409]);
    const first = await persisted(duplicate);
    assert.equal(first.acceptedBy, double.find(r => r.status === 200)!.actor);
    const recorded = await db.decisionRecord.findUniqueOrThrow({ where: { id: first.decisionRecordId! } });
    assert.equal(recorded.acceptedBy, first.acceptedBy);
    assert.deepEqual(recorded.acceptedAt, first.acceptedAt);
    assert.equal((await decide(duplicate, delegated, "accept")).status, 200);
    assert.equal((await projection(duplicate))?.status, "queued");
    const checkExactlyOnce = async () => {
      const events = await audits(duplicate);
      assert.equal(events.length, 1);
      assert.equal(events[0].actorUserId, first.acceptedBy);
      assert.equal(await db.decisionRecord.count({ where: { projectId, title: "Duplicate" } }), 1);
      assert.equal(await db.liveDocSectionRevision.count({ where: { proposalId: duplicate } }), 1);
      const row = await persisted(duplicate);
      assert.equal(row.acceptedBy, first.acceptedBy);
      assert.deepEqual(row.acceptedAt, first.acceptedAt);
      assert.equal(row.decisionRecordId, first.decisionRecordId);
    };
    await checkExactlyOnce();
    console.log("PASS double approval and replay retained one actor, decision, revision and audit");

    // Claim for real, then close the local engine without executing this job.
    // Give our target priority over unrelated pending dashboard refreshes.
    const interrupted = (await projection(duplicate))!;
    await db.desktopJob.update({ where: { id: interrupted.id }, data: { availableAt: new Date(0) } });
    const claim = await new PostgresJobDispatcher(engine.context.prisma, 100).claim();
    assert.equal(claim?.id, interrupted.id);
    await engine.close();
    await delay(120);
    engine = await createLocalEngine(options);
    await drain();
    assert.equal((await projection(duplicate))?.failureCode, "worker_lease_expired");
    const ledger = () => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: jobKeys.applyAcceptedChange(duplicate) } });
    assert.equal((await ledger()).status, "failed");
    assert.equal((await persisted(duplicate)).acceptedBrainVersionId, null);
    assert.equal((await decide(duplicate, delegated, "accept")).status, 200);
    assert.equal((await projection(duplicate))?.status, "queued");
    assert.equal((await ledger()).status, "pending");
    assert.equal((await decide(duplicate, manager, "accept")).status, 200);
    const retry = (await projection(duplicate))!;
    assert.equal(retry.id, interrupted.id);
    assert.equal(retry.attempts, 1);
    // The synchronous approval rebuild is owned by apply_accepted_change.
    // Neither rollback nor replay may claim independent source-stage jobs.
    const sourceReceipts = () => db.jobRun.findMany({
      where: { jobType: { in: [JobNames.generateBrainGraph, JobNames.generateProductBrain, JobNames.generateLiveDoc] },
        payloadJson: { path: ["projectId"], equals: projectId },
        NOT: { idempotencyKey: { endsWith: ":accepted_change_applied" } } },
      orderBy: { id: "asc" }
    });
    const independent = await sourceReceipts();
    assert.ok(independent.some(row => row.jobType === JobNames.generateBrainGraph));
    assert.ok(independent.some(row => row.jobType === JobNames.generateProductBrain));
    // Interrupt the worker after all handler effects but before acknowledgement.
    // Both effects and follow-on job creation must roll back with the failed ACK.
    sql(`CREATE FUNCTION fail_decision_ack() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic failure before acknowledgement'; END $$;
         CREATE TRIGGER fail_decision_ack BEFORE UPDATE ON desktop_jobs
         FOR EACH ROW WHEN (NEW.name='apply_accepted_change' AND NEW.status='completed')
         EXECUTE FUNCTION fail_decision_ack();`);
    try {
      await delay(Math.max(0, retry.availableAt.getTime() - Date.now()) + 40);
      await drain();
      const failed = (await projection(duplicate))!;
      assert.equal(failed.status, "failed");
      assert.equal(failed.attempts, 2);
      assert.equal(failed.failureCode, "P2010_P0001", "Failure must come from the synthetic PostgreSQL trigger");
      assert.equal((await ledger()).status, "failed");
      assert.equal((await persisted(duplicate)).acceptedBrainVersionId, null);
      assert.equal(await db.desktopJob.count({ where: {
        name: JobNames.generateLiveDoc, payload: { path: ["proposalId"], equals: duplicate }
      } }), 0);
      await checkExactlyOnce();
      assert.deepEqual(await sourceReceipts(), independent);
    } finally {
      sql("DROP TRIGGER fail_decision_ack ON desktop_jobs; DROP FUNCTION fail_decision_ack();");
    }
    console.log("PASS interrupted acknowledgement rolled back handler effects and downstream dispatch");
    assert.equal((await decide(duplicate, manager, "accept")).status, 200);
    const finalRetry = (await projection(duplicate))!;
    await delay(Math.max(0, finalRetry.availableAt.getTime() - Date.now()) + 40);
    await drain();
    const job = (await projection(duplicate))!;
    assert.equal(job.status, "completed", job.failureCode ?? "projection did not finish");
    assert.equal(job.attempts, 3);
    assert.equal((await ledger()).status, "completed");
    assert.equal((await ledger()).attemptCount, 3);
    const version = (await persisted(duplicate)).acceptedBrainVersionId;
    assert.ok(version);
    assert.equal((await decide(duplicate, manager, "accept")).status, 200);
    const versionsBefore = await db.artifactVersion.count({ where: { projectId } });
    const applied = await engine.context.services.changeProposalService.applyAcceptedProposal(projectId, duplicate);
    assert.equal(applied.id, version);
    assert.equal(await db.artifactVersion.count({ where: { projectId } }), versionsBefore);
    assert.equal((await projection(duplicate))?.attempts, 3);
    assert.equal(await db.desktopJob.count({ where: {
      name: JobNames.generateLiveDoc, payload: { path: ["proposalId"], equals: duplicate }, status: "completed"
    } }), 1);
    await checkExactlyOnce();
    assert.deepEqual(await sourceReceipts(), independent);
    console.log("PASS synchronous approval regeneration left graph, product and ordinary Live Doc receipts unchanged");
    console.log("PASS restart, expired lease, bounded explicit retry and replay retained one projection");
    assert.equal(await db.desktopJob.count({ where: { status: { in: ["failed", "running"] } } }), 0);
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: documentId } })).archivedAt, null);
    const service = engine.context.services.changeProposalService;
    assert.equal("lineageJson" in await service.get(projectId, duplicate, manager.id), false);
    assert.ok((await service.list(projectId, delegated.id)).some(row => row.id === duplicate));
    await archive(new Date());
    await assert.rejects(service.get(projectId, duplicate, manager.id), { code: "source_access_changed" });
    await assert.rejects(service.applyAcceptedProposal(projectId, duplicate), { code: "source_access_changed" });
    assert.ok(!(await service.list(projectId, delegated.id)).some(row => row.id === duplicate));
    assert.deepEqual(await db.decisionRecord.findUniqueOrThrow({ where: { id: recorded.id } }), recorded);
    await archive(null);
    assert.equal((await service.get(projectId, duplicate, manager.id)).status, "accepted");
    console.log("PASS withdrawal restricted proposal reads while retaining the independent historical decision");

    const linked = (await proposal("Linked decision")).id;
    await db.specChangeProposal.update({ where: { id: linked }, data: { decisionRecordId: recorded.id } });
    const differentActor = first.acceptedBy === manager.id ? delegated : manager;
    assert.equal((await decide(linked, differentActor, "accept")).status, 200);
    assert.equal((await persisted(linked)).acceptedBy, differentActor.id);
    assert.deepEqual(await db.decisionRecord.findUniqueOrThrow({ where: { id: recorded.id } }), recorded);
    console.log("PASS linked acceptance preserved the existing decision's original attribution");
    sql(`CREATE FUNCTION fail_live_doc_ack() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic failure after product publication'; END $$;
         CREATE TRIGGER fail_live_doc_ack BEFORE UPDATE ON desktop_jobs
         FOR EACH ROW WHEN (NEW.name='generate_live_doc' AND NEW.status='completed'
           AND NEW.payload->>'reason'='accepted_change_applied')
         EXECUTE FUNCTION fail_live_doc_ack();`);
    try {
      await drain();
    } finally {
      sql("DROP TRIGGER fail_live_doc_ack ON desktop_jobs; DROP FUNCTION fail_live_doc_ack();");
    }
    const published = (await persisted(linked)).acceptedBrainVersionId;
    assert.ok(published);
    const liveDoc = () => db.desktopJob.findFirstOrThrow({ where: {
      name: JobNames.generateLiveDoc, payload: { path: ["proposalId"], equals: linked }
    } });
    const abandonedLiveDoc = await liveDoc();
    assert.equal(abandonedLiveDoc.status, "failed");
    assert.equal(abandonedLiveDoc.failureCode, "P2010_P0001");
    // queue.fail and its SKIP LOCKED receipt reconciliation are separate.
    // A retry inside that window must not consume another worker attempt.
    const liveKey = abandonedLiveDoc.idempotencyKey;
    const liveReceipt = () => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey: liveKey } });
    const failedReceipt = await liveReceipt();
    assert.equal(failedReceipt.status, "failed");
    assert.equal(failedReceipt.attemptCount, abandonedLiveDoc.attempts);
    for (const mismatch of [
      { attemptCount: 0 },
      { payloadJson: { projectId, proposalId: duplicate } },
      { jobType: JobNames.applyAcceptedChange },
      { status: "pending" as const, attemptCount: 0 }
    ]) {
      await db.jobRun.update({ where: { id: failedReceipt.id }, data: mismatch });
      const drifted = await liveReceipt();
      const denied = await decide(linked, manager, "accept");
      assert.equal(denied.status, 409);
      assert.equal(denied.code, "proposal_projection_retry_unavailable");
      assert.deepEqual(await liveDoc(), abandonedLiveDoc);
      assert.deepEqual(await liveReceipt(), drifted);
      if ("status" in mismatch) {
        await drain();
        assert.equal((await liveReceipt()).status, "failed");
        assert.equal((await liveReceipt()).attemptCount, abandonedLiveDoc.attempts);
      } else {
        await db.jobRun.update({ where: { id: failedReceipt.id }, data: {
          attemptCount: failedReceipt.attemptCount, jobType: failedReceipt.jobType,
          payloadJson: abandonedLiveDoc.payload as Prisma.InputJsonValue
        } });
      }
    }
    console.log("PASS retry waited for the matching failed Live Doc receipt before rearming the original job");
    // A genuine version ID, ledger and approval do not prove that the
    // triggering change appears in the stored body. Keep the original seal.
    const storedProjection = await db.artifactVersion.findUniqueOrThrow({ where: { id: published } });
    const originalProjection = storedProjection.payloadJson as Prisma.JsonObject;
    const projectedChanges = originalProjection.recentAcceptedChanges as Prisma.JsonObject[];
    assert.ok(projectedChanges.some(change => change.proposalId === linked));
    await db.artifactVersion.update({ where: { id: published }, data: { payloadJson: {
      ...originalProjection, recentAcceptedChanges: projectedChanges.filter(change => change.proposalId !== linked)
    } } });
    try {
      const denied = await decide(linked, manager, "accept");
      assert.equal(denied.status, 409);
      assert.equal(denied.code, "proposal_projection_mismatch");
      await assert.rejects(service.applyAcceptedProposal(projectId, linked), { code: "proposal_projection_mismatch" });
      assert.equal((await liveDoc()).status, "failed");
      assert.equal((await liveDoc()).attempts, abandonedLiveDoc.attempts);
    } finally {
      await db.artifactVersion.update({ where: { id: published }, data: { payloadJson: originalProjection } });
    }
    console.log("PASS a genuine version pointer cannot acknowledge a Brain missing the triggering change");
    assert.equal((await decide(linked, manager, "accept")).status, 200);
    const resuming = await liveDoc();
    assert.equal(resuming.id, abandonedLiveDoc.id);
    assert.equal(resuming.status, "queued");
    await delay(Math.max(0, resuming.availableAt.getTime() - Date.now()) + 40);
    await drain();
    assert.equal((await liveDoc()).status, "completed");
    assert.equal((await liveDoc()).attempts, 2);
    assert.equal((await projection(linked))?.attempts, 1);
    assert.equal((await persisted(linked)).acceptedBrainVersionId, published);
    assert.equal((await audits(linked)).length, 1);
    console.log("PASS an interrupted Live Doc resumed without duplicating its completed product projection");

    for (const terminal of ["cancelled", "failed"] as const) {
      const id = (await proposal("Terminal " + terminal)).id;
      assert.equal((await decide(id, manager, "accept")).status, 200);
      const dead = (await projection(id))!;
      if (terminal === "cancelled") {
        assert.equal(await new PostgresJobDispatcher(engine.context.prisma).cancel(dead.id), true);
      } else {
        await db.desktopJob.update({ where: { id: dead.id }, data: {
          status: "failed", attempts: dead.maxAttempts, failureCode: "handler_failed"
        } });
      }
      const replay = await decide(id, delegated, "accept");
      assert.equal(replay.status, 409);
      assert.equal(replay.code, "proposal_projection_retry_unavailable");
      assert.equal((await projection(id))?.status, terminal);
      assert.equal((await audits(id)).length, 1);
    }
    console.log("PASS retries respected cancellation and exhausted attempt limits");

    // A real save produces a draft event, a proposal and a proposal-created
    // event. Only the current proposal should invite a decision.
    // Read the proposal, edit it before *starting* an action, and keep
    // updatedAt unchanged. The mutation-time row lock alone cannot catch it.
    const beforeReview = await proposal("Revision receipt");
    const readItem = async () => {
      const result = await engine.app.inject({ method: "GET", url: path + "/truth-inbox/proposal%3A" + beforeReview.id, headers: manager.headers });
      assert.equal(result.statusCode, 200);
      return result.json().data;
    };
    const displayed = await readItem();
    assert.equal(displayed.reviewDigest, beforeReview.reviewDigest);
    const receipt = { reviewedDigest: displayed.reviewDigest };
    const wording = "An updated requirement. " + "Review all text. ".repeat(45) + "End of version two.";
    await db.specChangeProposal.update({ where: { id: beforeReview.id },
      data: { updatedAt: beforeReview.updatedAt, newUnderstandingJson: { content: wording } } });
    for (const action of ["accept", "reject"]) {
      for (const suffix of ["/change-proposals/" + beforeReview.id + "/" + action,
        "/live-doc/review-items/" + beforeReview.id + "/" + action,
        "/truth-inbox/proposal%3A" + beforeReview.id + "/actions/" + action]) {
        for (const payload of [receipt, {}]) {
          const resp = await engine.app.inject({ method: "POST", url: path + suffix, headers: manager.headers, payload });
          assert.equal(resp.statusCode, 409, suffix + " requires a matching review");
          assert.equal(resp.json().error.code, "proposal_state_changed");
        }
      }
    }
    await unchanged(beforeReview.id);
    const reviewedAgain = await readItem();
    assert.notEqual(reviewedAgain.reviewDigest, displayed.reviewDigest);
    assert.ok(reviewedAgain.reviewWording.includes(wording));
    const confirmed = await engine.app.inject({ method: "POST", headers: manager.headers,
      url: path + "/truth-inbox/proposal%3A" + beforeReview.id + "/actions/reject",
      payload: { reviewedDigest: reviewedAgain.reviewDigest } });
    assert.equal(confirmed.statusCode, 200);
    console.log("PASS all six decision routes refused pre-submit revision drift and missing receipts, full text remained reviewable");
    const activeNode = await db.brainNode.findFirstOrThrow({ where: {
      projectId, artifactVersion: { artifactType: "brain_graph", status: "accepted" }
    } });
    const save = await engine.app.inject({ method: "PATCH", url: path + "/live-doc/sections/integrations",
      headers: manager.headers, payload: {
        content: "Pilot review " + activeNode.title + ". The launch workflow requires three reviewers."
      } });
    assert.equal(save.statusCode, 200, "Live Doc save must succeed before checking review priority");
    const reviewId = save.json().data.draft.linkedProposalId;
    assert.ok(reviewId, "The edited section must create a reviewable linked proposal");
    type Action = { id: string; proposalId: string; revisionEvent: string | null; status: string;
      isReviewAction: boolean; approvalRecorded: boolean; acceptedBy: string | null; acceptedAt: string | null };
    const recent = async () => {
      const response = await engine.app.inject({ method: "GET", url: path + "/recent-changes?limit=50", headers: manager.headers });
      assert.equal(response.statusCode, 200);
      return (response.json().data.items as Action[]).filter(row => row.proposalId === reviewId);
    };
    const pending = await recent();
    assert.deepEqual(pending.filter(row => row.isReviewAction).map(row => row.id), [reviewId]);
    const timeline = async (status: string) => {
      const response = await engine.app.inject({ method: "GET", headers: manager.headers,
        url: path + "/timeline?limit=100&status=" + status });
      assert.equal(response.statusCode, 200);
      return (response.json().data.items as TimelineEventDto[]).filter(event => event.proposalId === reviewId);
    };
    const created = await db.liveDocSectionRevision.findFirstOrThrow({ where: { proposalId: reviewId, eventType: "proposal_created" } });
    const createdMarker = "livedoc:" + created.id;
    assert.deepEqual((await timeline("needs_review")).map(event => event.reviewItemId), [reviewId]);
    assert.deepEqual((await timeline("info")).map(event => event.id), [createdMarker]);
    assert.deepEqual(await timeline("accepted"), []);
    assert.equal((await decide(reviewId, manager, "accept")).status, 200);
    const decided = await recent();
    assert.equal(decided.some(row => row.isReviewAction), false);
    for (const rows of [pending, decided]) {
      for (const name of ["draft_created", "proposal_created"]) {
        const event = rows.find(row => row.revisionEvent === name);
        assert.ok(event && event.status === "historical" && event.isReviewAction === false);
        assert.equal(event.approvalRecorded, false);
        assert.equal(event.acceptedBy, null);
        assert.equal(event.acceptedAt, null);
      }
    }
    const approved = decided.filter(row => row.approvalRecorded);
    assert.equal(approved.length, 2);
    assert.ok(approved.some(row => row.id === reviewId));
    assert.ok(approved.some(row => row.revisionEvent === "proposal_accepted"));
    assert.ok(approved.every(row => row.status === "accepted" && row.acceptedBy === "manager" && row.acceptedAt));
    console.log("PASS a saved Live Doc created one review action and retained its history after acceptance");
    const reviewed = await persisted(reviewId);
    assert(reviewed.acceptedAt && reviewed.acceptedBy === manager.id);
    const attribution = { acceptedAt: reviewed.acceptedAt, acceptedBy: reviewed.acceptedBy, updatedAt: reviewed.updatedAt };
    assert.deepEqual(await timeline("pending"), []);
    assert.deepEqual((await timeline("informational")).map(event => event.id), [createdMarker]);
    const approval = await timeline("accepted");
    assert.equal(approval.length, 1);
    assert.equal(approval[0].acceptedBy?.userId, manager.id);
    assert.equal(approval[0].acceptedAt, reviewed.acceptedAt.toISOString());
    assert.equal(approval[0].reviewItemId, null);
    for (const missing of ["acceptedAt", "acceptedBy"] as const) {
      await db.specChangeProposal.update({ where: { id: reviewId }, data: { ...attribution, [missing]: null } });
      try {
        assert.deepEqual(await timeline("accepted"), []);
        assert.deepEqual(await timeline("needs_review"), []);
        const all = await timeline("all");
        assert(all.some(event => event.id === createdMarker));
        assert(all.every(event => event.type !== "approval" && !event.acceptedBy && !event.acceptedAt && !event.reviewItemId));
      } finally {
        await db.specChangeProposal.update({ where: { id: reviewId }, data: attribution });
      }
    }
    assert.equal((await timeline("accepted")).length, 1);
    console.log("PASS timeline history and filters require actual approval attribution and only current review actions");

    await drain();
    const departed = (await proposal("Approved before departure")).id;
    assert.equal((await decide(departed, delegated, "accept")).status, 200);
    await active(false);
    sql(`CREATE FUNCTION fail_departure_ack() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic failure after reviewer departure'; END $$;
         CREATE TRIGGER fail_departure_ack BEFORE UPDATE ON desktop_jobs
         FOR EACH ROW WHEN (NEW.name='apply_accepted_change' AND NEW.status='completed'
           AND NEW.payload->>'proposalId'='${departed}')
         EXECUTE FUNCTION fail_departure_ack();`);
    try { await drain(); } finally {
      sql("DROP TRIGGER fail_departure_ack ON desktop_jobs; DROP FUNCTION fail_departure_ack();");
    }
    assert.equal((await projection(departed))?.failureCode, "P2010_P0001");
    assert.equal((await decide(departed, delegated, "accept")).status, 403);
    assert.equal((await decide(departed, manager, "accept")).status, 200);
    const queued = (await projection(departed))!;
    await delay(Math.max(0, queued.availableAt.getTime() - Date.now()) + 40);
    await drain();
    assert.equal((await projection(departed))?.status, "completed");
    const complete = await persisted(departed);
    assert.equal(complete.acceptedBy, delegated.id);
    assert.equal((await audits(departed))[0].actorUserId, delegated.id);
    assert.equal((await db.decisionRecord.findUniqueOrThrow({ where: { id: complete.decisionRecordId! } })).acceptedBy, delegated.id);
    assert.equal((await db.artifactVersion.findUniqueOrThrow({ where: { id: complete.acceptedBrainVersionId! } })).createdBy, null);
    assert.equal(await db.desktopJob.count({ where: {
      name: JobNames.generateLiveDoc, payload: { path: ["proposalId"], equals: departed }, status: "completed"
    } }), 1);
    await active(true);
    console.log("PASS manager retry after approver departure projected current evidence without transferring approval credit");

    const edit = async (key: string, actor: typeof manager, content: string, comment?: string) => {
      const res = await engine.app.inject({ method: "PATCH", headers: actor.headers,
        url: path + "/live-doc/sections/" + encodeURIComponent(key), payload: { content, comment } });
      return { status: res.statusCode, code: res.json().error?.code, proposalId: res.json().data?.linkedProposal?.id as string | undefined };
    };
    const draftFor = (key: string) => db.liveDocSectionDraft.findUniqueOrThrow({
      where: { projectId_sectionKey: { projectId, sectionKey: key } }
    });
    const liveDecisionText = "Pilot review " + activeNode.title + ". The launch workflow requires exactly four reviewers.";
    const liveDecision = await edit("accepted-decisions", manager, liveDecisionText);
    assert(liveDecision.proposalId, liveDecision.code);
    assert.equal((await decide(liveDecision.proposalId, manager, "accept")).status, 200);
    const linkedLive = await persisted(liveDecision.proposalId);
    assert(linkedLive.decisionRecordId && linkedLive.proposalType === "decision_change");
    assert.equal((await db.decisionRecord.findUniqueOrThrow({ where: { id: linkedLive.decisionRecordId } })).statement, liveDecisionText);
    assert.equal((await db.liveDocSectionRevision.findFirstOrThrow({
      where: { projectId, proposalId: linkedLive.id, eventType: "proposal_accepted" }
    })).nextContent, liveDecisionText);
    console.log("PASS approved Live Doc wording survived in both decision and revision records");
    const oldText = "Original Confidential SABLE715. Pilot review " + activeNode.title + ". The launch workflow requires three reviewers.";
    const firstEdit = await edit("overview", manager, oldText, "Private comment SABLE715");
    assert.ok(firstEdit.proposalId, firstEdit.code);
    const secondEdit = await edit("overview", manager, oldText + " Updated SABLE716.");
    assert.equal(secondEdit.status, 200, secondEdit.code);
    assert.equal(secondEdit.proposalId, firstEdit.proposalId);
    const previous = await db.liveDocSectionRevision.findFirstOrThrow({
      where: { projectId, sectionKey: "overview", eventType: "draft_updated", proposalId: firstEdit.proposalId }
    });
    assert.equal(previous.previousContent, oldText);
    assert.ok(readLineage(previous.lineageJson)?.some(pin => pin.kind === "document_version" && pin.id === documentVersionId));
    console.log("PASS consecutive readable generated edits retained the prior text and its independent source revision");

    await archive(new Date());
    const next = await engine.app.inject({ method: "POST", url: path + "/documents/upload", headers: manager.headers,
      payload: { kind: "prd", title: "Fresh handoff", visibility: "internal",
        pastedText: "# Handoff plan\n\nThe violet handoff workflow requires six auditors on a rotating schedule." +
          "\n\n# Handoff archive\n\nThe violet handoff archive must retain its original eight-year schedule." } });
    assert.equal(next.statusCode, 200);
    await drain();
    const latest = next.json().data;
    const [nextSection, neighbor] = await db.documentSection.findMany({
      where: { projectId, documentVersionId: latest.documentVersionId }, orderBy: { orderIndex: "asc" }
    });
    assert.ok(nextSection && neighbor && neighbor.normalizedText.includes("eight-year"));
    const latestNode = await db.brainNode.findFirstOrThrow({ where: {
      projectId, artifactVersion: { artifactType: "brain_graph", status: "accepted" }
    } });
    assert.notEqual(latestNode.artifactVersionId, activeNode.artifactVersionId);
    const successor = await makeActor("successor", "manager");
    await db.projectMember.create({ data: { projectId, userId: successor.id, projectRole: "manager" } });
    const handoff = "The violet handoff protocol requires six auditors. " + latestNode.title;
    const live = engine.context.services.liveDocService;
    const beforeBlockedSave = await draftFor("overview");
    const blockedSave = await edit("overview", successor, handoff);
    assert.equal(blockedSave.code, "live_doc_source_refresh_required");
    assert.deepEqual(await draftFor("overview"), beforeBlockedSave);
    // Wait on real PostgreSQL row/table locks, never wall-clock guesses.
    const blockLiveWrite = async <T extends { status: number }>(
      target: "selection" | "save" | "comment", start: () => Promise<T>,
      interrupt: (tx: Prisma.TransactionClient) => Promise<unknown>
    ) => {
      const pending: Promise<T>[] = [];
      await db.$transaction(async lock => {
        if (target === "selection") {
          await lock.$queryRaw`SELECT id FROM project_live_doc_sources WHERE project_id=${projectId}::uuid FOR UPDATE`;
        } else if (target === "save") {
          await lock.$executeRaw`SELECT pg_advisory_xact_lock(357201)`;
        } else {
          await lock.$executeRaw`LOCK TABLE live_doc_comments IN SHARE MODE`;
        }
        const [{ blocker }] = await lock.$queryRaw<Array<{ blocker: number }>>`SELECT pg_backend_pid() AS blocker`;
        pending.push(start());
        const deadline = Date.now() + 3000;
        const pattern = target === "selection" ? "%project_live_doc_sources%" :
          target === "save" ? "%INSERT INTO%audit_events%" : "%INSERT INTO%live_doc_comments%";
        while (true) {
          const [wait] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE usename='decision_runtime' AND wait_event_type='Lock' AND query ILIKE ${pattern}
              AND ${blocker}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
          if (wait.waiting) break;
          if (Date.now() > deadline) assert.fail("Expected a blocked Live Doc " + target);
          await delay(10);
        }
        await interrupt(lock);
      }, { timeout: 10_000 });
      return pending[0];
    };
    const selectPrimary = async (actor: typeof manager) => {
      const res = await engine.app.inject({ method: "POST", url: path + "/live-doc/source", headers: actor.headers,
        payload: { documentId: latest.documentId } });
      return { status: res.statusCode, code: res.json().error?.code };
    };
    const selectionState = async () => ({
      source: await db.projectLiveDocSource.findUniqueOrThrow({ where: { projectId } }),
      events: await db.auditEvent.count({ where: { projectId, eventType: "live_doc_primary_source_set" } })
    });
    const selectionBefore = await selectionState();
    const revokeDelegate = (tx: Prisma.TransactionClient) =>
      tx.refreshToken.updateMany({ where: { userId: delegated.id, revokedAt: null }, data: { revokedAt: new Date() } });
    const renewDelegate = async () => {
      const token = await engine.context.services.authService.login({
        email: "delegate@example.invalid", password: secret, sessionMode: "bearer"
      });
      delegated.headers.authorization = "Bearer " + token.accessToken;
    };
    const selectAsDelegate = () => selectPrimary(delegated);
    assert.equal((await blockLiveWrite("selection", selectAsDelegate, revokeDelegate)).code, "session_revoked");
    assert.deepEqual(await selectionState(), selectionBefore);
    await renewDelegate();
    const deniedSelection = await blockLiveWrite("selection", selectAsDelegate, tx =>
      tx.projectMember.update({ where: { id: projectMember.id }, data: { isActive: false } }));
    assert.equal(deniedSelection.status, 403);
    assert.deepEqual(await selectionState(), selectionBefore);
    await active(true);
    const withdrawnSelection = await blockLiveWrite("selection", selectAsDelegate, tx =>
      tx.document.update({ where: { id: latest.documentId }, data: { archivedAt: new Date() } }));
    assert.equal(withdrawnSelection.code, "live_doc_source_refresh_required");
    assert.deepEqual(await selectionState(), selectionBefore);
    await db.document.update({ where: { id: latest.documentId }, data: { archivedAt: null } });
    sql(`CREATE FUNCTION fail_source_audit() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic final audit failure'; END $$;
         CREATE TRIGGER fail_source_audit BEFORE INSERT ON audit_events FOR EACH ROW
           WHEN (NEW.event_type='live_doc_primary_source_set') EXECUTE FUNCTION fail_source_audit();`);
    try {
      assert.equal((await selectAsDelegate()).status, 500);
    } finally {
      sql("DROP TRIGGER fail_source_audit ON audit_events; DROP FUNCTION fail_source_audit();");
    }
    assert.deepEqual(await selectionState(), selectionBefore);
    assert.equal((await selectAsDelegate()).status, 200);
    const selected = await selectionState();
    assert.equal(selected.source.documentVersionId, latest.documentVersionId);
    assert.equal(selected.source.setByUserId, delegated.id);
    assert.equal(selected.events, selectionBefore.events + 1);
    console.log("PASS Live Doc primary selection and audit rolled back after logout, grant loss, archival or audit failure");
    await live.setPrimarySource(projectId, manager.id, latest.documentId);
    console.log("PASS a stale selected primary source refused an edit before any draft write");
    const fresh = await edit("overview", successor, handoff);
    assert.equal(fresh.status, 200, fresh.code);
    assert.ok(fresh.proposalId && fresh.proposalId !== firstEdit.proposalId);
    const clean = await db.liveDocSectionRevision.findFirstOrThrow({
      where: { projectId, sectionKey: "overview", eventType: "draft_updated", proposalId: fresh.proposalId }
    });
    assert.equal(clean.previousContent, null);
    assert.equal(clean.nextContent, handoff);
    const history = await live.getSectionHistory(projectId, "overview", successor.id);
    assert.ok(history.revisions.some(row => row.revisionId === clean.id));
    assert.ok(!history.revisions.some(row => row.revisionId === previous.id));
    for (const result of [history, await live.getCurrent(projectId, successor.id),
        await live.listComments(projectId, successor.id), await live.listChangeMarkers(projectId, successor.id)]) {
      assert.doesNotMatch(JSON.stringify(result), /SABLE71[56]|__lineage/);
    }
    console.log("PASS new manager edited a rebuilt section without copying a withdrawn draft or revealing its old text");

    const sectionKey = "doc:" + nextSection.id;
    const saved = await edit(sectionKey, manager, handoff + " Initial review.");
    assert.ok(saved.proposalId, saved.code);
    const linkedId = saved.proposalId;
    const snapshot = async () => ({
      draft: await draftFor(sectionKey), proposal: await persisted(linkedId),
      links: await db.specChangeLink.findMany({ where: { specChangeProposalId: linkedId }, orderBy: { id: "asc" } }),
      revisions: await db.liveDocSectionRevision.count({ where: { projectId, sectionKey } }),
      comments: await db.liveDocComment.count({ where: { projectId, sectionKey } }),
      events: await db.auditEvent.count({ where: { projectId, entityId: { in: [linkedId, sectionKey] } } })
    });
    const baseline = await snapshot();
    sql(`CREATE FUNCTION fail_draft_note() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'synthetic final write failure'; END $$;
         CREATE TRIGGER fail_draft_note BEFORE INSERT ON live_doc_comments FOR EACH ROW
         EXECUTE FUNCTION fail_draft_note();`);
    try {
      const failed = await edit(sectionKey, manager, handoff + " interrupted", "Interrupted save");
      assert.equal(failed.status, 500, failed.code);
    } finally {
      sql("DROP TRIGGER fail_draft_note ON live_doc_comments; DROP FUNCTION fail_draft_note();");
    }
    assert.deepEqual(await snapshot(), baseline);
    console.log("PASS failed comment insert rolled back proposal contents, links, draft, revisions and audit together");

    // Block only the final section audit, after the proposal audit, revisions
    // and optional comment have already been inserted in this transaction.
    sql(`CREATE FUNCTION block_section_audit() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN PERFORM pg_advisory_xact_lock(357201); RETURN NEW; END $$;
         CREATE TRIGGER block_section_audit BEFORE INSERT ON audit_events FOR EACH ROW
           WHEN (NEW.event_type='live_doc_section_saved') EXECUTE FUNCTION block_section_audit();`);
    try {
      const staleSave = () => edit(sectionKey, delegated, handoff + " Late edit.", "Late note");
      assert.equal((await blockLiveWrite("save", staleSave, revokeDelegate)).code, "session_revoked");
      assert.deepEqual(await snapshot(), baseline);
      await renewDelegate();
      const withdrawn = await blockLiveWrite("save", staleSave, tx =>
        tx.document.update({ where: { id: latest.documentId }, data: { archivedAt: new Date() } }));
      assert.equal(withdrawn.code, "live_doc_source_refresh_required");
      assert.deepEqual(await snapshot(), baseline);
      await db.document.update({ where: { id: latest.documentId }, data: { archivedAt: null } });
    } finally {
      sql("DROP TRIGGER block_section_audit ON audit_events; DROP FUNCTION block_section_audit();");
    }
    const staleComment = await blockLiveWrite("comment", async () => {
      const res = await engine.app.inject({ method: "POST", headers: delegated.headers, url: path + "/live-doc/comments",
        payload: { sectionKey, draftId: baseline.draft.id, bodyText: "Late standalone note" } });
      return { status: res.statusCode, code: res.json().error?.code };
    }, revokeDelegate);
    assert.equal(staleComment.code, "session_revoked");
    assert.deepEqual(await snapshot(), baseline);
    await renewDelegate();
    console.log("PASS final Live Doc audit and comment waits respected logout and archive with no partial effects");

    const updates = await contend(linkedId, () => [
      edit(sectionKey, manager, handoff + " Manager edit."),
      edit(sectionKey, successor, handoff + " Successor edit.")
    ]);
    assert.deepEqual(updates.map(r => r.status).sort(), [200, 409]);
    const assertSameText = async (id: string) => {
      const proposal = await persisted(id);
      const draft = await draftFor(sectionKey);
      assert.equal(draft.linkedProposalId, id);
      assert.equal(draft.status, proposal.status);
      assert.equal(draft.proposedContent, (proposal.newUnderstandingJson as { content: string }).content);
      return draft;
    };
    const winnerDraft = await assertSameText(linkedId);
    assert.equal(winnerDraft.proposedContent, handoff + (updates[0].status === 200 ? " Manager edit." : " Successor edit."));
    assert.equal((await snapshot()).revisions, baseline.revisions + 1);
    console.log("PASS simultaneous Live Doc edits committed one matching proposal and draft");

    const conflict = await contend<{ status: number }>(linkedId, () => [
      edit(sectionKey, manager, handoff + " Concurrent change."), decide(linkedId, successor, "accept")
    ]);
    assert.deepEqual(conflict.map(r => r.status).sort(), [200, 409]);
    const afterRace = await assertSameText(linkedId);
    assert.equal(afterRace.proposedContent, conflict[0].status === 200 ? handoff + " Concurrent change." : winnerDraft.proposedContent);
    assert.equal(afterRace.status, conflict[1].status === 200 ? "accepted" : "needs_review");
    if (conflict[1].status !== 200) assert.equal((await decide(linkedId, successor, "accept")).status, 200);
    const acceptedDraft = await assertSameText(linkedId);
    assert.equal(acceptedDraft.status, "accepted");
    const acceptedRevision = await db.liveDocSectionRevision.findFirstOrThrow({
      where: { projectId, proposalId: linkedId, eventType: "proposal_accepted" }
    });
    assert.equal(acceptedRevision.nextContent, acceptedDraft.proposedContent);
    assert.equal(acceptedRevision.previousContent, acceptedDraft.baseContent);
    assert.equal(acceptedRevision.documentSectionId, nextSection.id);
    assert.equal(acceptedRevision.sourceDocumentVersionId, latest.documentVersionId);
    assert.equal((await audits(linkedId)).length, 1);
    console.log("PASS edit versus acceptance froze exactly the winning content and could not reset an accepted draft");

    const currentSections = async () => {
      const response = await engine.app.inject({ method: "GET", headers: manager.headers, url: path + "/live-doc/current" });
      assert.equal(response.statusCode, 200, response.json().error?.code);
      return response.json().data.sections as Array<{ id: string; content: string; currentText: string;
        hasCurrentTruthOverlay: boolean; overlayMarkers: Array<{ refId: string }> }>;
    };
    const checkHandoff = async (expectedText: string) => {
      const rows = await currentSections();
      assert.equal(rows.find(row => row.id === sectionKey)?.currentText, expectedText);
      const adjacent = rows.find(row => row.id === "doc:" + neighbor.id);
      assert.equal(adjacent?.currentText, neighbor.normalizedText);
      assert.equal(adjacent?.hasCurrentTruthOverlay, false);
      assert.ok(adjacent.overlayMarkers.some(marker => marker.refId === linkedId));
    };
    assert.ok((await snapshot()).links.some(link => link.linkRefId === neighbor.id));
    await checkHandoff(acceptedDraft.proposedContent);
    console.log("PASS directly approved PRD text left the other affected section intact with a linked marker");
    // Reproduce the exact preceding digest without replacing the real row's
    // sealed data after this isolated compatibility test.
    const legacyRow = await db.liveDocSectionRevision.findUniqueOrThrow({ where: { id: acceptedRevision.id } });
    const { id: revisionId, eventType, artifactVersionId, sourceDocumentVersionId, documentSectionId,
      draftId, proposalId: acceptedId, lineageJson: originalLineage } = legacyRow;
    const lineageJson = { __lineage: { v: 1, refs: readLineage(originalLineage)! } };
    const historical = { kind: "revision", id: revisionId, hash: lineageDigest({
      id: revisionId, eventType, sectionKey, artifactVersionId, sourceDocumentVersionId, documentSectionId,
      draftId, draft: { projectId, sectionKey }, proposalId: acceptedId, lineageJson
    }) };
    const witness = (await sealLineage(db, projectId, manager.id, [{ kind: "change_proposal", id: linkedId }]))
      .refs.find(p => p.kind === "change_proposal" && p.id === linkedId)!;
    assert.ok(originalLineage && witness?.hash);
    try {
      const stripped = await db.liveDocSectionRevision.update({ where: { id: revisionId }, data: { lineageJson } });
      const fresh = revisionRef(stripped);
      assert.deepEqual(await authorizeLineage(db, projectId, manager.id, [
        [historical], [historical, witness], [historical], [historical, { ...witness, hash: "mismatch" }],
        [fresh], [fresh, witness], [{ kind: "revision", id: revisionId }], [fresh]
      ]), [false, true, false, false, false, true, false, false]);
      const resealed = await sealLineage(db, projectId, manager.id, [historical, witness]);
      assert.ok(resealed.refs.some(pin => pin.kind === "revision" && pin.id === revisionId && pin.hash === fresh.hash));
      assert.ok(resealed.refs.some(pin => pin.kind === "change_proposal" && pin.id === linkedId && pin.hash === witness.hash));
      assert.deepEqual(await authorizeLineage(db, projectId, manager.id, [resealed.refs]), [true]);
      await db.liveDocSectionRevision.update({ where: { id: revisionId }, data: { previousContent: "Edited later" } });
      assert.deepEqual(await authorizeLineage(db, projectId, manager.id, [[historical, witness], resealed.refs]), [false, false]);
    } finally {
      await db.liveDocSectionRevision.update({ where: { id: revisionId },
        data: { lineageJson: originalLineage as Prisma.InputJsonObject, previousContent: legacyRow.previousContent } });
    }
    console.log("PASS legacy structured approval required its own exact proposal pin and both text fields");


    const reconsider = await edit(sectionKey, manager, handoff + " Reconsidered.");
    assert.ok(reconsider.proposalId && reconsider.proposalId !== linkedId);
    const reconsiderId = reconsider.proposalId;
    const expectedProposal = await persisted(reconsiderId);
    assert.equal((expectedProposal.oldUnderstandingJson as { content: string }).content, acceptedDraft.proposedContent);
    assert.equal((await draftFor(sectionKey)).baseContent, acceptedDraft.proposedContent);
    assert.ok(readLineage(expectedProposal.lineageJson)?.some(pin => pin.kind === "revision" && pin.id === acceptedRevision.id));
    const sourceContent = expectedProposal.newUnderstandingJson as { content: string };
    const [staleDecision] = await contend(reconsiderId, () => [decide(reconsiderId, delegated, "accept")], tx =>
      tx.specChangeProposal.update({ where: { id: reconsiderId }, data: {
        newUnderstandingJson: { ...sourceContent, content: "Concurrent edit with the same clock tick" },
        updatedAt: expectedProposal.updatedAt
      } }));
    assert.equal(staleDecision.status, 409);
    assert.equal(staleDecision.code, "proposal_state_changed");
    await db.specChangeProposal.update({ where: { id: reconsiderId }, data: {
      newUnderstandingJson: sourceContent, updatedAt: expectedProposal.updatedAt
    } });
    console.log("PASS waiting approval detected changed proposal content despite a matching timestamp");
    const originalDraft = await assertSameText(reconsiderId);
    await db.liveDocSectionDraft.update({ where: { id: originalDraft.id },
      data: { proposedContent: "Mismatched draft", updatedAt: originalDraft.updatedAt } });
    for (const action of ["accept", "reject"] as const) {
      const mismatch = await decide(reconsiderId, delegated, action);
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.code, "live_doc_draft_changed");
    }
    assert.equal((await audits(reconsiderId)).length, 0);
    await db.liveDocSectionDraft.update({ where: { id: originalDraft.id },
      data: { proposedContent: originalDraft.proposedContent, updatedAt: originalDraft.updatedAt } });
    console.log("PASS mismatched draft and proposal text blocked both decisions even with unchanged timestamps");

    const markers = async () => (await live.listChangeMarkers(projectId, successor.id)).filter(row => row.proposalId === reconsiderId);
    const verifyMarkers = async (approved: boolean, expected: string[]) => {
      const rows = await markers();
      assert.deepEqual(rows.map(row => row.markerType).sort(), expected.sort());
      for (const row of rows) {
        if (approved && row.markerType === "proposal_accepted") {
          assert.equal(row.acceptedBy?.userId, successor.id);
          assert.ok(row.acceptedAt);
        } else {
          assert.equal(row.acceptedBy, null);
          assert.equal(row.acceptedAt, null);
          assert.notEqual(row.status, "accepted");
        }
      }
    };
    await verifyMarkers(false, ["proposal_created"]);
    assert.equal((await decide(reconsiderId, delegated, "reject")).status, 200);
    await verifyMarkers(false, ["proposal_created", "proposal_rejected"]);
    assert.equal((await decide(reconsiderId, successor, "accept")).status, 200);
    await verifyMarkers(true, ["proposal_created", "proposal_rejected", "proposal_accepted"]);
    const events = await db.liveDocSectionRevision.findMany({ where: { projectId,
      proposalId: reconsiderId, eventType: { in: ["proposal_created", "proposal_rejected", "proposal_accepted"] } } });
    assert.equal(events.length, 3);
    for (const event of events) {
      assert.equal(event.actorUserId, event.eventType === "proposal_created" ? manager.id :
        event.eventType === "proposal_rejected" ? delegated.id : successor.id);
      assert.ok(readLineage(event.lineageJson)?.some(pin => pin.kind === "document_section" && pin.id === nextSection.id && pin.hash));
    }
    console.log("PASS creating, rejecting and reapproving retained three distinct actors and attributed only the recorded approval");
    const finalRevision = events.find(row => row.eventType === "proposal_accepted");
    assert.equal(finalRevision?.previousContent, acceptedDraft.proposedContent);
    assert.equal(finalRevision?.nextContent, sourceContent.content);
    await drain();
    await engine.close();
    engine = await createLocalEngine(options);
    await checkHandoff(sourceContent.content);
    const historyAfterRestart = await engine.context.services.liveDocService.getSectionHistory(projectId, sectionKey, manager.id);
    assert.equal(historyAfterRestart.section.currentContent, sourceContent.content);
    assert.equal(historyAfterRestart.revisions.find(row => row.revisionId === finalRevision?.id)?.previousContent,
      acceptedDraft.proposedContent);
    console.log("PASS successive PRD edits preserved the prior effective approval through projection and restart");

    // Use the generated document with the same evidence still accessible.
    await db.projectLiveDocSource.delete({ where: { projectId } });
    const generatedText = handoff + " Approved generated overview ZIRCON-217.";
    const generated = await edit("overview", successor, generatedText);
    assert.ok(generated.proposalId, generated.code);
    assert.equal((await decide(generated.proposalId, manager, "accept")).status, 200);
    // Simulate an earlier writer whose clock was ahead. Reissue the test
    // row's valid receipt before any worker consumes it. No host clock change.
    const initialOverview = await db.liveDocSectionRevision.findFirstOrThrow({
      where: { projectId, proposalId: generated.proposalId, eventType: "proposal_accepted" }
    });
    assert.ok(validRevisionBody(initialOverview));
    const futureOverview = bindRevision({ ...initialOverview,
      lineageJson: initialOverview.lineageJson as Prisma.InputJsonObject, createdAt: new Date(Date.now() + 120_000) });
    const earlier = await db.liveDocSectionRevision.update({ where: { id: initialOverview.id }, data: {
      createdAt: futureOverview.createdAt, lineageJson: futureOverview.lineageJson
    } });
    assert.ok(validRevisionBody(earlier));
    await drain();
    assert.equal((await projection(generated.proposalId))?.status, "completed");
    const publication = await db.artifactVersion.findFirstOrThrow({
      where: { projectId, artifactType:"live_doc", status:"accepted" }, orderBy: { versionNumber: "desc" }
    });
    const output = publication.payloadJson as { sections: { sectionKey: string; content: string }[] };
    assert.equal(output.sections.find(row => row.sectionKey === "overview")?.content, generatedText);
    assert.ok(readLineage(publication.payloadJson)?.some(pin => pin.kind === "change_proposal" && pin.id === generated.proposalId));
    assert.equal((await currentSections()).find(row => row.id === "overview")?.content, generatedText);
    await engine.close();
    engine = await createLocalEngine(options);
    assert.equal((await currentSections()).find(row => row.id === "overview")?.content, generatedText);
    const provenance = await engine.context.services.liveDocService.getSectionProvenance(projectId, "overview", manager.id);
    assert.equal(provenance.currentInterpretation, generatedText);
    assert.ok(provenance.linkedChanges.some(row => row.proposalId === generated.proposalId));
    console.log("PASS approved generated overview and provenance survived projection and restart");

    const updatedOverview = handoff + " Later generated overview ZIRCON-218.";
    const nextOverview = await edit("overview", successor, updatedOverview);
    assert.ok(nextOverview.proposalId, nextOverview.code);
    const successorId = nextOverview.proposalId;
    assert.notEqual(successorId, generated.proposalId);
    const overlayDraft = await draftFor("overview");
    assert.equal(overlayDraft.baseContent, generatedText);
    assert.ok(readLineage(overlayDraft.lineageJson)?.some(ref =>
      ref.kind === "revision" && ref.id === earlier.id && ref.hash === revisionRef(earlier).hash));
    const reviewedPins = readLineage(overlayDraft.lineageJson)!;
    try {
      await db.liveDocSectionDraft.update({ where: { id: overlayDraft.id }, data: {
        lineageJson: { __lineage: { v: 1, refs: reviewedPins.filter(ref => ref.kind !== "revision" || ref.id !== earlier.id) } }
      } });
      const missingPrior = await decide(successorId, manager, "accept");
      assert.equal(missingPrior.status, 409);
      assert.equal(missingPrior.code, "live_doc_draft_changed");
      assert.equal((await persisted(successorId)).status, "needs_review");
      assert.equal((await audits(successorId)).length, 0);
      assert.equal(await projection(successorId), null);
      assert.equal((await draftFor("overview")).status, "needs_review");
    } finally {
      await db.liveDocSectionDraft.update({ where: { id: overlayDraft.id }, data: {
        lineageJson: overlayDraft.lineageJson as Prisma.InputJsonObject, updatedAt: overlayDraft.updatedAt
      } });
    }
    console.log("PASS missing generated revision pin rolled back approval, draft, audit and projection");
    const simultaneous = await contend(successorId, () => [
      decide(successorId, manager, "accept"), decide(successorId, delegated, "accept")
    ]);
    assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
    assert.equal((await audits(successorId)).length, 1);
    const edits = await db.liveDocSectionRevision.findMany({ where: {
      projectId, sectionKey: "overview", eventType: "proposal_accepted", proposalId: { in: [generated.proposalId, successorId] }
    } });
    assert.equal(edits.length, 2);
    const later = edits.find(row => row.proposalId === successorId)!;
    assert.ok(validRevisionBody(later));
    assert.equal(later.previousContent, generatedText);
    assert.equal(later.nextContent, updatedOverview);
    assert.ok(later.createdAt > earlier.createdAt, "Generated approvals must advance past the prior accepted timestamp");
    const verifyOverview = async () => {
      assert.equal((await currentSections()).find(row => row.id === "overview")?.content, updatedOverview);
      const actual = await engine.context.services.liveDocService.getSectionHistory(projectId, "overview", manager.id);
      assert.equal(actual.section.currentContent, updatedOverview);
      assert.deepEqual(actual.revisions.filter(row => row.revisionId === earlier.id || row.revisionId === later.id)
        .map(row => row.revisionId), [later.id, earlier.id]);
    };
    await verifyOverview();
    await drain();
    assert.equal((await projection(successorId))?.status, "completed");
    const updatedPublication = await db.artifactVersion.findFirstOrThrow({
      where: { projectId, artifactType: "live_doc", status: "accepted" }, orderBy: { versionNumber: "desc" }
    });
    assert.notEqual(updatedPublication.id, publication.id);
    const updatedOutput = updatedPublication.payloadJson as typeof output;
    assert.equal(updatedOutput.sections.find(row => row.sectionKey === "overview")?.content, updatedOverview);
    assert.ok(readLineage(updatedPublication.payloadJson)?.some(pin =>
      pin.kind === "change_proposal" && pin.id === successorId && pin.hash));
    await verifyOverview();
    await engine.close();
    engine = await createLocalEngine(options);
    await verifyOverview();
    console.log("PASS two generated approvals stayed ordered through clock rollback, duplicate acceptance, publication and restart");
    await (await import("./mission-snapshot-postgres.js")).verifySnapshotGenerations(
      db, engine.context.prisma, org.id, manager.id, () => engine.worker.runOnce());
    await verifySourcePublication(db, engine.context, org.id, await makeActor("capture", "manager"), () => engine.worker.runOnce());
    await (await import("./mission-worker-ownership-postgres.js")).verifyWorkerOwnership(
      db, engine.context, org.id, name => makeActor(name, "manager"));
    await (await import("./mission-decision-attempt-postgres.js")).verifyDecisionAttempts(
      db, engine.context, org.id, await makeActor("decision-attempt", "manager"));
  } finally {
    await engine.close();
  }
}
