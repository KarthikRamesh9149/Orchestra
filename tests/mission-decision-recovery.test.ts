import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { JobRun, PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { decisionRecoveryPass, interruptedDecisionRecoveryPass, startDecisionRecovery } from "../src/lib/jobs/decision-recovery.js";
import { BullMqDispatcher, normalizeBullMqJobId, runSharedJob } from "../src/lib/jobs/queue.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { proposalDigest } from "../src/lib/retrieval/lineage-digest.js";
import { liveDocProjection, stageDecisionProjection } from "../src/modules/changes/decision-projection.js";
import { ChangeProposalService } from "../src/modules/changes/service.js";
import type { AppContext } from "../src/types/index.js";

vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("bullmq", () => ({ Queue: class {}, Worker: class {} }));
vi.mock("../src/lib/dashboard/refresh.js", () => ({ enqueueProjectDashboardRefreshByProjectId: vi.fn() }));

const projectId = randomUUID(), proposalId = randomUUID(), actor = randomUUID(), versionId = randomUUID();
const apply = { name: JobNames.applyAcceptedChange, idempotencyKey: "apply-change:" + proposalId,
  payload: { projectId, proposalId } } as const;
const live = liveDocProjection(projectId, proposalId, actor, versionId);
const policy = { BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS: true, BETA_COMMUNICATION_AUTO_APPLY_ENABLED: true,
  JOB_DEFAULT_ATTEMPTS: 3, JOB_DEFAULT_BACKOFF_MS: 1000 };

function receipt(job = apply as typeof apply | typeof live): JobRun {
  return { id: randomUUID(), idempotencyKey: job.idempotencyKey, jobType: job.name, payloadJson: { ...job.payload },
    status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null,
    createdAt: new Date(), scheduledAt: new Date() };
}

function fixture(row = receipt()) {
  const decision = { id: randomUUID(), projectId, title: "Review", statement: "Keep the review",
    status: "accepted", acceptedBy: actor, acceptedAt: new Date() };
  const origin = { id: randomUUID(), source: "manual", bodyHash: "original",
    lineageJson: { __lineage: { v: 1, refs: [{ kind: "project", id: projectId }] } } };
  const proposal = {
    id: proposalId, projectId, status: "accepted", acceptedBy: actor, acceptedAt: new Date(), updatedAt: new Date(),
    title: "Release", summary: "Keep the review", links: [], sourceMessageCount: 0, proposalType: "decision_change",
    newUnderstandingJson: { statement: "Keep the review" },
    decisionRecordId: decision.id, decisionRecord: decision, acceptedBrainVersionId: row.jobType === live.name ? versionId : null,
    lineageJson: { __lineage: { v: 1, refs: [{ kind: "project_context", id: origin.id, hash: origin.bodyHash }] } }
  };
  const version = { id: versionId, projectId, artifactType: "product_brain", status: "accepted", acceptedAt: new Date(),
    payloadJson: { whatTheProductIs: "Example", whoItIsFor: [], mainFlows: [], modules: [], constraints: [], integrations: [],
      unresolvedAreas: [], acceptedDecisions: [], evidenceRefs: [],
      recentAcceptedChanges: [{ proposalId, title: proposal.title, summary: proposal.summary }],
      __lineage: { v: 1, refs: [{ kind: "change_proposal", id: proposalId, hash: proposalDigest(proposal, []) }] } } };
  const rows = [row];
  const updateMany = vi.fn(async ({ where, data }) => {
    const target = rows.find(r => r.id === where.id);
    if (!target) return { count: 0 };
    for (const [key, filter] of Object.entries(where)) {
      const actual = Reflect.get(target, key);
      if (filter && typeof filter === "object" && "in" in filter && Array.isArray(filter.in)) {
        if (!filter.in.includes(actual)) return { count: 0 };
      } else if (!isDeepStrictEqual(actual, filter && typeof filter === "object" && "equals" in filter ? filter.equals : filter)) {
        return { count: 0 };
      }
    }
    const attempts = target.attemptCount + (data.attemptCount?.increment ?? 0);
    Object.assign(target, data, { attemptCount: attempts });
    return { count: 1 };
  });
  const jobRun = {
    findMany: vi.fn(async ({ where, take }) => rows.filter(r => r.status === where.status &&
      r.attemptCount === where.attemptCount && r.startedAt === where.startedAt && r.finishedAt === where.finishedAt &&
      r.lastError === where.lastError && (!where.id || r.id > where.id.gt))
      .sort((a, b) => a.id.localeCompare(b.id)).slice(0, take).map(r => structuredClone(r))),
    findUnique: vi.fn(async ({ where }) => structuredClone(rows.find(r => r.idempotencyKey === where.idempotencyKey))),
    upsert: vi.fn(async ({ create }) => {
      const existing = rows.find(r => r.idempotencyKey === create.idempotencyKey);
      if (existing) return structuredClone(existing);
      const next = { ...receipt(live), ...create };
      rows.push(next);
      return next;
    }),
    updateMany
  };
  const specChangeProposal = {
    findFirst: vi.fn(async ({ where }) => {
      if (where.id !== proposal.id || where.projectId !== projectId || proposal.status !== "accepted" ||
          ("acceptedBrainVersionId" in where && where.acceptedBrainVersionId !== proposal.acceptedBrainVersionId)) return null;
      return { ...proposal, acceptedBrainVersion: proposal.acceptedBrainVersionId ? version : null };
    }),
    findMany: vi.fn(async () => [proposal]),
    updateMany: vi.fn(async ({ data }) => {
      Object.assign(proposal, data);
      return { count: 1 };
    })
  };
  const project = { active: true, findUnique: vi.fn(async () => ({ orgId: randomUUID() })),
    findFirst: vi.fn(async () => ({ name: "Example", description: "Shared" })) };
  const artifactVersion = { findFirst: vi.fn(async () => version), findMany: vi.fn(async () => [version]) };
  const locked = new Set<string>();
  const lock = vi.fn((query: TemplateStringsArray, ...params: unknown[]) => {
    const sql = query.join("?");
    if (sql.includes("FROM artifact_versions")) return [{ payloadJson: version.payloadJson }];
    if (sql.includes("FROM job_runs") && !sql.includes("JOIN projects")) {
      const [id, type, key, body] = params;
      const receipt = rows.find(r => r.id === id && r.jobType === type && r.idempotencyKey === key &&
        isDeepStrictEqual(r.payloadJson, JSON.parse(String(body))));
      if (!receipt) return [];
      return [{ status: receipt.status, attempts: receipt.attemptCount, fault: receipt.lastError,
        started: receipt.startedAt, finished: receipt.finishedAt }];
    }
    if (sql.includes("FROM spec_change_links")) return [];
    const [projectKey, proposalKey, id, name, key, payload, status, attempts, startedAt, lastError] = params;
    const match = rows.find(r => r.id === id && r.jobType === name && r.idempotencyKey === key &&
      isDeepStrictEqual(JSON.parse(String(payload)), r.payloadJson) && r.finishedAt === null &&
      (sql.includes("j.status::text") ?
        r.status === status && r.attemptCount === attempts && isDeepStrictEqual(r.startedAt, startedAt) && r.lastError === lastError :
        r.status === "pending" && r.attemptCount === 0 && r.startedAt === null && r.lastError === null));
    if (projectKey !== projectId || proposalKey !== proposalId || !match || !project.active || locked.has(match.id)) return [];
    locked.add(match.id);
    return [{ id: match.id }];
  });
  const interruptedScan = vi.fn(async (_sql: TemplateStringsArray, after: string | null, _cursor: string | null,
    limit: number, backoff: number, take: number) => rows.filter(r => (!after || r.id > after) &&
      r.attemptCount >= 1 && r.attemptCount <= limit && r.startedAt && !r.finishedAt &&
      Date.now() - r.startedAt.getTime() >= 120_000 + backoff * 2 ** (r.attemptCount - 1) &&
      ((r.status === "running" && !r.lastError) || (r.status === "pending" && r.lastError === "handler_failed")))
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, take).map(r => structuredClone(r)));
  const db = {
    jobRun, specChangeProposal, project, artifactVersion, $queryRaw: interruptedScan,
    decisionRecord: { findMany: vi.fn(async () => [decision]) },
    projectContextEntry: { findMany: vi.fn(async () => [origin]) },
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => Promise<unknown>) => {
      let held: string | undefined;
      const tx = { ...db, $queryRaw: (query: TemplateStringsArray, ...params: unknown[]) => {
        const result = lock(query, ...params);
        if (result[0] && "id" in result[0]) held = result[0].id;
        return result;
      } };
      try { return await fn(tx as unknown as PrismaClient); }
      finally { if (held) locked.delete(held); }
    })
  } as unknown as PrismaClient;
  const jobs = new BullMqDispatcher("redis://unused", "synthetic", { JOB_DEFAULT_ATTEMPTS: 3,
    JOB_DEFAULT_BACKOFF_MS: 1000 } as AppContext["env"]);
  const retained = new Map<string, { id: string; name: string; data: unknown; getState: () => Promise<string>; retry: () => Promise<void> }>();
  const retry = vi.fn(async () => {});
  const queue = {
    getJob: vi.fn(async (id: string) => retained.get(id)),
    add: vi.fn(async (name: string, data: unknown, options: { jobId: string }) => {
      const id = options.jobId;
      if (!retained.has(id)) retained.set(id, { id, name, data, getState: async () => "waiting", retry });
    })
  };
  Object.assign(jobs, { queue });
  const onError = vi.fn();
  const pass = decisionRecoveryPass(db, jobs, policy, onError);
  const interrupted = interruptedDecisionRecoveryPass(db, jobs, policy, onError);
  return { db, pass, interrupted, interruptedScan, onError, jobs, row, rows, proposal, project, origin, decision, version, specChangeProposal,
    jobRun, artifactVersion, queue, retry, retained, lock };
}

