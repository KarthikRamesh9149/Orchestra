import { randomUUID } from "node:crypto";
import { proposalDigest } from "../src/lib/retrieval/lineage-digest.js";
import { isDeepStrictEqual } from "node:util";
import type { JobRun, PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../src/types/index.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { issueBrainRefresh, issueSourceRefresh } from "../src/lib/jobs/source-refresh.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { JobNames, type BrainStage } from "../src/lib/jobs/types.js";
import { BullMqDispatcher, normalizeBullMqJobId, registerWorker, runSharedJob, type WorkerJobDescriptor } from "../src/lib/jobs/queue.js";
import { DocumentService } from "../src/modules/documents/service.js";
import { ChangeProposalService } from "../src/modules/changes/service.js";
import { liveDocProjection, stageDecisionProjection } from "../src/modules/changes/decision-projection.js";

const worker = vi.hoisted(() => ({ process: null as unknown as (job: WorkerJobDescriptor) => Promise<void> }));
vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("bullmq", () => ({
  Queue: class {},
  Worker: class {
    constructor(_name: string, callback: typeof worker.process) { worker.process = callback; }
  }
}));

const projectId = randomUUID();
const proposalId = randomUUID();
const applied = { versionId: randomUUID(), acceptedBy: randomUUID() };
const apply = { name: JobNames.applyAcceptedChange, idempotencyKey: "apply-change:" + proposalId, payload: { projectId, proposalId } };
const live = liveDocProjection(projectId, proposalId, applied.acceptedBy, applied.versionId);

function productPayload(proposal: { id: string; title: string; summary: string }) {
  return { whatTheProductIs: "Example", whoItIsFor: [], mainFlows: [], modules: [], constraints: [], integrations: [],
    unresolvedAreas: [], acceptedDecisions: [], evidenceRefs: [],
    recentAcceptedChanges: [{ proposalId: proposal.id, title: proposal.title, summary: proposal.summary }],
    __lineage: { v: 1, refs: [{ kind: "change_proposal", id: proposal.id, hash: proposalDigest(proposal, []) }] } };
}

function fixture(target = apply as typeof apply | typeof live) {
  const { name, payload, idempotencyKey } = target;
  const row: JobRun = {
    id: randomUUID(), jobType: name, payloadJson: { ...payload }, idempotencyKey, attemptCount: 4, status: "failed",
    startedAt: new Date(), finishedAt: new Date(), scheduledAt: new Date(), createdAt: new Date(), lastError: "handler_failed"
  };
  let exists = true;
  const read = () => exists ? structuredClone(row) : null;
  const jobRun = {
    findUnique: vi.fn(async () => read()),
    upsert: vi.fn(async () => read()),
    updateMany: vi.fn(async ({ where, data }) => {
      for (const [key, filter] of Object.entries(where)) {
        const actual = Reflect.get(row, key);
        if (filter && typeof filter === "object" && "in" in filter && Array.isArray(filter.in)) {
          if (!filter.in.includes(actual)) return { count: 0 };
        } else if (!isDeepStrictEqual(actual, filter && typeof filter === "object" && "equals" in filter ? filter.equals : filter)) {
          return { count: 0 };
        }
      }
      const attemptCount = data.attemptCount?.increment ? row.attemptCount + data.attemptCount.increment : row.attemptCount;
      Object.assign(row, data, { attemptCount });
      return { count: 1 };
    })
  };
  const accepted = { id: proposalId, projectId, status: "accepted", acceptedBy: applied.acceptedBy, acceptedAt: new Date(),
    acceptedBrainVersionId: target === live ? applied.versionId : null };
  const entry = { ...accepted, title: "Release", summary: "Keep the review", links: [] };
  const payloadJson = productPayload(entry);
  const specChangeProposal = { findFirst: vi.fn(async () => ({ ...entry, acceptedBrainVersion: { payloadJson } })) };
  const lock = vi.fn(async (query: TemplateStringsArray, ...args: unknown[]) => {
    const [id, type, key, body] = args;
    if (!exists || row.id !== id || row.jobType !== type || row.idempotencyKey !== key ||
        !isDeepStrictEqual(JSON.parse(String(body)), row.payloadJson)) return [];
    if (query.join("?").includes("FOR SHARE")) return row.attemptCount === args[4] ? [{ status: row.status }] : [];
    expect(query.join("?")).toContain("FOR NO KEY UPDATE");
    return [{ status: row.status, attempts: row.attemptCount, fault: row.lastError,
      started: row.startedAt, finished: row.finishedAt }];
  });
  const db = { jobRun, specChangeProposal, $queryRaw: lock,
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => Promise<unknown>) => fn(db))
  } as unknown as PrismaClient;
  const env = { QUEUE_MODE: "bullmq", JOB_DEFAULT_ATTEMPTS: 4, JOB_DEFAULT_BACKOFF_MS: 1000 } as AppContext["env"];
  const jobs = new BullMqDispatcher("redis://unused", "synthetic", env);
  const retained = {
    name: name as string, data: { ...payload } as object, id: normalizeBullMqJobId(idempotencyKey),
    getState: vi.fn().mockResolvedValue("failed"), retry: vi.fn(async () => {})
  };
  const queue = { getJob: vi.fn().mockResolvedValue(retained), add: vi.fn() };
  Object.assign(jobs, { queue });
  const dispatch = async () => {
    const send = await stageDecisionProjection(db, jobs, projectId, proposalId, true, target === live ? applied : undefined);
    await send?.(db);
  };
  const run = vi.fn(async () => {});
  registerWorker({
    prisma: db, env, jobs, logger: { info: vi.fn(), error: vi.fn() },
    telemetry: { increment: vi.fn(), observeDuration: vi.fn() }
  } as unknown as AppContext, "synthetic", { [name]: run });
  const process = (attemptsMade = 3) => worker.process({ ...retained, attemptsMade, opts: { attempts: 4 } });
  return { db, jobs, jobRun, specChangeProposal, row, payloadJson, queue, retained, dispatch, run, process, lock, omit: () => { exists = false; } };
}

