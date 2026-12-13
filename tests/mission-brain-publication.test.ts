import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { sourceRefreshRequest } from "../src/lib/jobs/source-refresh.js";
import { requireProjectedChange } from "../src/modules/brain/projection.js";
import { BrainService } from "../src/modules/brain/service.js";
import { authorizeProjectLineage, readLineage } from "../src/lib/retrieval/lineage.js";
import { proposalDigest } from "../src/lib/retrieval/lineage-digest.js";

const projectId = "test-project";
const seal = { __lineage: { v: 1, refs: [] } };
const stamp = { status: "accepted", acceptedAt: new Date(), acceptedBy: "reviewer", updatedAt: new Date() };
const approval = { ...stamp, id: "change", title: "Seats", summary: "Eight seats", links: [], sourceMessageCount: 0 };
const decision = { ...stamp, id: "decision", title: "Limit", statement: "Eight seats" };

type Version = { id: string; artifactType: string; versionNumber: number; status: string; payloadJson: Record<string, unknown> };
function publication() {
  const versions: Version[] = [];
  const input = (artifactType: string, payload: object) => versions.push({
    id: artifactType, artifactType, versionNumber: 1, status: "accepted", payloadJson: { ...seal, ...payload }
  });
  input("source_package", { projectSummary: "Initial", actors: [], features: [], constraints: [], integrations: [],
    contradictions: [], unknowns: [], risks: [], sourceConfidence: 1, evidenceRefs: [] });
  input("clarified_brief", { summary: "Initial", targetUsers: [], flows: [], scope: [], constraints: [], integrations: [],
    unresolvedDecisions: [], assumptions: [], risks: [], evidenceRefs: [] });
  input("brain_graph", { nodes: [], edges: [], criticalPaths: [], riskyAreas: [], unresolvedAreas: [] });
  const changes: Array<typeof approval> = [];
  const decisions: Array<typeof decision> = [];
  const queue = vi.fn();
  const lock = vi.fn(async (query: TemplateStringsArray, ...args: string[]) => [
    { id: query.join(" ").includes("FROM spec_change_proposals") ? args[0] : projectId }
  ]);
  const db = {
    $queryRaw: lock,
    project: { findUnique: vi.fn(async () => ({ id: projectId, orgId: "org" })) },
    artifactVersion: {
      findFirst: vi.fn(async ({ where }) => versions.slice().reverse().find(row => row.artifactType === where.artifactType &&
        (!where.status || row.status === where.status)) ?? null),
      findMany: vi.fn(async ({ where }) => versions.filter(row => where.id.in.includes(row.id))),
      updateMany: vi.fn(async ({ where, data }) => {
        for (const row of versions) if (row.artifactType === where.artifactType && row.status === where.status) row.status = data.status;
      }),
      create: vi.fn(async ({ data }) => {
        const row = { ...data, id: "brain-" + data.versionNumber };
        versions.push(row);
        return row;
      })
    },
    specChangeProposal: { findMany: vi.fn(async ({ where }) =>
      structuredClone(changes.filter(row => !where.id || where.id.in.includes(row.id)))) },
    decisionRecord: { findMany: vi.fn(async ({ where, select }) =>
      decisions.filter(row => !where.id || where.id.in.includes(row.id)).map(row => select
        ? Object.fromEntries(Object.entries(row).filter(([key]) => select[key])) : structuredClone(row))) },
    socratesSuggestion: { deleteMany: vi.fn() },
    jobRun: { upsert: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => Promise<unknown>): Promise<unknown> => fn(db as unknown as PrismaClient))
  };
  const service = new BrainService(db as unknown as PrismaClient, {} as never, { enqueue: queue }, {} as never, {} as never);
  return { service, db, lock, versions, changes, decisions, queue };
}

