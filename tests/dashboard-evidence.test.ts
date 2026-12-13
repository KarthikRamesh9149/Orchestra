import { describe, expect, it, vi } from "vitest";
import { createProjectEvidenceSnapshot } from "../src/modules/dashboard/evidence.js";
import { parseDashboardEvidence, readDashboardEvidence } from "../src/lib/retrieval/dashboard-evidence.js";
import { hybridRetrieveDetailed, type HybridRetrievalInput } from "../src/lib/retrieval/hybrid.js";
import { authorizeLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";

// Exercise the writer, real recursive policy and hybrid retrieval together.
// This fixture emulates the Prisma relations, without a model or provider.
async function fixture() {
  const project = { name: "Atlas", description: "Private description omitted" };
  const decision = { id: "decision", title: "Use weekly reports", status: "accepted", acceptedBy: "manager",
    acceptedAt: new Date(), statement: "Private meeting details" };
  const proposal = { id: "proposal", title: "New reporting tab", status: "needs_review", sourceMessageCount: 0, links: [] };
  const document = { id: "doc", title: "Requirements", currentVersionId: "v1" };
  const version = { id: "v1", checksumSha256: "hash-v1", parseRevision: 1, sourceLabel: "upload", document };
  const member = { id: "member", userId: "subject", isActive: true, projectRole: "dev", roleInProject: null, user: { displayName: "Hidden user name" } };
  const evidence = { id: "route", provider: "orchestra", sourceType: "route_registry", updatedAt: new Date() };
  const finding = { id: "warning", findingType: "conflict", severity: "blocking", evidenceIdsJson: ["route"],
    metadataJson: { __lineage: { v: 1, refs: [{ kind: "engineering_evidence", id: "route", hash: lineageDigest(evidence) }] } } };
  const snapshots: Array<{ id: string; computedAt: Date; payloadJson: any }> = [];
  const db = {
    $transaction: vi.fn(async work => work(db)),
    $queryRaw: vi.fn(async (query: TemplateStringsArray, projectId: string) => {
      expect(query[0]).toContain("effective project grants");
      expect(projectId).toBe("p");
      return [{ ...member, orgId: "o", canApproveTruthChanges: false }];
    }),
    project: { findFirstOrThrow: async () => project, findUnique: async () => ({ orgId: "o" }), findFirst: async () => project },
    projectMember: {
      findFirst: vi.fn(async ({ where }) => where.userId === "viewer" ? { projectRole: "dev", project: { orgId: "o" } } : null),
      findMany: vi.fn(async () => [member])
    },
    decisionRecord: { findMany: async () => [decision] },
    specChangeProposal: { findMany: async () => [proposal] },
    document: { findMany: async () => [document] },
    documentVersion: { findMany: async () => [version] },
    projectResponsibility: { findMany: async ({ where }: { where: { id?: { in: string[] } } }) => [
      { id: "work", title: "Review coverage", status: "open", memberId: "member", source: "manual" },
      { id: "secret", title: "Private conversation", status: "blocked", source: "socrates",
        lineageJson: { __lineage: { v: 1, refs: [{ kind: "socrates_message", id: "private" }] } } }
    ].filter(row => !where.id || where.id.in.includes(row.id)) },
    socratesMessage: { findMany: vi.fn(async () => []) },
    fdeReadinessFinding: { findMany: async () => [finding] },
    engineeringEvidenceItem: { findMany: vi.fn(async () => [evidence]) },
    dashboardSnapshot: {
      create: vi.fn(async ({ data }) => {
        snapshots.unshift({ id: "snapshot-" + snapshots.length, computedAt: data.computedAt, payloadJson: data.payloadJson });
        return { id: snapshots[0].id, computedAt: data.computedAt };
      }),
      findFirst: vi.fn(async () => snapshots[0]),
      findMany: vi.fn(async ({ where }) => snapshots.filter(row => where.id.in.includes(row.id)))
    }
  };
  const create = () => createProjectEvidenceSnapshot(db as never, "p", "o");
  const summary = await create();
  const retrieve = async (changes: Partial<HybridRetrievalInput> = {}) => {
    const result = await hybridRetrieveDetailed(db as never, {} as never, "o", {
      projectId: "p", actorUserId: "viewer", pageContext: "dashboard_project", query: "Project status?",
      queryEmbedding: [], intent: "dashboard_status", topK: 4, minScore: 0, isClientContext: false,
      acceptedTruthBoost: 1.2, docWeight: 1, commWeight: 1,
      domains: { includeDocuments: false, includeBrainNodes: false, includeProductBrain: false, includeChanges: false,
        includeDecisions: false, includeCommunications: false, includeDashboard: true },
      ...changes
    });
    return result.candidates;
  };
  return { db, create, retrieve, project, decision, version, member, summary, snapshots, snapshot: snapshots[0] };
}

describe("verified, dated project dashboard evidence", () => {
  it("pins every displayed source and its dependencies, never exposing internal references or owner history", async () => {
    const { db, retrieve, summary, snapshot } = await fixture();
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
    expect(summary).not.toHaveProperty("payloadJson");
    expect(db.dashboardSnapshot.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ projectId: "p", orgId: "o", scope: "project" })
    }));
    const pins = snapshot.payloadJson.__lineage.refs;
    expect(pins.map((r: { kind: string }) => r.kind).sort()).toEqual([
      "change_proposal", "decision_record", "document_identity", "document_version", "engineering_evidence",
      "fde_finding", "member", "project", "responsibility"
    ]);
    expect(JSON.stringify(snapshot.payloadJson)).not.toMatch(/Private|Hidden|secret/);
    const records = await retrieve();
    expect(records).toHaveLength(1);
    expect(records[0].content).not.toMatch(/__lineage|hash-v1|Private|Hidden|secret/);
    expect(JSON.parse(records[0].content)).toMatchObject({ project: { id: "p", name: "Atlas" },
      decisions: [{ title: "Use weekly reports" }], changes: [{ title: "New reporting tab" }],
      documents: [{ title: "Requirements" }], responsibilities: [{ title: "Review coverage" }],
      readinessSummary: { blockingConflicts: { value: 1, status: "red" }, unsafeToTouchFiles: { value: null, status: "unknown" } }
    });
    expect(db.dashboardSnapshot.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { orgId: "o", projectId: "p", scope: "project" }
    }));
  });

  it("withholds current data from general dashboards, unauthenticated retrieval, clients and former members", async () => {
    const { db, retrieve } = await fixture();
    expect(await retrieve({ pageContext: "dashboard_general" })).toEqual([]);
    expect(await retrieve({ actorUserId: undefined })).toEqual([]);
    expect(await retrieve({ isClientContext: true })).toEqual([]);
    expect(db.dashboardSnapshot.findFirst).not.toHaveBeenCalled();
    expect(await retrieve({ actorUserId: "former" })).toEqual([]);
  });

  it("distinguishes expired summaries from historical references whose sources remain valid", async () => {
    const { db, retrieve, snapshot } = await fixture();
    snapshot.computedAt = new Date(Date.now() - 301_000);
    snapshot.payloadJson.computedAt = snapshot.computedAt.toISOString();
    expect(await retrieve()).toEqual([]);
    expect(await authorizeLineage(db as never, "p", "viewer", [[{ kind: "dashboard", id: snapshot.id }]])).toEqual([true]);
  });

  it("withholds old, underspecified, scope-mismatched or unexpected payloads", async () => {
    const { snapshot, retrieve } = await fixture();
    const source = snapshot.payloadJson;
    expect(parseDashboardEvidence("other", source)).toBeNull();
    expect(readDashboardEvidence("p", { ...snapshot, computedAt: new Date(snapshot.computedAt.getTime() - 10) })).toBeNull();
    for (const payload of [
      { project: source.project }, { ...source, __lineage: undefined }, { ...source, scope: "general" },
      { ...source, missionControl: { socratesQueries: ["secret"] } },
      { ...source, responsibilities: [{ ...source.responsibilities[0], assigneeName: "secret" }] },
      { ...source, __lineage: { v: 1, refs: source.__lineage.refs.filter((r: { id: string }) => r.id !== "doc") } }
    ]) {
      snapshot.payloadJson = payload;
      expect(await retrieve()).toEqual([]);
    }
  });

  it.each(["project", "decision", "document", "member", "warning"])("rejects changes to a %s source", async kind => {
    const { project, decision, version, db, retrieve } = await fixture();
    if (kind === "project") project.name = "Renamed";
    if (kind === "decision") decision.acceptedBy = "";
    if (kind === "document") version.parseRevision++;
    if (kind === "member") db.projectMember.findMany.mockResolvedValue([]);
    if (kind === "warning") db.engineeringEvidenceItem.findMany.mockResolvedValue([]);
    expect(await retrieve()).toEqual([]);
  });

  it("withdraws the snapshot when the effective workspace grant disappears despite an active assignment", async () => {
    const { db, member, retrieve } = await fixture();
    expect(await retrieve()).toHaveLength(1);
    db.$queryRaw.mockResolvedValue([]);
    expect(member.isActive).toBe(true);
    expect(await retrieve()).toEqual([]);
  });

  it("writes a distinct snapshot when evidence is withdrawn and preserves an independent approved decision", async () => {
    const { db, create, retrieve, snapshots, summary } = await fixture();
    db.engineeringEvidenceItem.findMany.mockResolvedValue([]);
    const replacement = await create();
    expect(replacement.id).not.toBe(summary.id);
    expect(snapshots[1].payloadJson.findings).toHaveLength(1);
    expect(snapshots[0].payloadJson.findings).toHaveLength(0);
    const [row] = await retrieve();
    expect(JSON.parse(row.content)).toMatchObject({ decisions: [{ title: "Use weekly reports" }],
      readinessSummary: { blockingConflicts: { value: null, status: "unknown" } } });
  });
});