for (const target of [apply, live]) {
  describe("shared projection recovery for " + target.name, () => {
    it.each(["failed", "dead", "completed", "running", "backoff", "redelivered", "replaced", "payload"])(
      "withholds the delayed first send after recovery left a missing %s delivery", async state => {
        const f = fixture(target);
        Object.assign(f.row, { status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null });
        const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, false, target === live ? applied : undefined);
        expect(send).toBeDefined();
        if (state === "replaced") f.row.id = randomUUID();
        else if (state === "payload") f.row.payloadJson = { ...target.payload, substituted: true };
        else {
          const status = state === "backoff" || state === "redelivered" ? "pending" : state;
          Object.assign(f.row, { status, attemptCount: state === "failed" ? 4 : 1, startedAt: new Date(),
            finishedAt: ["failed", "dead", "completed"].includes(status) ? new Date() : null,
            lastError: state === "redelivered" ? "decision_redelivered" :
              state === "backoff" || state === "failed" ? "handler_failed" : null });
        }
        const before = structuredClone(f.row);
        f.queue.getJob.mockResolvedValueOnce(undefined);
        f.retained.getState.mockResolvedValue("waiting");
        const result = send!(f.db);
        if (state === "replaced" || state === "payload" || state === "dead") {
          await expect(result).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
        } else if (state === "failed") {
          await expect(result).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
        } else await result;
        expect(f.queue.add).not.toHaveBeenCalled();
        expect(f.retained.retry).not.toHaveBeenCalled();
        expect(f.jobRun.updateMany).not.toHaveBeenCalled();
        expect(f.row).toEqual(before);
      });
    it.each(["waiting", "paused"])("locks a fresh foreground send through its %s handoff", async state => {
      const f = fixture(target);
      Object.assign(f.row, { status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null });
      const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, false, target === live ? applied : undefined);
      f.queue.getJob.mockResolvedValueOnce(undefined);
      f.retained.getState.mockResolvedValue(state);
      await send!(f.db);
      expect(f.db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted", timeout: 30_000 });
      expect(f.lock).toHaveBeenCalledBefore(f.queue.getJob);
      expect(f.queue.add).toHaveBeenCalledExactlyOnceWith(target.name, target.payload, expect.objectContaining({
        jobId: f.retained.id, attempts: 4
      }));
      expect(f.retained.retry).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });
    it.each(["add", "retry"])("rechecks the reservation after a broker wait before %s", async action => {
      const f = fixture(target);
      if (action === "add") {
        Object.assign(f.row, { status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null });
        f.queue.getJob.mockImplementationOnce(async () => {
          Object.assign(f.row, { status: "failed", attemptCount: 4, lastError: "handler_failed" });
          return undefined;
        });
      } else {
        f.retained.getState.mockImplementationOnce(async () => { f.row.attemptCount++; return "failed"; });
      }
      const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, action === "retry",
        target === live ? applied : undefined);
      await expect(send!(f.db)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.retained.retry).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });
    it("never lets an initial upsert adopt a preexisting exhausted row", async () => {
      const f = fixture(target);
      f.queue.getJob.mockResolvedValueOnce(undefined);
      const before = structuredClone(f.row);
      await expect((async () => {
        const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, false, target === live ? applied : undefined);
        await send?.(f.db);
      })()).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.row).toEqual(before);
    });
    it("refuses an old explicit retry when another attempt already failed", async () => {
      const f = fixture(target);
      const send = await stageDecisionProjection(f.db, f.jobs, projectId, proposalId, true, target === live ? applied : undefined);
      f.row.attemptCount++;
      const before = structuredClone(f.row);
      await expect(send!(f.db)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.retained.retry).not.toHaveBeenCalled();
      expect(f.row).toEqual(before);
    });
    it.each([0, 3])("denies a stale delivery at broker attempt %i until explicit SQL rearm", async attemptsMade => {
      const f = fixture(target);
      const before = structuredClone(f.row);
      await expect(f.process(attemptsMade)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.run).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
      expect(f.row).toEqual(before);
      await f.dispatch();
      await f.process(0);
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 5 });
    });
    it("rejects terminal failure during approval lookup at the originally pending attempt count", async () => {
      const f = fixture(target);
      await f.dispatch();
      const previous = f.specChangeProposal.findFirst.getMockImplementation()!;
      f.specChangeProposal.findFirst.mockImplementationOnce(async () => {
        Object.assign(f.row, { status: "failed", finishedAt: new Date(), lastError: "dispatch_failed" });
        return previous();
      });
      await expect(f.process(0)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.run).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({ status: "failed", attemptCount: 4, lastError: "dispatch_failed" });
    });
    it("retries the exact retained failure instead of adding a duplicate id", async () => {
      const f = fixture(target);
      await f.dispatch();
      expect(f.retained.retry).toHaveBeenCalledWith("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({ status: "pending", attemptCount: 4, lastError: null });
    });
    it("reconciles an exact completed legacy queue record without replay", async () => {
      const f = fixture(target);
      f.row.status = "pending";
      f.retained.getState.mockResolvedValue("completed");
      await f.dispatch();
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 4, lastError: null });
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.retained.retry).not.toHaveBeenCalled();
    });
    it.each(["waiting", "paused", "delayed", "active", "prioritized"])("leaves an existing %s worker alone", async state => {
      const f = fixture(target);
      f.row.status = state === "active" ? "running" : "pending";
      f.retained.getState.mockResolvedValue(state);
      await f.dispatch();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.retained.retry).not.toHaveBeenCalled();
    });
    it("rejects a substituted Redis winner after a missing-id race", async () => {
      const f = fixture(target);
      f.queue.getJob.mockResolvedValueOnce(undefined);
      f.retained.data = { ...target.payload, projectId: randomUUID() };
      await expect(f.dispatch()).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });
    it("recovers an evicted failure only from the committed ledger", async () => {
      const f = fixture(target);
      f.queue.getJob.mockResolvedValueOnce(undefined);
      f.retained.getState.mockResolvedValue("waiting");
      await f.dispatch();
      expect(f.queue.add).toHaveBeenCalledWith(target.name, target.payload, expect.objectContaining({ jobId: f.retained.id }));
      expect(f.row.status).toBe("pending");
    });
    it("does not invent jobs when imported history lacks a committed projection", async () => {
      const f = fixture(target);
      f.omit();
      await f.dispatch();
      expect(f.jobRun.upsert).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.queue.getJob).not.toHaveBeenCalled();
    });
    it.each(["payload", "name", "id", "ledger", "ledgerType"])("denies mismatched %s without rewriting evidence", async kind => {
      const f = fixture(target);
      if (kind === "payload") f.retained.data = { ...target.payload, projectId: randomUUID() };
      if (kind === "name") f.retained.name = JobNames.parseDocument;
      if (kind === "id") f.retained.id += "|other";
      if (kind === "ledger") f.row.payloadJson = { ...target.payload, extraField: "unexpected" };
      if (kind === "ledgerType") f.row.jobType = JobNames.parseDocument;
      await expect(f.dispatch()).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
      expect(f.retained.retry).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.row.status).toBe("failed");
    });
    it("preserves the terminal ledger and a deliberate dead-letter", async () => {
      const f = fixture(target);
      f.row.status = "completed";
      await f.dispatch();
      f.row.status = "dead";
      await expect(f.dispatch()).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.queue.getJob).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
    });
    it("accepts a racing retry only after checking its new state", async () => {
      const f = fixture(target);
      f.retained.getState.mockResolvedValueOnce("failed").mockResolvedValueOnce("active");
      f.retained.retry.mockRejectedValueOnce(new Error("other retry won"));
      await f.dispatch();
      expect(f.queue.getJob).toHaveBeenCalledTimes(2);
      expect(f.queue.add).not.toHaveBeenCalled();
    });
    it("leaves failed ledger intact after an unresolved Redis error", async () => {
      const f = fixture(target);
      f.retained.retry.mockRejectedValueOnce(new Error("Redis unavailable"));
      await expect(f.dispatch()).rejects.toThrow();
      expect(f.row.status).toBe("failed");
    });
    it("preserves a newer worker acknowledgment during dispatch", async () => {
      const f = fixture(target);
      f.retained.retry.mockImplementationOnce(async () => { f.row.status = "completed"; f.row.attemptCount++; });
      await f.dispatch();
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 5 });
    });
    it("accepts a concurrent sender acknowledgment while claiming the same attempt", async () => {
      const f = fixture(target);
      // The sender holds the receipt lock while Redis makes the job visible.
      const previous = f.lock.getMockImplementation()!;
      f.lock.mockImplementationOnce(async (query, ...args) => {
        expect(query.join("?")).toContain("FOR SHARE");
        Object.assign(f.row, { status: "pending", lastError: null, startedAt: null, finishedAt: null });
        return previous(query, ...args);
      });
      await f.process();
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 5 });
    });
    it("suppresses a fast delivery when the sender reconciled a retained completion", async () => {
      const f = fixture(target);
      const previous = f.lock.getMockImplementation()!;
      f.lock.mockImplementationOnce(async (query, ...args) => {
        f.row.status = "completed";
        return previous(query, ...args);
      });
      await f.process();
      expect(f.run).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });
    it("refuses to claim after the ledger was canceled during approval lookup", async () => {
      const f = fixture(target);
      await f.dispatch();
      const previous = f.specChangeProposal.findFirst.getMockImplementation()!;
      f.specChangeProposal.findFirst.mockImplementationOnce(async () => {
        f.row.status = "dead";
        return previous();
      });
      await expect(f.process()).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
      expect(f.run).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({ status: "dead", attemptCount: 4 });
    });
    it("completes one exact ledger attempt, and suppresses a replay", async () => {
      const f = fixture(target);
      await f.dispatch();
      await f.process();
      expect(f.specChangeProposal.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
        projectId, id: proposalId, project: { status: "active" }, status: "accepted", acceptedAt: { not: null },
        ...(target === live && { acceptedBrainVersionId: applied.versionId,
          acceptedBrainVersion: { projectId, artifactType: "product_brain", status: { in: ["accepted", "superseded"] },
            acceptedAt: { not: null } }, acceptedBy: applied.acceptedBy })
      }) }));
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 5, lastError: null });
      expect(f.row.finishedAt).toBeInstanceOf(Date);
      await f.process();
      expect(f.run).toHaveBeenCalledOnce();
    });
    it("records transient and final failures without copying exception data", async () => {
      const f = fixture(target);
      await f.dispatch();
      f.run.mockRejectedValue(new Error("private exception details"));
      await expect(f.process(0)).rejects.toThrow();
      expect(f.row).toMatchObject({ status: "pending", attemptCount: 5, finishedAt: null });
      await expect(f.process()).rejects.toThrow();
      expect(f.row).toMatchObject({ status: "failed", attemptCount: 6, lastError: "handler_failed" });
    });
    it("cannot overwrite a newer completion with an older failed attempt", async () => {
      const f = fixture(target);
      await f.dispatch();
      f.run.mockImplementation(async () => {
        f.row.attemptCount++;
        f.row.status = "completed";
        f.row.lastError = null;
        throw new Error("late failure");
      });
      await expect(f.process()).rejects.toThrow();
      expect(f.row).toMatchObject({ status: "completed", attemptCount: 6, lastError: null });
    });
    it.each(["ledger", "queue id", "payload", "approval", "dead"])("blocks execution on an unproven %s", async kind => {
      const f = fixture(target);
      Object.assign(f.row, { status: "pending", startedAt: null, finishedAt: null, lastError: null });
      if (kind === "ledger") f.omit();
      if (kind === "queue id") f.retained.id += "|wrong";
      if (kind === "payload") f.retained.data = { ...target.payload, projectId: randomUUID() };
      if (kind === "approval") f.specChangeProposal.findFirst.mockResolvedValue(null as never);
      if (kind === "dead") f.row.status = "dead";
      await expect(f.process()).rejects.toThrow();
      expect(f.run).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });
  });
}