describe("Product Brain publication fence", () => {
  it("projects the approved statement and rejects the conflicting summary even under a valid manifest", async () => {
    const f = publication();
    const draft = { ...approval, summary: "Two reviewers", newUnderstandingJson: { statement: "Five reviewers" } };
    f.changes.push(draft);
    const brain = await f.service.generateProductBrain(projectId, undefined, draft.id);
    const projected = { proposalId: draft.id, title: draft.title, summary: "Five reviewers" };
    expect(brain.payloadJson).toMatchObject({ recentAcceptedChanges: [projected] });
    expect(() => requireProjectedChange(brain.payloadJson, draft as never)).not.toThrow();
    const changed = { ...brain.payloadJson as object, recentAcceptedChanges: [{ ...projected, summary: draft.summary }] };
    expect(() => requireProjectedChange(changed, draft as never)).toThrow();
    const read = () => authorizeProjectLineage(f.db as unknown as PrismaClient, projectId,
      [[{ kind: "artifact", id: brain.id }]]);
    expect(await read()).toEqual([true]);
    const saved = f.versions.at(-1)!;
    saved.payloadJson = changed;
    expect(await read()).toEqual([false]);
    saved.payloadJson = { ...changed, recentAcceptedChanges: [{ ...projected, proposalId: "missing" }] };
    expect(await read()).toEqual([false]);
  });

  it.each([0, 3600000])("keeps the separately recorded decision when its approval predates the new event by %d ms", async age => {
    const f = publication();
    const prior = { ...decision, acceptedAt: new Date(approval.acceptedAt.getTime() - age),
      statement: "Keep five reviewers", projectId };
    const link = { ...approval, summary: "Two reviewers", proposalType: "decision_change", decisionRecordId: prior.id,
      decisionRecord: prior };
    f.decisions.push(prior);
    f.changes.push(link);
    const brain = await f.service.generateProductBrain(projectId, undefined, link.id);
    expect(brain.payloadJson).toMatchObject({ recentAcceptedChanges: [],
      acceptedDecisions: [{ decisionId: prior.id, title: prior.title, statement: prior.statement }] });
    expect(JSON.stringify(brain.payloadJson)).not.toContain(link.summary);
    expect(() => requireProjectedChange(brain.payloadJson, link as never)).not.toThrow();
    const stale = { ...brain.payloadJson as object,
      acceptedDecisions: [{ decisionId: prior.id, title: prior.title, statement: link.summary }] };
    expect(() => requireProjectedChange(stale, link as never)).toThrow();
    const saved = f.versions.at(-1)!;
    saved.payloadJson = stale;
    expect(await authorizeProjectLineage(f.db as unknown as PrismaClient, projectId, [
      [{ kind: "decision_record", id: prior.id }], [{ kind: "artifact", id: brain.id }]
    ])).toEqual([true, false]);
  });

  it("does not project ambiguous wording from an older approval", async () => {
    const f = publication();
    const ambiguous = { ...approval, newUnderstandingJson: { content: "Five reviewers", statement: "Six reviewers" } };
    f.changes.push(ambiguous);
    const brain = await f.service.generateProductBrain(projectId);
    expect(brain.payloadJson).toMatchObject({ recentAcceptedChanges: [] });
    expect(() => requireProjectedChange(brain.payloadJson, ambiguous as never)).toThrow();
    await expect(f.service.generateProductBrain(projectId, undefined, ambiguous.id)).rejects.toMatchObject({
      code: "source_access_changed"
    });
  });

  it("keeps approval rebuilds out of ordinary graph and product receipts on success and failure", async () => {
    const f = publication();
    f.changes.push(approval);
    const count = vi.fn().mockResolvedValue(1);
    Object.assign(f.db, { brainNode: { count } });
    const graph = () => f.service.generateBrainGraph(projectId, undefined, undefined, "approval");
    await graph();
    await f.service.generateProductBrain(projectId, undefined, approval.id);
    count.mockRejectedValueOnce(new Error("materialization failed"));
    await expect(graph()).rejects.toThrow("materialization failed");
    f.db.artifactVersion.create.mockRejectedValueOnce(new Error("product publication failed"));
    f.decisions.push(decision);
    await expect(f.service.generateProductBrain(projectId, undefined, approval.id)).rejects.toThrow("product publication failed");
    expect(f.db.jobRun.upsert).not.toHaveBeenCalledWith(expect.objectContaining({
      where: { idempotencyKey: expect.stringMatching(/^(brain-graph|product-brain|live-doc):/) }
    }));
    expect(f.queue).not.toHaveBeenCalledWith("generate_product_brain", expect.anything(), expect.anything());
    expect(f.queue).not.toHaveBeenCalledWith("generate_live_doc", expect.anything(), expect.anything());
  });

  it("reads after waiting and never supersedes a concurrent approval with an older input set", async () => {
    const f = publication();
    const deferred = () => {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, resolve: release };
    };
    const paused = deferred();
    const resume = deferred();
    f.db.$transaction.mockImplementationOnce(async fn => {
      paused.resolve();
      await resume.promise;
      return fn(f.db as unknown as PrismaClient);
    });
    const earlier = f.service.generateProductBrain(projectId);
    await paused.promise;
    f.changes.push(approval);
    f.decisions.push(decision);
    const later = await f.service.generateProductBrain(projectId);
    resume.resolve();
    const resumed = await earlier;
    const brains = f.versions.filter(row => row.artifactType === "product_brain");
    const current = brains.find(row => row.status === "accepted")!;
    expect(await authorizeProjectLineage(f.db as unknown as PrismaClient, projectId, [readLineage(current.payloadJson)])).toEqual([true]);
    expect(current.payloadJson.recentAcceptedChanges).toEqual([{ proposalId: approval.id, title: approval.title, summary: approval.summary }]);
    expect(current.payloadJson.acceptedDecisions).toEqual([{ decisionId: decision.id, title: decision.title, statement: decision.statement }]);
    expect(resumed.id).toBe(later.id);
    expect(brains).toHaveLength(1);
    expect(f.lock).toHaveBeenCalledBefore(f.db.specChangeProposal.findMany);
    expect(f.lock).toHaveBeenCalledBefore(f.db.decisionRecord.findMany);
    expect(f.lock).toHaveBeenCalledTimes(2);
    expect(f.lock.mock.calls[0]).toContain(projectId);
    expect(readLineage(current.payloadJson)).toContainEqual({ kind: "change_proposal", id: approval.id, hash: proposalDigest(approval, []) });
  });

  it("uses approval lock order before the project fence and the first input read", async () => {
    const f = publication();
    f.changes.push(approval);
    await f.service.generateProductBrain(projectId, undefined, approval.id);
    const [trigger, project] = f.lock.mock.calls;
    expect(trigger[0].join(" ")).toMatch(/FROM spec_change_proposals[\s\S]*FOR NO KEY UPDATE/);
    expect(trigger.slice(1)).toEqual([approval.id, projectId]);
    expect(project[0].join(" ")).toMatch(/FROM projects[\s\S]*FOR NO KEY UPDATE/);
    expect(project.slice(1)).toEqual([projectId]);
    expect(f.lock.mock.invocationCallOrder[1]).toBeLessThan(f.db.specChangeProposal.findMany.mock.invocationCallOrder[0]);
  });

  it("withholds a vanished trigger before taking a project-wide lock", async () => {
    const f = publication();
    f.changes.push(approval);
    f.lock.mockResolvedValueOnce([]);
    await expect(f.service.generateProductBrain(projectId, undefined, approval.id))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.lock).toHaveBeenCalledOnce();
    expect(f.db.specChangeProposal.findMany).not.toHaveBeenCalled();
    expect(f.db.artifactVersion.create).not.toHaveBeenCalled();
  });

  it("retains an exact earlier approval in a newer snapshot beyond the ten-entry read model", async () => {
    const f = publication();
    f.changes.push(approval);
    const earlier = await f.service.generateProductBrain(projectId, undefined, approval.id);
    for (let i = 0; i < 12; i++) {
      f.changes.unshift({ ...approval, id: "newer-" + i, acceptedAt: new Date(stamp.acceptedAt.getTime() + i + 1) });
    }
    const later = await f.service.generateProductBrain(projectId, undefined, approval.id);
    expect(later.id).not.toBe(earlier.id);
    expect(later.payloadJson).toMatchObject({ recentAcceptedChanges: expect.arrayContaining([{ proposalId: approval.id,
      title: approval.title, summary: approval.summary }]) });
    expect(f.db.specChangeProposal.findMany.mock.calls.filter(([query]) => query.where.status === "accepted")
      .every(([query]) => !("take" in query))).toBe(true);
    expect(() => requireProjectedChange(later.payloadJson, approval as never)).not.toThrow();
  });

  it("does not publish anything for an application whose required approval is absent", async () => {
    const f = publication();
    f.changes.push(approval);
    await expect(f.service.generateProductBrain(projectId, undefined, "other"))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.db.artifactVersion.updateMany).not.toHaveBeenCalled();
    expect(f.db.artifactVersion.create).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });

  it("validates the wording used to generate a projection, even after a same-timestamp edit", async () => {
    const f = publication();
    f.changes.push({ ...approval });
    const read = f.db.specChangeProposal.findMany.getMockImplementation()!;
    f.db.specChangeProposal.findMany.mockImplementationOnce(async query => {
      const selected = await read(query);
      f.changes[0].summary = "Changed in place";
      return selected;
    });
    await expect(f.service.generateProductBrain(projectId, undefined, approval.id))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.db.artifactVersion.create).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });

  it("never reuses a projection whose wording has changed independently of its manifest", async () => {
    const f = publication();
    f.changes.push(approval);
    await f.service.generateProductBrain(projectId);
    const corrupt = f.versions.at(-1)!;
    corrupt.payloadJson.recentAcceptedChanges = [];
    const repaired = await f.service.generateProductBrain(projectId);
    expect(repaired.id).not.toBe(corrupt.id);
    expect(corrupt.status).toBe("superseded");
    expect(repaired.payloadJson).toMatchObject({ recentAcceptedChanges: [{ proposalId: approval.id }] });
  });
});

