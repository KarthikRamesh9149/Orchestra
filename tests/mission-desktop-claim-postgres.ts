import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { buildApp } from "../src/app/build-app.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { authorizeProjectLineage, readLineage } from "../src/lib/retrieval/lineage.js";
import type { AppContext } from "../src/types/index.js";

// Only the disposable decision suite invokes this fixture. The builder sets a
// rollback point and advances availability. The signed API and real desktop
// worker own every reservation, retry, claim, publication and acknowledgement.
export async function verifyDesktopClaimRecovery(db: PrismaClient, runtime: AppContext, orgId: string,
  actor: { id: string; headers: Record<string, string> }, runDesktopOnce: () => Promise<boolean>) {
  const app = await buildApp(runtime);
  try {
    for (const [name, artifactType] of [
      [JobNames.generateClarifiedBrief, "clarified_brief"],
      [JobNames.generateBrainGraph, "brain_graph"],
      [JobNames.generateProductBrain, "product_brain"],
      [JobNames.generateLiveDoc, "live_doc"]
    ] as const) {
      const { id: projectId } = await db.project.create({ data: {
        orgId, createdBy: actor.id, name: "Generation retry", slug: randomUUID(), status: "active",
        members: { create: { userId: actor.id, projectRole: "manager", isActive: true } }
      } });
      const base = "/v1/projects/" + projectId;
      const receipt = (idempotencyKey: string) => db.jobRun.findUniqueOrThrow({ where: { idempotencyKey } });
      const delivery = (id: string) => db.desktopJob.findUniqueOrThrow({ where: { id } });
      const schedule = (id: string, availableAt: Date) => db.desktopJob.update({ where: { id }, data: { availableAt } });
      const upload = async (title: string, ignoreId?: string) => {
        const reply = await app.inject({ method: "POST", url: base + "/documents/upload", headers: actor.headers,
          payload: { kind: "reference", title, visibility: "internal",
            pastedText: "# " + title + " register\n\nA manager must verify the " + title + " register before approval." } });
        assert.equal(reply.statusCode, 200, reply.json().error?.code);
        for (let n = 0; n < 30; n++) {
          const job = await db.desktopJob.findFirst({ where: {
            name, status: "queued", ...(ignoreId && { id: { not: ignoreId } }), payload: { path: ["projectId"], equals: projectId }
          } });
          if (job) return { job, version: reply.json().data.documentVersionId as string };
          assert.ok(await runDesktopOnce(), "Missing " + name + " delivery");
        }
        assert.fail("Could not reach " + name);
      };
      const initial = await upload("Amber");
      const first = initial.job;
      await schedule(first.id, new Date(0));
      await db.$executeRaw`CREATE FUNCTION stop_generation_ack() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic generation rollback'; END $$`;
      try {
        await db.$executeRaw`CREATE TRIGGER interrupt_generation_ack BEFORE UPDATE ON desktop_jobs FOR EACH ROW
          WHEN (NEW.status='completed') EXECUTE FUNCTION stop_generation_ack()`;
        assert.ok(await runDesktopOnce());
      } finally {
        await db.$executeRaw`DROP TRIGGER IF EXISTS interrupt_generation_ack ON desktop_jobs`;
        await db.$executeRaw`DROP FUNCTION stop_generation_ack()`;
      }
      assert.equal((await delivery(first.id)).failureCode, "P2010_P0001");
      const failed = await receipt(first.idempotencyKey);
      assert.equal(failed.status, "failed");
      assert.equal(failed.attemptCount, 1);

      const retry = await app.inject({ method: "POST", url: base + "/brain/rebuild", headers: actor.headers, payload: {} });
      assert.equal(retry.statusCode, 200, retry.json().error?.code);
      assert.equal(retry.json().data.queued, true);
      const waiting = await delivery(first.id);
      assert.equal(waiting.status, "queued");
      assert.ok(waiting.availableAt > waiting.updatedAt);
      // Make the production backoff deterministic even on slow machines.
      await schedule(first.id, new Date("2100-01-01T00:00:00Z"));
      const later = await upload("Azure", first.id);
      const next = later.job;
      assert.notEqual(next.idempotencyKey, first.idempotencyKey);
      const untouched = await receipt(next.idempotencyKey);
      assert.equal(untouched.status, "pending");
      const effects = async () => Promise.all([
        db.artifactVersion.findMany({ where: { projectId }, orderBy: { id: "asc" }, select: { id: true, status: true } }),
        db.jobRun.findMany({ where: { payloadJson: { path: ["projectId"], equals: projectId },
          NOT: { id: failed.id } }, orderBy: { id: "asc" } }),
        db.brainNode.count({ where: { projectId } }),
        db.liveDocSectionRevision.count({ where: { projectId } }),
        db.auditEvent.count({ where: { projectId } })
      ]);
      const before = await effects();
      await schedule(first.id, new Date(0));
      assert.ok(await runDesktopOnce());
      const settled = await receipt(first.idempotencyKey);
      assert.equal(settled.id, failed.id);
      assert.equal(settled.status, "completed");
      assert.equal(settled.attemptCount, 2);
      assert.equal((await delivery(first.id)).status, "completed");
      assert.deepEqual(await effects(), before, "The old delivery changed the newer generation");
      assert.deepEqual(await receipt(next.idempotencyKey), untouched);
      assert.deepEqual(await delivery(next.id), next);

      for (let n = 0; n < 30 && await runDesktopOnce(); n++) assert.ok(n < 29, "Generation never drained");
      assert.equal((await receipt(next.idempotencyKey)).status, "completed");
      assert.equal((await receipt(next.idempotencyKey)).attemptCount, 1);
      assert.equal(await db.artifactVersion.count({ where: { projectId, artifactType } }), 1);
      const live = await db.artifactVersion.findFirstOrThrow({ where: { projectId, artifactType: "live_doc", status: "accepted" } });
      const pins = readLineage(live.payloadJson);
      assert.ok(pins);
      assert.deepEqual(pins.filter(pin => pin.kind === "document_version").map(pin => pin.id).sort(),
        [initial.version, later.version].sort());
      assert.deepEqual(await authorizeProjectLineage(runtime.prisma, projectId, [pins]), [true]);
      console.log("PASS signed desktop retry settled only the obsolete " + name + " receipt during a newer generation");
    }
  } finally { await app.close(); }
}