function linkedService(versionId: string | null) {
  const f = fixture(live);
  const orgId = randomUUID();
  const actor = randomUUID(); // Different from the historical approver.
  const proposal = {
    id: proposalId, projectId, title: "Release", summary: "Keep the review", acceptedBrainVersionId: versionId, status: "accepted", acceptedBy: applied.acceptedBy,
    acceptedAt: new Date(), updatedAt: new Date(), links: [], sourceMessageCount: 0, decisionRecordId: null, decisionRecord: null
  };
  const version = { id: applied.versionId, projectId, artifactType: "product_brain", status: "accepted",
    acceptedAt: new Date(), payloadJson: productPayload(proposal) };
  const project = { id: projectId, orgId };
  const updateMany = vi.fn(async () => {
    proposal.acceptedBrainVersionId = version.id;
    return { count: 1 };
  });
  const committed = vi.fn();
  Object.assign(f.db, {
    project: { findUnique: vi.fn(async () => project), findUniqueOrThrow: vi.fn(async () => project) },
    projectMember: { findFirst: vi.fn(async () => ({ projectRole: "manager", project })) },
    specChangeProposal: {
      findFirst: vi.fn(async () => ({ ...proposal })), findFirstOrThrow: vi.fn(async () => ({ ...proposal })), updateMany
    },
    artifactVersion: { findFirst: vi.fn(async () => version) },
    $queryRaw: vi.fn(async (query: TemplateStringsArray, ...args: unknown[]) => {
      const sql = query.join(" ");
      if (sql.includes("FROM job_runs")) return f.lock(query, ...args);
      return sql.includes("FROM artifact_versions") ? [version] : [{ id: randomUUID(), projectRole: "manager", isActive: true }];
    }),
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => Promise<unknown>) => {
      const result = await fn(f.db);
      committed();
      return result;
    })
  });
  const generateProductBrain = vi.fn(async () => version);
  const service = new ChangeProposalService(f.db, f.jobs, {
    ensureProjectMemberCanUseSocrates: vi.fn(), ensureProjectTruthApprover: vi.fn()
  } as never, { generateProductBrain } as never, {} as never);
  return { ...f, service, actor, proposal, version, committed, updateMany, generateProductBrain };
}

