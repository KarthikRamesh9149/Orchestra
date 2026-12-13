import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createPublicationHandlers } from "../src/lib/jobs/handlers.js";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { executeDesktopClaim } from "../src/lib/jobs/postgres-worker.js";
import { JobNames, type BrainRefresh, type DecisionProjection } from "../src/lib/jobs/types.js";
import { proposalDigest } from "../src/lib/retrieval/lineage-digest.js";
import { BrainService } from "../src/modules/brain/service.js";
import { liveDocProjection } from "../src/modules/changes/decision-projection.js";
import { LiveDocService } from "../src/modules/live-doc/service.js";

const projectId = randomUUID();
const old = randomUUID();
const payload = { projectId };
const briefJob = { name: JobNames.generateClarifiedBrief, payload,
  idempotencyKey: jobKeys.generateClarifiedBrief(projectId, old) } as const;
const stages: BrainRefresh[] = [
  { name: JobNames.generateSourcePackage, payload,
    idempotencyKey: jobKeys.generateSourcePackage(projectId, "1234567890abcdef") },
  briefJob,
  { name: JobNames.generateBrainGraph, payload, idempotencyKey: jobKeys.generateBrainGraph(projectId, old) },
  { name: JobNames.generateProductBrain, payload,
    idempotencyKey: jobKeys.generateProductBrain(projectId, "1234567890abcdef") },
  { name: JobNames.generateLiveDoc, payload: { projectId, actorUserId: null, reason: "product_brain_accepted" },
    idempotencyKey: jobKeys.generateLiveDoc(projectId, old + ":product_brain_accepted") }
];

function desktop(stage: BrainRefresh | DecisionProjection) {
  const claim = { id: randomUUID(), name: stage.name, payload: stage.payload,
    owner_token: randomUUID(), attempts: 2, fence: 2n };
  const row = { ...claim, idempotencyKey: stage.idempotencyKey };
  const receipt = { id: randomUUID(), jobType: stage.name, payloadJson: stage.payload,
    idempotencyKey: stage.idempotencyKey, status: "pending", attemptCount: 1 };
  const ack = vi.fn(async () => 1);
  const tx = {
    $queryRaw: vi.fn(async (): Promise<unknown[]> => [row]), $executeRaw: ack,
    jobRun: { findUnique: vi.fn(async (): Promise<typeof receipt | null> => receipt) }
  };
  const db = { $transaction: (body: (client: typeof tx) => unknown) => body(tx) } as unknown as PrismaClient;
  const handler = vi.fn(async () => {});
  const run = () => executeDesktopClaim(db, () => ({ [stage.name]: handler }), claim, () => false);
  return { claim, row, receipt, handler, run, ack, tx, db };
}