function sourceFixture() {
  const f = publication();
  f.versions.length = 0;
  const docs: { id: string; currentVersionId: string; title: string; kind: string }[] = [];
  const add = (label: string) => docs.push({ id: label, currentVersionId: "v-" + label, title: label, kind: "reference" });
  add("Alpha");
  const pages = vi.fn(async ({ cursor, take }) => {
    const start = cursor ? docs.findIndex(row => row.id === cursor.id) + 1 : 0;
    return structuredClone(docs.slice(start, start + take));
  });
  const contexts = vi.fn(async () => [] as unknown[]);
  const audit = vi.fn();
  const versions = () => docs.map(row => ({
    id: row.currentVersionId, documentId: row.id, projectId, checksumSha256: "checksum-" + row.id,
    status: "partial", parseRevision: 1, processedAt: null, sourceLabel: "uploaded", lineageJson: null,
    document: { currentVersionId: row.currentVersionId }
  }));
  f.lock.mockResolvedValue([{ id: projectId, orgId: "org" } as { id: string }]);
  Object.assign(f.db.project, { findUniqueOrThrow: async () => ({ orgId: "org" }) });
  Object.assign(f.db, {
    document: { findMany: pages },
    projectContextChunk: { findMany: contexts },
    projectContextEntry: { findMany: vi.fn(async () => [{ id: "manual", source: "manual", bodyHash: "current" }]) },
    documentVersion: { findMany: vi.fn(async ({ where }) => versions().filter(row => where.id.in.includes(row.id))) },
    documentSection: { findMany: vi.fn(async ({ where }) => where.OR.flatMap((part: { documentVersionId: { in: string[] } }) =>
      part.documentVersionId.in.map(id => ({ id: "section-" + id, parseRevision: 1, documentVersionId: id,
        normalizedText: "The " + id + " workflow must preserve the project.", anchorText: null })))) }
  });
  const service = new BrainService(f.db as unknown as PrismaClient, {} as never, { enqueue: f.queue },
    {} as never, { record: audit, recordWithClient: audit } as never);
  return { ...f, service, add, pages, contexts, audit };
}