describe("shared approval service handoff", () => {
  it.each(["new", "existing", "retry"])("blocks an unrelated published body on %s application", async path => {
    const f = linkedService(path === "new" ? null : applied.versionId);
    f.version.payloadJson.recentAcceptedChanges[0].proposalId = randomUUID();
    await expect(path === "retry" ? f.service.accept(projectId, proposalId, f.actor) :
      f.service.applyAcceptedProposal(projectId, proposalId)).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
    expect(f.queue.getJob).not.toHaveBeenCalled();
    expect(f.updateMany).not.toHaveBeenCalled();
  });

  it("rechecks physical storage after generation before committing the pointer", async () => {
    const f = linkedService(null);
    const built = structuredClone(f.version);
    f.generateProductBrain.mockImplementationOnce(async () => {
      f.version.payloadJson.recentAcceptedChanges = [];
      return built;
    });
    await expect(f.service.applyAcceptedProposal(projectId, proposalId)).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
    expect(f.updateMany).not.toHaveBeenCalled();
    expect(f.jobRun.upsert).not.toHaveBeenCalled();
    expect(f.queue.getJob).not.toHaveBeenCalled();
  });

  it.each(["pin", "text", "omission", "duplicate"])("denies a retained live job with a false %s", async fault => {
    const f = fixture(live);
    Object.assign(f.row, { status: "pending", startedAt: null, finishedAt: null, lastError: null });
    const rows = f.payloadJson.recentAcceptedChanges;
    if (fault === "pin") f.payloadJson.__lineage.refs[0].hash = "stale";
    if (fault === "text") rows[0].summary = "Invented approval";
    if (fault === "omission") rows.length = 0;
    if (fault === "duplicate") rows.push({ ...rows[0] });
    await expect(f.process()).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
    expect(f.run).not.toHaveBeenCalled();
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
  });

  it("repairs an exhausted Live Doc from an authorized duplicate acceptance without repeating application", async () => {
    const f = linkedService(applied.versionId);
    await f.service.accept(projectId, proposalId, f.actor);
    expect(f.jobRun.findUnique).toHaveBeenCalledWith({ where: { idempotencyKey: live.idempotencyKey } });
    expect(f.committed).toHaveBeenCalledBefore(f.queue.getJob);
    expect(f.retained.retry).toHaveBeenCalledOnce();
    expect(f.updateMany).not.toHaveBeenCalled();
    expect(f.generateProductBrain).not.toHaveBeenCalled();
  });

  it("commits the version and follow-on together, then recovers a lost dispatch on worker replay", async () => {
    const f = linkedService(null);
    Object.assign(f.row, { status: "pending", attemptCount: 0, startedAt: null, finishedAt: null, lastError: null });
    f.queue.getJob.mockRejectedValueOnce(new Error("offline"));
    await expect(f.service.applyAcceptedProposal(projectId, proposalId)).rejects.toThrow("offline");
    expect(f.proposal.acceptedBrainVersionId).toBe(applied.versionId);
    expect(f.updateMany).toHaveBeenCalledBefore(f.committed);
    expect(f.jobRun.upsert).toHaveBeenCalledBefore(f.committed);
    expect(f.committed).toHaveBeenCalledBefore(f.queue.getJob);
    expect(f.row).toMatchObject({ status: "failed", lastError: "dispatch_failed" });
    await f.service.applyAcceptedProposal(projectId, proposalId);
    expect(f.retained.retry).toHaveBeenCalledOnce();
    expect(f.row.status).toBe("pending");
    expect(f.updateMany).toHaveBeenCalledOnce();
    expect(f.generateProductBrain).toHaveBeenCalledOnce();
  });
});

