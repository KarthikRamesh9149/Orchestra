import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ArtifactType, Prisma, PrismaClient } from "@prisma/client";
import { buildApp } from "../src/app/build-app.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import { JobNames, type JobDispatcher, type JobName } from "../src/lib/jobs/types.js";
import { authorizeProjectLineage, readLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { sourceRefreshSignature } from "../src/modules/documents/source-refresh-signature.js";
import { buildContext } from "../src/setup-context.js";
import type { AppContext } from "../src/types/index.js";

type Stage = "clarified_brief" | "brain_graph";

// Insert a real PostgreSQL wait immediately after lineage validation and
// before the first SELECT of the child to supersede. All actual reads and
// writes still use the restricted runtime's original transaction.
function gatePublication(prisma: PrismaClient, stage: Stage, token: number) {
  let pending = true;
  return new Proxy(prisma, { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (property !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
    return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) =>
      target.$transaction(async tx => callback(new Proxy(tx, { get(client, field) {
        const selected = Reflect.get(client, field, client);
        if (field !== "artifactVersion") return typeof selected === "function" ? selected.bind(client) : selected;
        return new Proxy(client.artifactVersion, { get(rows, key) {
          const operation = Reflect.get(rows, key, rows);
          if (key !== "findFirst") return typeof operation === "function" ? operation.bind(rows) : operation;
          return async (query: Prisma.ArtifactVersionFindFirstArgs) => {
            if (pending && query.where?.artifactType === stage && query.where.status === "accepted") {
              pending = false;
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(${token}::bigint)`;
            }
            return rows.findFirst(query);
          };
        } });
      } })), options);
  } });
}

export async function verifyBrainGeneration(db: PrismaClient, runtime: AppContext, orgId: string,
  actor: { id: string; headers: Record<string, string> }) {
  type Delivery = WorkerJobDescriptor & { name: JobName };
  const held = new Map<string, Delivery>();
  const jobs: JobDispatcher = {
    async enqueue(name, payload, key) {
      const row = { id: normalizeBullMqJobId(key), name, data: structuredClone(payload), opts: { attempts: 1 } };
      if (held.has(key)) assert.deepEqual(held.get(key), row);
      else held.set(key, row);
    },
    async enqueueDocumentStage(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    },
    async enqueueSourceRefresh(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    },
    async enqueueBrainStage(row) {
      await jobs.enqueue(row.name, row.payload, row.idempotencyKey);
      return "scheduled";
    }
  };
  const context = buildContext({ ...runtime, jobs, embeddingProvider: { async embedText() { return Array(1536).fill(0.25); } } });
  const app = await buildApp(context);
  const run = async (key: string, current = context) => {
    const delivery = held.get(key);
    assert.ok(delivery, "Missing generation delivery");
    await runSharedJob(current, delivery, createJobHandlers(current)[delivery.name]);
  };
  const receipt = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
  const project = async () => {
    const { id } = await db.project.create({ data: {
      orgId, createdBy: actor.id, name: "Generation barrier", slug: randomUUID(), status: "active",
      members: { create: { userId: actor.id, projectRole: "manager", isActive: true } }
    } });
    const base = "/v1/projects/" + id;
    const upload = async (name: string) => {
      const response = await app.inject({ method: "POST", headers: actor.headers, url: base + "/documents/upload",
        payload: { kind: "reference", title: name, visibility: "internal",
          pastedText: "# " + name + " workflow\n\nRecord the " + name + " workflow before publication." } });
      assert.equal(response.statusCode, 200);
      const version = response.json().data.documentVersionId as string;
      const { parseRevision } = await db.documentVersion.findUniqueOrThrow({ where: { id: version } });
      for (const makeKey of [jobKeys.parseDocument, jobKeys.chunkDocument, jobKeys.embedDocumentChunks]) {
        await run(makeKey(version, parseRevision));
      }
      return { version, key: jobKeys.generateSourcePackage(id, await sourceRefreshSignature(db, id)) };
    };
    const accepted = (artifactType: ArtifactType) => db.artifactVersion.findFirstOrThrow({
      where: { projectId: id, artifactType, status: "accepted" }, orderBy: { versionNumber: "desc" }
    });
    const brief = async () => jobKeys.generateClarifiedBrief(id, (await accepted("source_package")).id);
    const graph = async () => jobKeys.generateBrainGraph(id, (await accepted("clarified_brief")).id);
    const product = async () => jobKeys.generateProductBrain(id, createHash("sha256").update(JSON.stringify({
      sourcePackageId: (await accepted("source_package")).id,
      clarifiedBriefId: (await accepted("clarified_brief")).id,
      graphId: (await accepted("brain_graph")).id, acceptedChanges: [], acceptedDecisions: []
    })).digest("hex").slice(0, 16));
    const finish = async () => {
      await run(await product());
      const brain = await accepted("product_brain");
      await run(jobKeys.generateLiveDoc(id, brain.id + ":product_brain_accepted"));
      return brain;
    };
    const verify = async (versions: string[]) => {
      const source = await accepted("source_package");
      const middle = await accepted("clarified_brief");
      const graphRow = await accepted("brain_graph");
      assert.equal(middle.changeSummary, source.id);
      assert.equal(graphRow.changeSummary, middle.id);
      for (const [child, parent] of [[middle, source], [graphRow, middle]]) {
        assert.ok(readLineage(child.payloadJson)?.some(pin => pin.kind === "artifact" &&
          pin.id === parent.id && pin.hash === lineageDigest(parent.payloadJson)));
      }
      const brain = await accepted("product_brain");
      const live = await accepted("live_doc");
      for (const row of [middle, graphRow, brain, live]) {
        const refs = readLineage(row.payloadJson);
        assert.ok(refs);
        assert.deepEqual(refs.filter(ref => ref.kind === "document_version").map(ref => ref.id).sort(), versions.slice().sort());
        assert.deepEqual(await authorizeProjectLineage(context.prisma, id, [refs]), [true]);
      }
      assert.ok(await db.brainNode.count({ where: { artifactVersionId: graphRow.id } }));
      for (const suffix of ["/brain/current", "/brain/graph/current", "/live-doc/current"]) {
        const response = await app.inject({ method: "GET", headers: actor.headers, url: base + suffix });
        assert.equal(response.statusCode, 200);
        const { data } = response.json();
        if (suffix === "/brain/current") {
          assert.equal(data.currentBrain.artifactId, brain.id);
          assert.equal(data.sourcePackage.artifactId, source.id);
          assert.equal(data.clarifiedBrief.artifactId, middle.id);
        } else if (suffix === "/brain/graph/current") assert.equal(data.artifact.id, graphRow.id);
        else assert.equal(data.version.artifactVersionId, live.id);
      }
    };
    const rebuild = () => app.inject({ method: "POST", headers: actor.headers, url: base + "/brain/rebuild", payload: {} });
    return { id, upload, accepted, brief, graph, product, finish, verify, rebuild };
  };

  async function waitForLock(blocker: number, pattern: string, ended: () => boolean) {
    const deadline = Date.now() + 5_000;
    while (!ended()) {
      const [row] = await db.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity WHERE usename='decision_runtime' AND wait_event_type='Lock'
          AND query ILIKE ${pattern} AND ${blocker}=ANY(pg_blocking_pids(pid))`;
      if (row) return row.pid;
      if (Date.now() > deadline) assert.fail("Missing generation lock");
      await delay(10);
    }
    return null;
  }

  const failures: string[] = [];
  const check = async (name: string, test: () => Promise<void>) => {
    try { await test(); console.log("PASS " + name); }
    catch (error) {
      failures.push(name);
      console.error("FAIL " + name, error instanceof Error ? error.name : "unknown",
        error instanceof Error ? error.stack?.split("\n").filter(line => line.includes("mission-brain-generation")).slice(0, 2) : "");
    }
  };
  try {
    for (const stage of ["clarified_brief", "brain_graph"] as const) {
      await check(stage + " publication fenced a competing source generation after sealing lineage", async () => {
        const p = await project();
        const first = await p.upload("First");
        await run(first.key);
        if (stage === "brain_graph") await run(await p.brief());
        const original = await (stage === "clarified_brief" ? p.brief() : p.graph());
        const second = await p.upload("Second");
        const token = randomInt(1, 2_000_000_000);
        const gated = buildContext({ ...context, prisma: gatePublication(context.prisma, stage, token) });
        let earlierDone = false, laterDone = false, serialized = false;
        const tasks: Promise<void>[] = [];
        let failure: unknown;
        const track = (work: Promise<void>, done: () => void) => tasks.push(work.catch(error => { failure ??= error; }).finally(done));
        try {
          await db.$transaction(async tx => {
            const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${token}::bigint)`;
            track(run(original, gated), () => { earlierDone = true; });
            const owner = await waitForLock(pid, "%pg_advisory_xact_lock%", () => earlierDone);
            assert.ok(owner);
            track((async () => {
              await run(second.key);
              await run(await p.brief());
              if (stage === "brain_graph") await run(await p.graph());
            })(), () => { laterDone = true; });
            serialized = Boolean(await waitForLock(owner, "%projects%FOR NO KEY UPDATE%", () => laterDone));
          }, { timeout: 15_000 });
        } finally { await Promise.all(tasks); }
        if (failure) throw failure;
        const expected = await p.accepted(stage === "clarified_brief" ? "source_package" : "clarified_brief");
        assert.equal((await p.accepted(stage)).changeSummary, expected.id, "Older work displaced the current child");
        assert.ok(serialized, "The later source must wait behind the actual publisher");
        assert.equal((await receipt(original)).status, "completed");
        if (stage === "clarified_brief") await run(await p.graph());
        await p.finish();
        await p.verify([first.version, second.version]);
      });

      await check("signed rebuild recovered a displaced " + stage + " without reopening its completed producer", async () => {
        const p = await project();
        const first = await p.upload("Original");
        await run(first.key); await run(await p.brief()); await run(await p.graph());
        const obsolete = await p.accepted(stage);
        const second = await p.upload("Replacement");
        await run(second.key); await run(await p.brief()); await run(await p.graph()); await p.finish();
        // Complete the manual key too. A repeat of the ordinary source
        // request would return queued=false and leave the lost child missing.
        const initial = await p.rebuild();
        assert.equal(initial.statusCode, 200);
        const manual = jobKeys.generateSourcePackage(p.id, initial.json().data.signature);
        await run(manual);
        const manualReceipt = await receipt(manual);
        assert.equal(manualReceipt.status, "completed");
        const current = await p.accepted(stage);
        const owner = await (stage === "clarified_brief" ? p.brief() : p.graph());
        const before = await receipt(owner);
        assert.equal(before.status, "completed");
        // Reproduce the exact persisted shape left by a pre-fix delayed
        // generation. The old and newer evidence remain independently sealed.
        await db.$transaction(async tx => {
          await tx.artifactVersion.update({ where: { id: current.id }, data: { status: "superseded" } });
          await tx.artifactVersion.create({ data: {
            projectId: p.id, artifactType: stage, versionNumber: current.versionNumber + 1, status: "accepted",
            acceptedAt: new Date(), parentVersionId: current.id, changeSummary: obsolete.changeSummary,
            payloadJson: obsolete.payloadJson as Prisma.InputJsonValue, sourceRefsJson: obsolete.sourceRefsJson as Prisma.InputJsonValue
          } });
        });
        const displaced = await p.accepted(stage);
        // A forged current-parent label alone must never authorize a
        // repair or make mixed historical pins current.
        await db.artifactVersion.update({ where: { id: displaced.id }, data: { changeSummary: current.changeSummary } });
        assert.equal((await p.rebuild()).statusCode, 409);
        assert.equal((await p.accepted(stage)).id, displaced.id);
        assert.deepEqual(await receipt(owner), before);
        await db.artifactVersion.update({ where: { id: displaced.id }, data: { changeSummary: obsolete.changeSummary } });
        const recovered = await p.rebuild();
        assert.equal(recovered.statusCode, 200);
        assert.equal(recovered.json().data.queued, true);
        assert.deepEqual(await receipt(owner), before);
        assert.deepEqual(await receipt(manual), manualReceipt);
        assert.notEqual((await p.accepted(stage)).id, displaced.id);
        assert.equal((await db.artifactVersion.findUniqueOrThrow({ where: { id: displaced.id } })).status, "superseded");
        if (stage === "clarified_brief") await run(await p.graph());
        await p.finish();
        await p.verify([first.version, second.version]);
      });
    }
    await check("approval and product generation rejected mixed parents without displacing independent history", async () => {
      const p = await project();
      const first = await p.upload("Earlier");
      await run(first.key); await run(await p.brief()); await run(await p.graph());
      const previous = await p.finish();
      const second = await p.upload("Later");
      await run(second.key);
      const service = context.services.brainService;
      const oldGraph = await p.accepted("brain_graph");
      await assert.rejects(service.generateBrainGraph(p.id, undefined, undefined, "approval"), { code: "source_access_changed" });
      await assert.rejects(service.generateProductBrain(p.id), { code: "source_access_changed" });
      await run(await p.brief());
      await assert.rejects(service.generateProductBrain(p.id), { code: "source_access_changed" });
      assert.equal((await p.accepted("brain_graph")).id, oldGraph.id);
      assert.equal((await p.accepted("product_brain")).id, previous.id);
      await run(await p.graph()); await p.finish();
      await p.verify([first.version, second.version]);
    });
    assert.deepEqual(failures, []);
  } finally { await app.close(); }
}
