import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/lib/jobs/keys.js";
import { JobNames } from "../src/lib/jobs/types.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { BrainService } from "../src/modules/brain/service.js";

const projectId = "project";
const source = { id: "source", payloadJson: { __lineage: { v: 1, refs: [] } } };
const brief = { id: "brief", changeSummary: source.id, payloadJson: { __lineage: { v: 1,
  refs: [{ kind: "artifact", id: source.id, hash: lineageDigest(source.payloadJson) }] } } };

function fixture(currentBrief = brief) {
  const events: string[] = [];
  const queue = vi.fn();
  const updateMany = vi.fn();
  const tx = {
    $queryRaw: vi.fn(async (query: TemplateStringsArray) => {
      events.push(query.join("").includes("FROM projects") ? "project" : "receipt");
      return [{ id: projectId }];
    }),
    artifactVersion: {
      findFirst: vi.fn(async ({ where }) => {
        events.push(where.artifactType);
        return where.artifactType === "source_package" ? source : currentBrief;
      }),
      updateMany
    }
  };
  const client = {
    $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx))
  };
  const service = new BrainService(client as unknown as PrismaClient, {} as never, { enqueue: queue },
    {} as never, {} as never);
  return { service, events, queue, updateMany, tx };
}

describe("Brief and graph publication", () => {
  it.each(["clarified_brief", "brain_graph"] as const)("settles obsolete %s work without borrowing the active key", async stage => {
    const f = fixture();
    const isBrief = stage === "clarified_brief";
    const job = {
      name: isBrief ? JobNames.generateClarifiedBrief : JobNames.generateBrainGraph,
      idempotencyKey: isBrief ? jobKeys.generateClarifiedBrief(projectId, "previous") :
        jobKeys.generateBrainGraph(projectId, "previous"),
      payload: { projectId },
      claim: { id: "claim", attemptCount: 1 }
    };
    const result = isBrief ? await f.service.generateClarifiedBrief(projectId, null, job)
      : await f.service.generateBrainGraph(projectId, null, job);
    expect(result).toBeNull();
    expect(f.events).toEqual(["project", "receipt", isBrief ? "source_package" : "clarified_brief"]);
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.updateMany).not.toHaveBeenCalled();
  });

  it.each(["anchor", "digest", "identity"])("refuses a mismatched %s before approval graph writes", async mismatch => {
    const current = structuredClone(brief);
    if (mismatch === "anchor") current.changeSummary = "previous";
    if (mismatch === "digest") current.payloadJson.__lineage.refs[0].hash = "other";
    if (mismatch === "identity") current.payloadJson.__lineage.refs[0].id = "previous";
    const f = fixture(current);
    await expect(f.service.generateBrainGraph(projectId, null, undefined, "approval")).rejects.toMatchObject({
      code: "source_access_changed"
    });
    expect(f.events).toEqual(["project", "clarified_brief", "source_package"]);
    expect(f.updateMany).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });

  it("checks replacement ownership before capturing any parent", async () => {
    const f = fixture();
    f.tx.$queryRaw.mockResolvedValueOnce([{ id: projectId }]).mockResolvedValueOnce([]);
    await expect(f.service.generateClarifiedBrief(projectId, null, {
      name: JobNames.generateClarifiedBrief, payload: { projectId },
      idempotencyKey: jobKeys.generateClarifiedBrief(projectId, source.id),
      claim: { id: "claim", attemptCount: 1 }
    })).rejects.toMatchObject({ code: "source_refresh_mismatch" });
    expect(f.tx.artifactVersion.findFirst).not.toHaveBeenCalled();
    expect(f.updateMany).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });
});