// A source refresh's issuance key and the eventual content digest can differ.
const source = { name: JobNames.generateSourcePackage, payload: { projectId },
  idempotencyKey: "source-package:" + projectId + ":a179fd9591ef2908" } as const;
function sourceDelivery() {
  const f = fixture();
  Object.assign(f.row, { status: "pending", jobType: source.name, payloadJson: { ...source.payload },
    idempotencyKey: source.idempotencyKey, attemptCount: 0 });
  Object.assign(f.retained, { name: source.name, data: { ...source.payload }, id: normalizeBullMqJobId(source.idempotencyKey) });
  const generate = vi.fn(async () => ({}));
  const context = { services: { brainService: { generateSourcePackage: generate } }, prisma: f.db,
    env: { QUEUE_MODE: "bullmq" }, logger: { info: vi.fn(), error: vi.fn() },
    telemetry: { increment: vi.fn(), observeDuration: vi.fn() } } as unknown as AppContext;
  const handlers = createJobHandlers(context);
  const different = vi.fn();
  registerWorker(context, "synthetic", { [source.name]: handlers[source.name], [JobNames.parseDocument]: different });
  const issue = () => issueBrainRefresh(f.db, f.jobs, source, { retry: true });
  return { ...f, generate, different, issue, logger: context.logger };
}

describe("shared source refresh receipt", () => {
  it.each(["credential_revoked", "handler_failed"])("keeps only a reviewed error code in worker failure outputs for %s", async code => {
    const f = sourceDelivery();
    const marker = "private fixture text";
    const err = Object.assign(new Error(marker), {
      cause: { response: marker }, code: code === "handler_failed" ? marker : code
    });
    f.generate.mockRejectedValueOnce(err);
    const rejected = await f.process(3).catch(error => error);
    expect(rejected.code).toBe(code);
    expect(rejected.message).toBe(code);
    expect(rejected.stack).toBeUndefined();
    expect(rejected.cause).toBeUndefined();
    expect(f.row.lastError).toBe(code);
    expect(JSON.stringify(vi.mocked(f.logger.error).mock.calls)).not.toContain(marker);
  });

  it("retries the exact retained failure without resetting its attempt history", async () => {
    const f = sourceDelivery();
    f.row.status = "failed";
    f.row.attemptCount = 7;
    await expect(issueSourceRefresh(f.db, f.jobs, projectId, source.idempotencyKey.slice(-16)))
      .rejects.toMatchObject({ code: "source_refresh_unavailable" });
    expect(f.retained.retry).not.toHaveBeenCalled();
    await f.issue();
    expect(f.retained.retry).toHaveBeenCalledWith("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
    expect(f.row).toMatchObject({ status: "pending", attemptCount: 7 });
    expect(f.queue.add).not.toHaveBeenCalled();
    await f.process();
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 8 });
    await f.issue();
    expect(f.retained.retry).toHaveBeenCalledOnce();
    expect(f.generate).toHaveBeenCalledOnce();
  });

  it("keeps a failed receipt unchanged if its explicit Redis retry fails", async () => {
    const f = sourceDelivery();
    Object.assign(f.row, { status: "failed", attemptCount: 4, lastError: "handler_failed" });
    const before = structuredClone(f.row);
    f.retained.retry.mockRejectedValueOnce(new Error("unavailable"));
    await expect(f.issue()).rejects.toThrow();
    expect(f.row).toEqual(before);
  });

  it("does not automatically restart a failed Redis delivery even before SQL settlement", async () => {
    const f = sourceDelivery();
    await expect(issueSourceRefresh(f.db, f.jobs, projectId, source.idempotencyKey.slice(-16)))
      .rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
    expect(f.retained.retry).not.toHaveBeenCalled();
    expect(f.row.status).toBe("pending");
  });

  it("reconciles a legacy pending receipt only against the exact successful Redis record", async () => {
    const f = sourceDelivery();
    f.retained.getState.mockResolvedValue("completed");
    f.retained.data = { projectId: randomUUID() };
    await expect(f.issue()).rejects.toThrow();
    expect(f.row.status).toBe("pending");
    f.retained.data = source.payload;
    await f.issue();
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 0, lastError: null });
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("verifies the actual Redis winner even when a fresh add appeared successful", async () => {
    const f = sourceDelivery();
    f.queue.getJob.mockResolvedValueOnce(null);
    f.retained.name = JobNames.generateLiveDoc;
    await expect(f.issue()).rejects.toThrow();
    expect(f.queue.add).toHaveBeenCalledWith(source.name, source.payload,
      expect.objectContaining({ jobId: normalizeBullMqJobId(source.idempotencyKey) }));
    expect(f.row.status).toBe("pending");
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
  });

  it("keeps newer worker success when a duplicate sender loses its connection", async () => {
    const f = sourceDelivery();
    f.queue.getJob.mockImplementationOnce(async () => {
      f.row.status = "completed";
      f.row.attemptCount++;
      throw new Error("disconnected");
    });
    await expect(f.issue()).rejects.toThrow("disconnected");
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 1 });
  });

  it("never dispatches a source whose SQL row was already claimed for another scope", async () => {
    const f = sourceDelivery();
    f.row.payloadJson = { projectId: randomUUID() };
    await expect(f.issue()).rejects.toMatchObject({ code: "source_refresh_mismatch" });
    expect(f.queue.getJob).not.toHaveBeenCalled();
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
  });

  it("passes the SQL-backed original identity and closes exactly one attempt even on redelivery", async () => {
    const f = sourceDelivery();
    await f.process();
    expect(f.row).toMatchObject({ status: "completed", idempotencyKey: source.idempotencyKey, attemptCount: 1, lastError: null });
    expect(f.generate).toHaveBeenCalledWith(projectId, null, { ...source, claim: { id: f.row.id, attemptCount: 1 } });
    expect(f.jobRun.findUnique).toHaveBeenCalledWith({ where: { idempotencyKey: source.idempotencyKey } });
    expect(f.jobRun.updateMany).toHaveBeenCalledTimes(2);
    await f.process();
    expect(f.generate).toHaveBeenCalledOnce();
    expect(f.row.attemptCount).toBe(1);
  });

  it("retains the same issuer through backoff, terminal failure and explicit retry", async () => {
    const f = sourceDelivery();
    f.generate.mockRejectedValueOnce(new Error("private fixture")).mockRejectedValueOnce(new Error("private fixture"));
    await expect(f.process(0)).rejects.toThrow();
    expect(f.row).toMatchObject({ status: "pending", attemptCount: 1, lastError: "handler_failed" });
    await expect(f.process(3)).rejects.toThrow();
    expect(f.row).toMatchObject({ status: "failed", attemptCount: 2, lastError: "handler_failed" });
    await expect(f.process(0)).rejects.toMatchObject({ code: "proposal_projection_retry_unavailable" });
    await f.issue();
    await f.process(0);
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 3, lastError: null, idempotencyKey: source.idempotencyKey });
  });

  it.each(["missing", "digest", "suffix", "name", "tenant", "extra", "dead", "type", "key", "data"])(
    "rejects a bad %s before touching any source or ledger attempt", async fault => {
      const f = sourceDelivery();
      if (fault === "missing") f.omit();
      if (fault === "digest") f.retained.id = f.retained.id.slice(0, -1) + "x";
      if (fault === "suffix") f.retained.id += "|spoof";
      if (fault === "name") f.retained.name = JobNames.parseDocument;
      if (fault === "tenant") f.retained.data = { projectId: randomUUID() };
      if (fault === "extra") f.retained.data = { projectId, idempotencyKey: source.idempotencyKey };
      if (fault === "dead") f.row.status = "dead";
      if (fault === "type") f.row.jobType = JobNames.generateLiveDoc;
      if (fault === "key") f.row.idempotencyKey += "0";
      if (fault === "data") f.row.payloadJson = { projectId: randomUUID() };
      await expect(f.process()).rejects.toThrow();
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.different).not.toHaveBeenCalled();
      expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    });

  it("never acknowledges over another attempt even when the old handler returns success", async () => {
    const f = sourceDelivery();
    f.generate.mockImplementationOnce(async () => { f.row.attemptCount++; return {}; });
    await expect(f.process()).rejects.toThrow();
    expect(f.row).toMatchObject({ attemptCount: 2, status: "running" });
  });
});