describe("source publication across overlapping refreshes", () => {
  it("reads the complete current scope after waiting and never replaces Alpha + Beta with Alpha alone", async () => {
    const f = sourceFixture();
    let paused!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { paused = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    f.db.$transaction.mockImplementationOnce(async fn => {
      paused();
      await resume;
      return fn(f.db as unknown as PrismaClient);
    });
    const first = f.service.generateSourcePackage(projectId);
    await waiting;
    f.add("Beta");
    const body = "Release workflow must retain two checks.";
    f.contexts.mockResolvedValue([{ id: "manual-chunk", contextEntryId: "manual", chunkIndex: 0, updatedAt: new Date(),
      rawText: body, contextualText: "Manual context: decision_note / Release — " + body,
      lexicalText: "Release\ndecision_note\n\n\n\n" + body, contextEntry: {
        id: "manual", type: "decision_note", title: "Release", body, bodyHash: "current", status: "active"
      } }]);
    const newer = await f.service.generateSourcePackage(projectId);
    release();
    const later = await first;
    const current = f.versions.find(row => row.status === "accepted")!;
    const refs = readLineage(current.payloadJson)!;
    expect(await authorizeProjectLineage(f.db as unknown as PrismaClient, projectId, [refs])).toEqual([true]);
    expect(refs.map(row => row.id)).toEqual(["v-Alpha", "v-Beta", "manual"]);
    expect(later.id).toEqual(newer.id);
    expect(f.versions).toHaveLength(1);
    expect(f.audit).toHaveBeenCalledOnce();
    expect(f.lock.mock.calls[0][0].join(" ")).toMatch(/FROM projects[\s\S]*FOR NO KEY UPDATE/);
    expect(f.lock).toHaveBeenCalledBefore(f.pages);
    expect(f.lock).toHaveBeenCalledBefore(f.contexts);
    expect(f.lock).toHaveBeenCalledTimes(2);
  });

  it("keeps the first and last eligible input across a full document page", async () => {
    const f = sourceFixture();
    for (let i = 1; i <= 512; i++) f.add("file-" + i);
    const published = await f.service.generateSourcePackage(projectId);
    const refs = readLineage(published.payloadJson)!;
    expect(refs).toHaveLength(513);
    expect(refs.map(row => row.id)).toEqual(expect.arrayContaining(["v-Alpha", "v-file-512"]));
    expect(f.pages.mock.calls.map(([query]) => [query.take, query.cursor?.id])).toEqual([[512, undefined], [512, "file-511"]]);
    expect(f.lock).toHaveBeenCalledBefore(f.pages);
  });

  it("keeps the current content signature off the ledger when the worker already owns an issued job", async () => {
    const f = sourceFixture();
    const issued = sourceRefreshRequest(projectId, "a179fd9591ef2908");
    const published = await f.service.generateSourcePackage(projectId, null, issued);
    expect(published.changeSummary).toMatch(/^[0-9a-f]{16}$/);
    expect(issued.idempotencyKey.endsWith(published.changeSummary!)).toBe(false);
    expect(f.db.jobRun.upsert).toHaveBeenCalledOnce();
    expect(f.db.jobRun.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ jobType: "generate_clarified_brief", status: "pending" })
    }));
    expect(f.audit).toHaveBeenCalledWith(f.db, expect.objectContaining({ orgId: "org", projectId }));
    await expect(f.service.generateSourcePackage("foreign", null, issued)).rejects.toMatchObject({ code: "source_refresh_mismatch" });
    expect(f.lock).toHaveBeenCalledOnce();
    expect(f.audit).toHaveBeenCalledOnce();
  });

  it("dispatches no child or synthetic source receipt if publication audit fails", async () => {
    const f = sourceFixture();
    f.audit.mockRejectedValueOnce(new Error("audit failed"));
    await expect(f.service.generateSourcePackage(projectId, null, sourceRefreshRequest(projectId, "a179fd9591ef2908")))
      .rejects.toThrow("audit failed");
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.db.jobRun.upsert).not.toHaveBeenCalled();
  });

  it("stops a waiting source publisher when the project was withdrawn", async () => {
    const f = sourceFixture();
    f.lock.mockResolvedValueOnce([]);
    await expect(f.service.generateSourcePackage(projectId)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(f.pages).not.toHaveBeenCalled();
    expect(f.db.artifactVersion.create).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });
});