describe("unattended shared approval handoff", () => {
  it("recovers a sender killed between simulated commit and enqueue, then links and completes once", async () => {
    const child = fork(new URL("./mission-decision-sender.mjs", import.meta.url), [projectId, proposalId], {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { TSX_DISABLE_CACHE: "1", TMPDIR: process.env.TMPDIR }
    });
    const exit = once(child, "exit");
    let row: JobRun;
    try {
      const [message] = await Promise.race([once(child, "message"), exit]);
      expect(message.event).toBe("commit");
      row = { ...receipt(), ...message.receipt };
    } finally {
      child.kill("SIGKILL");
      expect(await exit).toEqual([null, "SIGKILL"]);
    }
    const f = fixture(row);
    const decision = structuredClone(f.decision);
    expect(row).toMatchObject({ status: "pending", attemptCount: 0, idempotencyKey: apply.idempotencyKey });
    await Promise.all([f.pass(), decisionRecoveryPass(f.db, f.jobs, policy, f.onError)()]);
    await f.pass();
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(apply.name, apply.payload,
      expect.objectContaining({ jobId: normalizeBullMqJobId(apply.idempotencyKey), attempts: 3 }));
    expect(f.row).toMatchObject({ status: "pending", attemptCount: 0 });
    const generateProductBrain = vi.fn(async () => f.version);
    const service = new ChangeProposalService(f.db, f.jobs, {} as never, { generateProductBrain } as never, {} as never);
    const handle = vi.fn(async () => { await service.applyAcceptedProposal(projectId, proposalId); });
    const incoming = f.retained.get(normalizeBullMqJobId(apply.idempotencyKey))!;
    for (let i = 0; i < 2; i++) await runSharedJob({ prisma: f.db } as AppContext, incoming, handle);
    expect(f.decision).toEqual(decision);
    expect(f.proposal.acceptedBrainVersionId).toBe(versionId);
    expect(f.specChangeProposal.updateMany).toHaveBeenCalledOnce();
    expect(generateProductBrain).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 1 });
    expect(f.rows.map(r => r.idempotencyKey)).toEqual([apply.idempotencyKey, live.idempotencyKey]);
    expect(f.jobRun.updateMany.mock.calls.filter(([call]) => call.data.status === "completed")).toHaveLength(1);
    expect(f.retry).not.toHaveBeenCalled();
  });

  it("withholds an old linked-only approval when the Brain pinned only a description", async () => {
    const f = fixture(receipt(live));
    Reflect.deleteProperty(f.proposal, "newUnderstandingJson");
    const [pin] = f.version.payloadJson.__lineage.refs;
    pin.hash = proposalDigest(f.proposal, []);
    await f.pass();
    expect(f.queue.add).not.toHaveBeenCalled();
    expect(f.specChangeProposal.updateMany).not.toHaveBeenCalled();
  });

  it("sends a committed Live Doc handoff only while the pinned and current Brain still prove the approval", async () => {
    const f = fixture(receipt(live));
    f.version.status = "superseded";
    const current = { ...structuredClone(f.version), id: randomUUID(), status: "accepted" };
    f.artifactVersion.findFirst.mockResolvedValue(current);
    f.artifactVersion.findMany.mockResolvedValue([current]);
    current.payloadJson.recentAcceptedChanges[0].title = "Substitution";
    await f.pass();
    expect(f.queue.add).not.toHaveBeenCalled();
    current.payloadJson.recentAcceptedChanges[0].title = f.proposal.title;
    await f.pass();
    await f.pass();
    expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(live.name, live.payload,
      expect.objectContaining({ jobId: normalizeBullMqJobId(live.idempotencyKey) }));
    expect(f.jobRun.upsert).not.toHaveBeenCalled();
    expect(f.specChangeProposal.updateMany).not.toHaveBeenCalled();
  });

  it.each(["withdrawn", "private", "link", "actor", "version", "authority", "decision", "approval", "payload", "key"])(
    "refuses an invalid or stale %s without issuing work", async fault => {
      const f = fixture(receipt(live));
      if (fault === "withdrawn") f.project.findFirst.mockResolvedValue(null as never);
      if (fault === "private") f.origin.lineageJson.__lineage.refs[0].kind = "socrates_message";
      if (fault === "link") f.proposal.acceptedBrainVersionId = randomUUID();
      if (fault === "actor") f.row.payloadJson = { ...live.payload, actorUserId: randomUUID() };
      if (fault === "version") f.version.payloadJson.__lineage.refs[0].hash = "substituted";
      if (fault === "authority") f.project.active = false;
      if (fault === "decision") f.decision.status = "rejected";
      if (fault === "approval") f.proposal.status = "rejected";
      if (fault === "payload") f.row.payloadJson = { ...live.payload, injected: true };
      if (fault === "key") f.row.idempotencyKey += ":extra";
      await f.pass();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
      expect(f.retry).not.toHaveBeenCalled();
    });

  it.each(["dead", "completed", "running", "failed", "attempt", "replaced", "payload"])(
    "rechecks a %s receipt under lock after the scan", async fault => {
      const f = fixture();
      f.queue.getJob.mockImplementationOnce(async () => {
        if (fault === "attempt") f.row.attemptCount++;
        else if (fault === "replaced") f.row.id = randomUUID();
        else if (fault === "payload") f.row.payloadJson = { ...apply.payload, other: true };
        else f.row.status = fault as JobRun["status"];
        return undefined;
      });
      await f.pass();
      expect(f.lock.mock.calls[0][0].join(" ")).toMatch(/j\.status = 'pending' AND j\.attempt_count = 0[\s\S]*SKIP LOCKED/);
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });

  it("does not let a late initial sender rearm a failure after a recovery win", async () => {
    const f = fixture();
    const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, false);
    await f.pass();
    const retained = f.retained.get(normalizeBullMqJobId(apply.idempotencyKey))!;
    retained.getState = async () => "failed";
    await f.pass();
    await expect(send!(f.db)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
    expect(f.queue.add).toHaveBeenCalledOnce();
    expect(f.retry).not.toHaveBeenCalled();
  });

  it("checks transitive evidence after a wait on the final retained-job lookup", async () => {
    const f = fixture();
    f.queue.getJob.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      f.origin.lineageJson.__lineage.refs[0].kind = "socrates_message";
      return undefined;
    });
    await f.pass();
    expect(f.onError).toHaveBeenCalledOnce();
    expect(f.queue.add).not.toHaveBeenCalled();
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a substituted broker winner and never infers SQL completion from it", async () => {
    const f = fixture();
    f.queue.add.mockImplementationOnce(async (name, _data, { jobId: id }) => {
      f.retained.set(id, { id, name, data: { ...apply.payload, projectId: randomUUID() },
        getState: async () => "completed", retry: f.retry });
    });
    await f.pass();
    await f.pass();
    expect(f.queue.add).toHaveBeenCalledOnce();
    expect(f.onError).toHaveBeenCalledTimes(2);
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    expect(f.retry).not.toHaveBeenCalled();
  });

  it("does not dispatch or fail an interrupted pass after shutdown", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.queue.getJob.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      controller.abort();
      return undefined;
    });
    await decisionRecoveryPass(f.db, f.jobs, policy, f.onError, controller.signal)();
    expect(f.queue.add).not.toHaveBeenCalled();
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("keeps a failed broker handoff terminal and redacts its error", async () => {
    const f = fixture();
    f.queue.add.mockRejectedValueOnce(new Error("synthetic transport details"));
    await f.pass();
    await f.pass();
    expect(f.row).toMatchObject({ status: "failed", attemptCount: 0, lastError: "dispatch_failed" });
    expect(f.onError).toHaveBeenCalledExactlyOnceWith();
    expect(f.queue.add).toHaveBeenCalledOnce();
    expect(f.retry).not.toHaveBeenCalled();
  });

  it("rotates past a full page of bad receipts without starving a later delivery", async () => {
    const f = fixture();
    f.row.id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    for (let i = 0; i < 8; i++) f.rows.push({ ...receipt(), payloadJson: {} });
    await f.pass();
    expect(f.queue.add).not.toHaveBeenCalled();
    await f.pass();
    expect(f.queue.add).toHaveBeenCalledOnce();
    expect(f.jobRun.findMany.mock.calls[0][0]).toMatchObject({ take: 8, where: { status: "pending", attemptCount: 0 } });
    await f.pass();
    expect(f.jobRun.findMany.mock.calls[2][0].where.id).toBeUndefined();
  });

  it("starts immediately, avoids overlapping scans and stops on worker closure", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let resolve!: () => void;
      const waiting = new Promise<void>(done => { resolve = done; });
      f.jobRun.findMany.mockImplementationOnce(async () => { await waiting; return []; });
      const stop = startDecisionRecovery(f.db, f.jobs, policy, f.onError);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.jobRun.findMany).toHaveBeenCalledOnce();
      resolve();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.queue.add).toHaveBeenCalledOnce();
      stop();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.jobRun.findMany).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("missing decision delivery after SQL claim", () => {
  const work = (state: "running" | "pending" = "running", job: typeof apply | typeof live = apply) =>
    fixture({ ...receipt(job), status: state, startedAt: new Date(Date.now() - 180_000),
      attemptCount: state === "running" ? 1 : 2, lastError: state === "running" ? null : "handler_failed" });

  for (const job of [apply, live]) for (const state of ["running", "pending"] as const) {
    it("reserves only the remaining SQL attempts for a missing " + job.name + " while " + state, async () => {
      const f = work(state, job);
      const previous = structuredClone(f.row);
      await Promise.all([f.interrupted(), interruptedDecisionRecoveryPass(f.db, f.jobs, policy, f.onError)()]);
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(job.name, job.payload, expect.objectContaining({
        attempts: 3 - previous.attemptCount, jobId: normalizeBullMqJobId(job.idempotencyKey)
      }));
      expect(f.row).toEqual({ ...previous, lastError: "decision_redelivered" });
      f.retained.clear();
      await f.interrupted();
      expect(f.queue.add).toHaveBeenCalledOnce();
      expect(f.retry).not.toHaveBeenCalled();
    });
  }

  it.each(["missing", "substituted", "unproven", "exact"])(
    "requires an exact linked projection and existing Live Doc receipt after the parent link commit (%s)", async fault => {
      const f = work();
      f.proposal.acceptedBrainVersionId = versionId;
      const child = receipt(live);
      if (fault !== "missing") f.rows.push(child);
      if (fault === "substituted") child.payloadJson = { ...live.payload, actorUserId: randomUUID() };
      if (fault === "unproven") f.version.payloadJson.recentAcceptedChanges[0].title = "Other";
      await f.interrupted();
      expect(f.queue.add).toHaveBeenCalledTimes(fault === "exact" ? 1 : 0);
      expect(f.jobRun.upsert).not.toHaveBeenCalled();
      expect(f.specChangeProposal.updateMany).not.toHaveBeenCalled();
    });

  it.each(["terminal", "retained", "age", "exhausted", "different attempt", "withdrawal", "shutdown"])(
    "preserves a %s receipt through recheck", async condition => {
      const f = work();
      const controller = new AbortController();
      if (condition === "age") f.row.startedAt = new Date();
      if (condition === "exhausted") f.row.attemptCount = 3;
      if (condition === "retained") {
        const id = normalizeBullMqJobId(apply.idempotencyKey);
        f.retained.set(id, { name: apply.name, data: apply.payload, id, getState: async () => "failed", retry: f.retry });
      }
      if (condition === "terminal" || condition === "different attempt") f.queue.getJob.mockImplementationOnce(async () => {
        if (condition === "terminal") f.row.status = "failed";
        else f.row.attemptCount++;
        return undefined;
      });
      if (condition === "withdrawal" || condition === "shutdown") {
        f.queue.getJob.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
          if (condition === "shutdown") controller.abort();
          else f.project.findFirst.mockResolvedValue(null as never);
          return undefined;
        });
      }
      await interruptedDecisionRecoveryPass(f.db, f.jobs, policy, f.onError, controller.signal)();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.retry).not.toHaveBeenCalled();
    });

  it("ends a failed handoff without resetting the original attempt or saving broker details", async () => {
    const f = work();
    f.queue.add.mockRejectedValueOnce(new Error("sensitive details"));
    await f.interrupted();
    await f.interrupted();
    expect(f.queue.add).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ status: "failed", attemptCount: 1, lastError: "dispatch_failed" });
    expect(f.row.finishedAt).toBeInstanceOf(Date);
    expect(f.onError).toHaveBeenCalledExactlyOnceWith();
  });

  it("does not let the reissue increase a broker's configured attempt ceiling", async () => {
    const f = work();
    for (const count of [-1, 1.5, 3, 4]) {
      await expect(f.jobs.enqueueProjection(apply, false, undefined, count))
        .rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
    }
    expect(f.queue.add).not.toHaveBeenCalled();
  });
});