describe("Desktop publication receipts", () => {
  it.each(stages)("dispatches the locked $name key separately from its payload", async stage => {
    const f = desktop(stage);
    await f.run();
    expect(f.handler).toHaveBeenCalledExactlyOnceWith(stage.payload, stage);
    expect(f.ack).toHaveBeenCalledOnce();
  });

  it.each(["claim", "name", "key", "suffix", "payload", "project", "attempt", "receipt", "state", "unissued"])(
    "rejects a substituted %s before any handler effect", async fault => {
      const f = desktop(briefJob);
      if (fault === "claim") f.claim.payload = { projectId: randomUUID() };
      if (fault === "name") f.row.name = JobNames.generateBrainGraph;
      if (fault === "key") f.row.idempotencyKey = jobKeys.generateClarifiedBrief(projectId, randomUUID());
      if (fault === "suffix") f.row.idempotencyKey += ":other";
      if (fault === "payload") f.claim.payload = f.row.payload = f.receipt.payloadJson = { ...payload, claim: { id: old } } as typeof payload;
      if (fault === "project") f.row.idempotencyKey = jobKeys.generateClarifiedBrief(randomUUID(), old);
      if (fault === "attempt") f.receipt.attemptCount++;
      if (fault === "receipt") f.receipt.payloadJson = { projectId: randomUUID() };
      if (fault === "state") f.receipt.status = "failed";
      if (fault === "unissued") f.tx.jobRun.findUnique.mockResolvedValueOnce(null);
      await expect(f.run()).rejects.toThrow();
      expect(f.handler).not.toHaveBeenCalled();
      expect(f.ack).not.toHaveBeenCalled();
    });

  it("returns the unused lease if shutdown starts during the receipt lookup", async () => {
    const f = desktop(briefJob);
    let stopped = false;
    f.tx.jobRun.findUnique.mockImplementationOnce(async () => { stopped = true; return f.receipt; });
    await executeDesktopClaim(f.db, () => ({ [briefJob.name]: f.handler }), f.claim, () => stopped);
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.ack).toHaveBeenCalledOnce();
    expect(f.ack).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining("attempts=attempts-1")]),
      f.claim.id, f.claim.owner_token, f.claim.fence);
  });

  it.each(["valid", "unlinked", "missing change"])("checks the original approval for a %s decision Live Doc", async state => {
    const proposalId = randomUUID(), actorUserId = randomUUID();
    const stage = liveDocProjection(projectId, proposalId, actorUserId, old);
    const f = desktop(stage);
    const proposal = { id: proposalId, projectId, status: "accepted", acceptedAt: new Date(), acceptedBy: actorUserId,
      acceptedBrainVersionId: old, title: "Seats", summary: "Eight seats", links: [] };
    const payloadJson = {
      whatTheProductIs: "Example", whoItIsFor: [], mainFlows: [], modules: [], constraints: [], integrations: [],
      unresolvedAreas: [], acceptedDecisions: [], evidenceRefs: [],
      recentAcceptedChanges: state === "missing change" ? [] : [{ proposalId, title: proposal.title, summary: proposal.summary }],
      __lineage: { v: 1, refs: [{ kind: "change_proposal", id: proposalId, hash: proposalDigest(proposal, []) }] }
    };
    const findFirst = vi.fn(async () => state === "unlinked" ? null : { ...proposal, acceptedBrainVersion: { payloadJson } });
    Object.assign(f.tx, { specChangeProposal: { findFirst } });
    if (state === "valid") {
      await f.run();
      expect(f.handler).toHaveBeenCalledExactlyOnceWith(stage.payload);
    } else {
      await expect(f.run()).rejects.toThrow();
      expect(f.handler).not.toHaveBeenCalled();
      expect(f.ack).not.toHaveBeenCalled();
    }
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      projectId, id: proposalId, acceptedBy: actorUserId, acceptedBrainVersionId: old
    }) }));
  });

  it("does not re-execute an already completed producer", async () => {
    const f = desktop(briefJob);
    f.receipt.status = "completed";
    f.ack.mockResolvedValueOnce(0);
    await f.run();
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.ack).toHaveBeenCalledOnce();
  });

  it("rolls back publication when the matching pending receipt is not acknowledged", async () => {
    const f = desktop(briefJob);
    f.ack.mockResolvedValueOnce(0);
    await expect(f.run()).rejects.toThrow();
  });

  it.each(stages.slice(1))("settles an obsolete $name without borrowing its successor's parent", async stage => {
    const f = desktop(stage);
    const writes = vi.fn();
    const enqueue = vi.fn();
    const project = { id: projectId };
    const latest = { id: randomUUID(), payloadJson: {} };
    const reads = vi.fn(async () => latest);
    const findMany = vi.fn(async () => []);
    Object.assign(f.tx, {
      artifactVersion: { findFirst: reads, updateMany: writes, create: writes },
      specChangeProposal: { findMany }, decisionRecord: { findMany }
    });
    f.tx.$queryRaw.mockResolvedValue([project]).mockResolvedValueOnce([f.row]);
    await executeDesktopClaim(f.db, tx => createPublicationHandlers({ services: {
      brainService: new BrainService(tx, {} as never, { enqueue }, {} as never, {} as never),
      liveDocService: new LiveDocService(tx, {} as never, {} as never, {} as never, {} as never)
    } }), f.claim, () => false);
    expect(reads).toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(f.ack).toHaveBeenCalledOnce();
  });

  it("compares Product Brain against the producer's full snapshot before filtering unapproved inputs", async () => {
    const stamp = { id: randomUUID(), updatedAt: new Date(0), acceptedAt: null };
    const input = { sourcePackageId: randomUUID(), clarifiedBriefId: randomUUID(), graphId: randomUUID(),
      acceptedChanges: [stamp], acceptedDecisions: [] };
    const signature = createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
    const rows: Record<string, string> = { source_package: input.sourcePackageId,
      clarified_brief: input.clarifiedBriefId, brain_graph: input.graphId };
    const db = {
      $queryRaw: async () => [{ id: projectId }],
      $transaction: async (body: (tx: unknown) => unknown) => body(db),
      artifactVersion: { findFirst: async ({ where }: { where: { artifactType: string } }) =>
        ({ id: rows[where.artifactType], payloadJson: {} }) },
      specChangeProposal: { findMany: async () => [stamp] }, decisionRecord: { findMany: async () => [] }
    };
    const service = new BrainService(db as unknown as PrismaClient, {} as never, { enqueue: vi.fn() }, {} as never, {} as never);
    const run = (token: string) => service.generateProductBrain(projectId, null, undefined, {
      name: JobNames.generateProductBrain, payload, idempotencyKey: jobKeys.generateProductBrain(projectId, token)
    });
    await expect(run("0000000000000000")).resolves.toBeNull();
    // The current key must still enforce authority, even when the pinned input is unusable.
    await expect(run(signature)).rejects.toMatchObject({ code: "source_access_changed" });
  });
});