const parentId = randomUUID();
const children: BrainStage[] = [
  { name: JobNames.generateClarifiedBrief, payload: { projectId },
    idempotencyKey: jobKeys.generateClarifiedBrief(projectId, parentId) },
  { name: JobNames.generateBrainGraph, payload: { projectId },
    idempotencyKey: jobKeys.generateBrainGraph(projectId, parentId) },
  { name: JobNames.generateProductBrain, payload: { projectId },
    idempotencyKey: jobKeys.generateProductBrain(projectId, "1234567890abcdef") },
  { name: JobNames.generateLiveDoc, payload: { projectId, actorUserId: null, reason: "product_brain_accepted" },
    idempotencyKey: jobKeys.generateLiveDoc(projectId, parentId + ":product_brain_accepted") }
];
for (const child of children) {
  it("recovers only the exact retained producer for " + child.name, async () => {
    const f = fixture();
    const id = normalizeBullMqJobId(child.idempotencyKey);
    const run = vi.fn();
    Object.assign(f.row, { jobType: child.name, idempotencyKey: child.idempotencyKey, status: "failed",
      attemptCount: 4, payloadJson: child.payload });
    Object.assign(f.retained, { name: child.name, data: child.payload, id });
    registerWorker({ env: { QUEUE_MODE: "bullmq" }, prisma: f.db, logger: { info: vi.fn(), error: vi.fn() },
      telemetry: { increment: vi.fn(), observeDuration: vi.fn() } } as unknown as AppContext,
      "synthetic", { [child.name]: run });
    await expect(issueBrainRefresh(f.db, f.jobs, child)).rejects.toMatchObject({ code: "source_refresh_unavailable" });
    expect(f.retained.retry).not.toHaveBeenCalled();
    await issueBrainRefresh(f.db, f.jobs, child, { retry: true });
    expect(f.retained.retry).toHaveBeenCalledOnce();
    expect(f.row.status).toBe("pending");
    await expect(worker.process({ name: child.name, data: child.payload, id: id + "|suffix" })).rejects.toThrow();
    await expect(worker.process({ name: child.name, data: { ...child.payload, claim: {} }, id })).rejects.toThrow();
    expect(f.row.attemptCount).toBe(4);
    expect(run).not.toHaveBeenCalled();
    await f.process();
    await f.process();
    expect(run).toHaveBeenCalledExactlyOnceWith(child.payload, { ...child, claim: { id: f.row.id, attemptCount: 5 } });
    expect(f.row).toMatchObject({ status: "completed", attemptCount: 5 });
  });
}

