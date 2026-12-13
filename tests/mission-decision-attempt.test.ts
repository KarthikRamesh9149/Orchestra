import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { enqueueProjectDashboardRefreshByProjectId } from "../src/lib/dashboard/refresh.js";
import { createJobHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { normalizeBullMqJobId, runSharedJob } from "../src/lib/jobs/queue.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { proposalDigest } from "../src/lib/retrieval/lineage-digest.js";
import { liveDocProjection, stageDecisionProjection } from "../src/modules/changes/decision-projection.js";
import type { AppContext } from "../src/types/index.js";

const projectId = randomUUID(), proposalId = randomUUID(), actor = randomUUID(), versionId = randomUUID();
const apply = { name: JobNames.applyAcceptedChange, idempotencyKey: jobKeys.applyAcceptedChange(proposalId),
  payload: { projectId, proposalId } } as const;
const live = liveDocProjection(projectId, proposalId, actor, versionId);

function fixture(job: typeof apply | typeof live) {
  const proposal = { id: proposalId, projectId, status: "accepted", acceptedAt: new Date(), acceptedBy: actor,
    updatedAt: new Date(), acceptedBrainVersionId: job === live ? versionId : null, links: [],
    title: "Reference", summary: "Preserve evidence", newUnderstandingJson: { text: "Preserve evidence" },
    decisionRecord: null };
  const payloadJson = { whatTheProductIs: "Product", whoItIsFor: [], modules: [], mainFlows: [], constraints: [],
    integrations: [], unresolvedAreas: [], acceptedDecisions: [], evidenceRefs: [],
    recentAcceptedChanges: [{ proposalId, title: proposal.title, summary: proposal.summary }],
    __lineage: { v: 1, refs: [{ kind: "change_proposal", id: proposalId, hash: proposalDigest(proposal, []) }] } };
  const row = { id: randomUUID(), status: "running", attemptCount: 7, jobType: job.name,
    idempotencyKey: job.idempotencyKey, payloadJson: structuredClone(job.payload) };
  const applyAcceptedProposal = vi.fn(), refreshCurrentArtifact = vi.fn();
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const context = { prisma: {
    jobRun: { findUnique: vi.fn(async () => row), updateMany },
    specChangeProposal: { findFirst: vi.fn(async () => ({ ...proposal, acceptedBrainVersion: { payloadJson } })) }
  }, services: { changeProposalService: { applyAcceptedProposal }, liveDocService: { refreshCurrentArtifact } } } as unknown as AppContext;
  const run = (data: unknown = job.payload) => runSharedJob(context, {
    name: job.name, data, id: normalizeBullMqJobId(job.idempotencyKey), attemptsMade: 0, opts: { attempts: 3 }
  }, createJobHandlers(context)[job.name]);
  return { run, row, applyAcceptedProposal, refreshCurrentArtifact, updateMany };
}

describe("decision worker authority", () => {
  it("carries the SQL attempt and exact receipt into apply even when broker attempts reset", async () => {
    const f = fixture(apply);
    await f.run();
    expect(f.applyAcceptedProposal).toHaveBeenCalledExactlyOnceWith(projectId, proposalId, {
      ...apply, claim: { id: f.row.id, attemptCount: 8 }
    });
  });

  it("binds the pinned Brain version and current receipt to a background Live Doc publication", async () => {
    const f = fixture(live);
    await f.run();
    expect(f.refreshCurrentArtifact).toHaveBeenCalledExactlyOnceWith(projectId, null, {
      proposalId, reason: live.payload.reason, decision: { ...live, versionId, claim: { id: f.row.id, attemptCount: 8 } }
    });
  });

  for (const job of [apply, live]) {
    it("rejects a broker-supplied claim for " + job.name, async () => {
      const f = fixture(job);
      await expect(f.run({ ...job.payload, claim: { id: f.row.id, attemptCount: 8 } }))
        .rejects.toMatchObject({ code: "job_payload_invalid" });
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(f.applyAcceptedProposal).not.toHaveBeenCalled();
      expect(f.refreshCurrentArtifact).not.toHaveBeenCalled();
    });
  }
});

describe("decision handoff ownership", () => {
  const parent = { ...apply, claim: { id: randomUUID(), attemptCount: 6 } };
  const applied = { acceptedBy: actor, versionId };
  function handoff() {
    const child = { id: randomUUID(), jobType: live.name, idempotencyKey: live.idempotencyKey, payloadJson: live.payload,
      status: "pending", attemptCount: 0, lastError: null as string | null };
    const newer = { parent: false, child: false };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const upsert = vi.fn(async () => structuredClone(child));
    const findUnique = vi.fn(async () => structuredClone(child));
    const lock = vi.fn(async (query: TemplateStringsArray, ...params: unknown[]) => {
      const sql = query.join("?");
      expect(sql).toMatch(/FOR NO KEY UPDATE/);
      if (sql.includes("SELECT id FROM job_runs")) {
        expect(sql).toContain("status = 'running'");
        expect(params).toEqual([parent.claim.id, parent.name, parent.idempotencyKey,
          JSON.stringify(parent.payload), parent.claim.attemptCount]);
        return newer.parent ? [] : [{ id: parent.claim.id }];
      }
      expect(params).toEqual([child.id, child.jobType, child.idempotencyKey, JSON.stringify(child.payloadJson)]);
      return newer.child ? [] : [{ status: child.status, attempts: child.attemptCount, fault: child.lastError }];
    });
    const tx = { jobRun: { updateMany, upsert, findUnique }, $queryRaw: lock } as unknown as PrismaClient;
    const jobs = { enqueueProjection: vi.fn().mockResolvedValue("scheduled"), enqueue: vi.fn() };
    const stage = () => stageDecisionProjection(tx, jobs, projectId, proposalId, true, applied, parent);
    return { child, newer, tx, upsert, updateMany, jobs, stage };
  }

  it.each(["parent", "child"] as const)("blocks a superseded %s between handoff commit and broker send", async changed => {
    const h = handoff();
    const send = await h.stage();
    h.newer[changed] = true;
    await expect(send!(h.tx)).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
    expect(h.jobs.enqueueProjection).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it.each(["failed", "running", "pending", "completed"])("preserves a child that already started and is %s", async status => {
    const h = handoff();
    const send = await h.stage();
    Object.assign(h.child, { status, attemptCount: 1, lastError: status === "failed" ? "handler_failed" : null });
    await send!(h.tx);
    expect(h.jobs.enqueueProjection).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it("permits an unclaimed send failure to resume without rearming a retained broker failure", async () => {
    const h = handoff();
    Object.assign(h.child, { status: "failed", lastError: "dispatch_failed" });
    const send = await h.stage();
    await send!(h.tx);
    expect(h.jobs.enqueueProjection).toHaveBeenCalledExactlyOnceWith(live, false, expect.any(Function));
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ id: h.child.id, status: "failed", attemptCount: 0 })
    }));
  });

  it.each([false, true])("reserves both dashboard jobs only under the current attempt (replaced = %s)", async replaced => {
    const h = handoff();
    h.newer.parent = replaced;
    const root = { project: { findUnique: vi.fn(async () => ({ id: projectId, orgId: randomUUID() })) },
      $transaction: (fn: (tx: PrismaClient) => Promise<unknown>) => fn(h.tx)
    } as unknown as PrismaClient;
    await enqueueProjectDashboardRefreshByProjectId(root, h.jobs, projectId, "accepted_change_applied", { decision: parent });
    expect(h.upsert).toHaveBeenCalledTimes(replaced ? 0 : 2);
    expect(h.jobs.enqueue).toHaveBeenCalledTimes(replaced ? 0 : 2);
  });
});
