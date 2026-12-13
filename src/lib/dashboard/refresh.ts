import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { lockDecisionAttempt } from "../jobs/decision-attempt.js";
import type { ApplyAttempt } from "../jobs/types.js";
import { invalidateProjectAggregateCaches } from "./aggregate-cache.js";
import { jobKeys } from "../jobs/keys.js";
import { JobNames, type JobDispatcher } from "../jobs/types.js";

type DashboardRefreshScope = "general" | "project";
type DashboardRefreshOptions = {
  skip?: boolean;
  decision?: ApplyAttempt;
};

function enqueueTimeoutMs() {
  const parsed = Number(process.env.DASHBOARD_REFRESH_ENQUEUE_TIMEOUT_MS ?? 750);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 750;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function triggerBucket() {
  return new Date().toISOString().slice(0, 16);
}

async function enqueueDashboardRefresh(
  prisma: PrismaClient,
  jobs: JobDispatcher,
  input: {
    scope: DashboardRefreshScope;
    orgId: string;
    projectId?: string | null;
    reason: string;
  },
  decision?: ApplyAttempt
) {
  const operation = (async () => {
    const base = jobKeys.refreshDashboardSnapshot(
      input.scope,
      input.projectId ?? input.orgId,
      `${input.reason}:${triggerBucket()}`
    );
    const jobType = JobNames.refreshDashboardSnapshot;
    const issuer = randomUUID();
    let key = base;
    for (;;) {
      const payload = { ...input, projectId: input.projectId ?? null, idempotencyKey: key };
      // Keep the unique-key conflict atomic. Never clear an earlier worker's
      // attempt, failure or completion to reuse a retained queue identity.
      const reserve = (db: Prisma.TransactionClient) => db.jobRun.upsert({
        where: { idempotencyKey: key },
        update: { idempotencyKey: key },
        create: { id: issuer, jobType, status: "pending", idempotencyKey: key, payloadJson: payload },
        select: { id: true, status: true, attemptCount: true }
      });
      // An approval worker may have been replaced while looking up the
      // project. Reserve its dashboard work under that same SQL attempt.
      const row = decision ? await prisma.$transaction(async tx => {
        await lockDecisionAttempt(tx, decision);
        return reserve(tx);
      }) : await reserve(prisma);
      if (row.status === "pending" && row.attemptCount === 0) {
        // A repeat can repair a process exit between staging and dispatch.
        // Both durable transports deduplicate a pending delivery by key.
        try {
          await jobs.enqueue(jobType, payload, key);
        } catch {
          // An inline handler or another publisher may already own this job.
          // Only its original producer may close a never-started dispatch.
          if (row.id === issuer) await prisma.jobRun.updateMany({
            where: { id: issuer, jobType, idempotencyKey: key, status: "pending", attemptCount: 0 },
            data: { status: "failed", finishedAt: new Date(), lastError: "dashboard_dispatch_failed" }
          });
        }
        return;
      }

      // A trigger during execution needs one trailing generation. Look up
      // the last suffix via the unique index, even in a busy minute. A
      // concurrent winner is checked again by the same atomic upsert.
      const prefix = base + ":g";
      const latest = await prisma.jobRun.findFirst({
        where: { idempotencyKey: { gte: prefix + "00000001", lte: prefix + "99999999" } },
        orderBy: { idempotencyKey: "desc" },
        select: { idempotencyKey: true, status: true, attemptCount: true }
      });
      const generation = latest ? Number(latest.idempotencyKey!.slice(prefix.length)) : 0;
      if (!Number.isSafeInteger(generation) || generation >= 99999999) throw new Error("Invalid dashboard generation");
      key = latest?.status === "pending" && latest.attemptCount === 0
        ? latest.idempotencyKey!
        : prefix + String(generation + 1).padStart(8, "0");
    }
  })().catch(() => undefined);

  const timeoutMs = enqueueTimeoutMs();
  if (timeoutMs === 0) {
    await operation;
    return;
  }

  await Promise.race([operation, wait(timeoutMs)]);
}

export async function enqueueGeneralDashboardRefresh(
  prisma: PrismaClient,
  jobs: JobDispatcher,
  orgId: string,
  reason: string,
  options: DashboardRefreshOptions = {}
) {
  if (options.skip) {
    return;
  }

  await enqueueDashboardRefresh(prisma, jobs, {
    scope: "general",
    orgId,
    reason
  });
}

export async function enqueueProjectDashboardRefreshByProjectId(
  prisma: PrismaClient,
  jobs: JobDispatcher,
  projectId: string,
  reason: string,
  options: DashboardRefreshOptions = {}
) {
  invalidateProjectAggregateCaches(projectId);

  if (options.skip) {
    return;
  }

  if (!("project" in prisma) || typeof prisma.project?.findUnique !== "function") {
    return;
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, orgId: true }
  });

  if (!project) {
    return;
  }

  await Promise.all([
    enqueueDashboardRefresh(prisma, jobs, {
      scope: "project",
      orgId: project.orgId,
      projectId: project.id,
      reason
    }, options.decision),
    enqueueDashboardRefresh(prisma, jobs, {
      scope: "general",
      orgId: project.orgId,
      reason
    }, options.decision)
  ]);
}