describe("owned publication handoff", () => {
  it.each([
    { lastError: "dispatch_failed", attempts: 0, resume: true },
    { lastError: "handler_failed", attempts: 0, resume: false },
    { lastError: "dispatch_failed", attempts: 1, resume: false },
    { lastError: "handler_failed", attempts: 3, resume: false }
  ])("checks the child before automatic recovery of $lastError at $attempts", async ({ lastError, attempts, resume }) => {
    const f = fixture();
    const child = children[1];
    const issued = { ...children[0], claim: { id: randomUUID(), attemptCount: 2 } };
    Object.assign(f.row, { jobType: child.name, idempotencyKey: child.idempotencyKey,
      attemptCount: attempts, payloadJson: child.payload, lastError });
    const lock = vi.fn(async () => [{ id: issued.claim.id }]);
    Object.assign(f.db, { $queryRaw: lock, $transaction: async (fn: (tx: PrismaClient) => Promise<unknown>) => fn(f.db) });
    Object.assign(f.retained, { name: child.name, data: child.payload, id: normalizeBullMqJobId(child.idempotencyKey) });
    f.retained.getState.mockResolvedValue("waiting");
    const attempt = issueBrainRefresh(f.db, f.jobs, child, { parent: { prisma: f.db, issued } });
    if (resume) {
      await expect(attempt).resolves.toBe(true);
      expect(f.row).toMatchObject({ status: "pending", lastError: null, attemptCount: 0 });
      expect(lock).toHaveBeenCalledBefore(f.jobRun.updateMany);
    } else {
      await expect(attempt).rejects.toMatchObject({ code: "source_refresh_unavailable" });
      expect(f.row.status).toBe("failed");
      expect(f.queue.getJob).not.toHaveBeenCalled();
    }
    expect(f.retained.retry).not.toHaveBeenCalled();
  });
});

describe("shared document producer identity", () => {
  it.each([
    [JobNames.parseDocument, jobKeys.parseDocument],
    [JobNames.chunkDocument, jobKeys.chunkDocument],
    [JobNames.embedDocumentChunks, jobKeys.embedDocumentChunks]
  ] as const)("rejects forged or unissued %s jobs before their handler", async (name, key) => {
    const f = fixture();
    const handler = vi.fn();
    const context = { prisma: f.db } as AppContext;
    const data = { documentVersionId: randomUUID(), parseRevision: 1 };
    const idempotencyKey = key(data.documentVersionId, data.parseRevision);
    const id = normalizeBullMqJobId(idempotencyKey);
    const work = { name, data, id };
    Object.assign(f.row, { jobType: name, idempotencyKey, payloadJson: data, attemptCount: 0, status: "pending" });
    for (const bad of [{ ...work, id: id + "|suffix" }, { ...work, data: { ...data, unknown: true } },
      { ...work, name: JobNames.precomputeSocratesSuggestions }, { ...work, data: { ...data, parseRevision: 2 } }]) {
      await expect(runSharedJob(context, bad, handler)).rejects.toThrow();
    }
    expect(handler).not.toHaveBeenCalled();
    await runSharedJob(context, work, handler);
    expect(handler).toHaveBeenCalledExactlyOnceWith(data, undefined, undefined, {
      id: f.row.id, status: "pending", attemptCount: 0, anotherAttempt: false
    });
    f.omit();
    await expect(runSharedJob(context, work, handler)).rejects.toThrow();
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe("unclaimed shared document delivery", () => {
  for (const [name, key] of [
    [JobNames.parseDocument, jobKeys.parseDocument],
    [JobNames.chunkDocument, jobKeys.chunkDocument],
    [JobNames.embedDocumentChunks, jobKeys.embedDocumentChunks]
  ] as const) {
    const payload = { documentVersionId: randomUUID(), parseRevision: 3 };
    const idempotencyKey = key(payload.documentVersionId, payload.parseRevision);
    const stage = { name, payload, idempotencyKey };
    const fixtureForDocument = () => {
      const f = fixture();
      Object.assign(f.retained, { name, data: { ...payload }, id: normalizeBullMqJobId(idempotencyKey) });
      return f;
    };
    it("retries the exact retained unclaimed " + name + " without adding a duplicate", async () => {
      const f = fixtureForDocument();
      await expect(f.jobs.enqueueDocumentStage(stage)).resolves.toBe("scheduled");
      expect(f.retained.retry).toHaveBeenCalledWith("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      expect(f.queue.add).not.toHaveBeenCalled();
    });
    it("refuses substituted, completed and unknown retained records for " + name, async () => {
      for (const fault of ["key", "payload", "winner", "name", "completed", "unknown"]) {
        const f = fixtureForDocument();
        if (fault === "winner") f.queue.getJob.mockResolvedValueOnce(undefined);
        if (fault === "key") f.retained.id += "|new";
        if (fault === "payload" || fault === "winner") f.retained.data = { ...payload, parseRevision: 4 };
        if (fault === "name") f.retained.name = "other";
        if (fault === "completed" || fault === "unknown") f.retained.getState.mockResolvedValue(fault);
        await expect(f.jobs.enqueueDocumentStage(stage)).rejects.toThrow();
        expect(f.retained.retry).not.toHaveBeenCalled();
      }
    });
  }
});

describe("shared document receipt ownership", () => {
  function barrier() {
    let signal!: () => void;
    const open = new Promise<void>(resolve => { signal = resolve; });
    return { open, signal };
  }

  function documentFixture() {
    const f = fixture();
    const name = JobNames.parseDocument, payload = { documentVersionId: randomUUID(), parseRevision: 1 };
    const key = jobKeys.parseDocument(payload.documentVersionId, payload.parseRevision);
    Object.assign(f.row, { jobType: name, idempotencyKey: key, payloadJson: { ...payload }, status: "pending",
      startedAt: null, finishedAt: null, lastError: null, attemptCount: 0 });
    Object.assign(f.retained, { name, id: normalizeBullMqJobId(key), data: { ...payload } });
    const job = { name, id: f.retained.id, data: { ...payload }, opts: { attempts: 1 } };
    const version = { id: payload.documentVersionId, projectId, parseRevision: 1,
      document: { projectId, currentVersionId: payload.documentVersionId } };
    let reserved = false;
    const lock = vi.fn(async (query: TemplateStringsArray, ...params: unknown[]) => {
      const sql = query.join("");
      expect(sql).toContain("FROM job_runs");
      expect(sql).toContain("FOR NO KEY UPDATE");
      expect(sql).toContain("status = 'pending'");
      expect(sql).toContain("attempt_count = 0");
      if (f.row.status !== "pending" || f.row.attemptCount !== 0 ||
          ![f.row.id, key, name, JSON.stringify(f.row.payloadJson)].every(v => params.includes(v))) return [];
      reserved = true;
      return [{ id: f.row.id }];
    });
    const current = vi.fn(async (): Promise<typeof version | null> => version);
    const activeProject = vi.fn(async ({ where }): Promise<{ id: string } | null> =>
      where.id === projectId && where.status === "active" ? { id: projectId } : null);
    Object.assign(f.db, {
      project: { findUnique: activeProject },
      documentVersion: { findUnique: current, findUniqueOrThrow: vi.fn(async () => version) },
      $queryRaw: lock,
      $transaction: async (act: (db: PrismaClient) => Promise<unknown>) => {
        try { return await act(f.db); } finally { reserved = false; }
      }
    });
    const service = new DocumentService(f.db, {} as any, f.jobs, {} as any, {} as any, {} as any, {} as any, {} as any);
    const context = { prisma: f.db, services: { documentService: service } } as unknown as AppContext;
    return { ...f, payload, job, context, lock, current, activeProject, reserved: () => reserved,
      send: () => (service as any).sendDocumentJob(name, payload, key) as Promise<void>,
      process: createJobHandlers(context)[name] };
  }

  it("withholds an unclaimed document when its project is no longer active", async () => {
    const f = documentFixture();
    f.activeProject.mockResolvedValue(null);
    await expect(f.send()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.activeProject).toHaveBeenCalledWith({ where: { id: projectId, status: "active" }, select: { id: true } });
    expect(f.queue.getJob).not.toHaveBeenCalled();
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the exact unclaimed receipt reserved through the retained broker retry", async () => {
    const f = documentFixture(), reached = barrier(), release = barrier();
    f.retained.retry.mockImplementationOnce(async () => { reached.signal(); await release.open; });
    const sending = f.send();
    try {
      await Promise.race([reached.open, sending.then(() => { throw new Error("retry did not run"); })]);
      expect(f.reserved()).toBe(true);
    } finally { release.signal(); await sending; }
    expect(f.reserved()).toBe(false);
    expect(f.retained.retry).toHaveBeenCalledOnce();
    expect(f.queue.add).not.toHaveBeenCalled();
  });

  it.each(["retry", "add"])("rechecks source access after waiting on the broker before %s", async operation => {
    const f = documentFixture();
    f.queue.getJob.mockImplementationOnce(async () => {
      f.current.mockResolvedValue(null);
      return operation === "retry" ? f.retained : undefined;
    });
    await expect(f.send()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.reserved()).toBe(false);
    expect(f.current).toHaveBeenCalledTimes(2);
    expect(f.retained.retry).not.toHaveBeenCalled();
    expect(f.queue.add).not.toHaveBeenCalled();
  });

  it.each(["failure", "replacement", "different payload"])(
    "does not rearm a delivery after a concurrent %s between lookup and reservation", async change => {
      const f = documentFixture(), reached = barrier(), release = barrier();
      f.jobRun.findUnique.mockImplementationOnce(async () => {
        const seen = structuredClone(f.row);
        reached.signal();
        await release.open;
        return seen;
      });
      const sending = f.send();
      await reached.open;
      if (change === "failure") Object.assign(f.row, { status: "failed", attemptCount: 1, lastError: "handler_failed" });
      if (change === "replacement") f.row.id = randomUUID();
      if (change === "different payload") f.row.payloadJson = { ...f.payload, parseRevision: 2 };
      const winner = structuredClone(f.row);
      release.signal();
      await expect(sending).rejects.toMatchObject({ code: "source_access_changed" });
      expect(f.retained.retry).not.toHaveBeenCalled();
      expect(f.queue.add).not.toHaveBeenCalled();
      expect(f.row).toEqual(winner);
    });

  it("denies a pending worker that lost ownership before claim to a terminal failure", async () => {
    const f = documentFixture(), reached = barrier(), release = barrier();
    const handling = runSharedJob(f.context, f.job, async (...args) => {
      reached.signal();
      await release.open;
      await f.process(...args);
    });
    await reached.open;
    Object.assign(f.row, { status: "failed", attemptCount: 1, lastError: "handler_failed" });
    const winner = structuredClone(f.row);
    release.signal();
    await expect(handling).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.jobRun.updateMany).not.toHaveBeenCalled();
    expect(f.row).toEqual(winner);
  });

  it("settles an earlier executed attempt when the remaining deliveries cannot claim", async () => {
    const f = documentFixture();
    Object.assign(f.row, { status: "pending", attemptCount: 1, lastError: "handler_failed", startedAt: new Date() });
    const denied = vi.fn(async () => { throw Object.assign(new Error("private reason"), { code: "source_access_changed" }); });
    const run = (attemptsMade: number) => runSharedJob(f.context,
      { ...f.job, opts: { attempts: 3 }, attemptsMade }, denied);
    const before = structuredClone(f.row);
    await expect(run(1)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.row).toEqual(before);
    await expect(run(2)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.row).toEqual({ ...before, status: "failed", lastError: "source_access_changed", finishedAt: expect.any(Date) });
    await expect(f.send()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.retained.retry).not.toHaveBeenCalled();
  });

  it.each(["unclaimed", "replaced", "completed", "different payload"])(
    "keeps %s SQL intact after a final pre-claim failure", async state => {
      const f = documentFixture();
      if (state !== "unclaimed") f.row.attemptCount = 1;
      const reached = barrier(), release = barrier();
      const pending = runSharedJob(f.context, f.job, async () => {
        reached.signal(); await release.open; throw new Error("private reason");
      });
      await reached.open;
      if (state === "replaced") f.row.id = randomUUID();
      if (state === "completed") f.row.status = "completed";
      if (state === "different payload") f.row.payloadJson = { ...f.payload, parseRevision: 3 };
      const before = structuredClone(f.row);
      release.signal();
      await expect(pending).rejects.toThrow("private reason");
      expect(f.row).toEqual(before);
    });
});
