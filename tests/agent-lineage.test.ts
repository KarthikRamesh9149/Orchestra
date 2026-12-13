import { sha256 } from "../src/modules/agent-files/sync.js";
import { describe, expect, it, vi } from "vitest";
import { type Prisma } from "@prisma/client";
import { authorizeLineage, sealLineage, type LineageRef } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { AgentRunMemoryService } from "../src/modules/agent-context/agent-runs.service.js";
import { AgentContextPackService } from "../src/modules/agent-context/service.js";
import { activeAgentMember } from "./agent-lineage.fixture.js";

const projectId = "project-1", orgId = "org-1", actor = "actor-1";
const ref = (kind: string, id = kind) => ({kind, id});
const targets = ["artifact", "coding_requirement", "dashboard", "agent_pack", "agent_run", "agent_review", "agent_file"];

async function fixture() {
  const table = (...rows: any[]) => ({
    rows, findMany: vi.fn(async ({where}: any) => {
      expect(where.projectId).toBe(projectId);
      return rows.filter(row => where.id.in.includes(row.id));
    })
  });
  const records = {
    projectMember: activeAgentMember(orgId),
    project: { findFirst: vi.fn().mockResolvedValue({ name: "Example", description: null }) },
    projectContextEntry: table({id: "alpha", bodyHash: "first", source: "manual"}, {id: "beta", bodyHash: "second", source: "manual"}),
    artifactVersion: table(), agentContextPack: table(), agentRun: table(), agentQualityReview: table(),
    agentMarkdownFileVersion: table(), projectCodingRequirements: table(), dashboardSnapshot: table()
  };
  const db = records as unknown as Prisma.TransactionClient;
  const seal = async (...refs: LineageRef[]) => ({__lineage: await sealLineage(db, projectId, actor, refs)});
  const check = () => authorizeLineage(db, projectId, actor, targets.map(kind => [ref(kind)]));
  const roots = await seal(ref("project_context", "alpha"), ref("project_context", "beta"));
  records.artifactVersion.rows.push({id: "artifact", status: "accepted", payloadJson: roots});
  records.projectCodingRequirements.rows.push({id: "coding_requirement", artifactVersionId: "artifact"});
  const computedAt = new Date(0);
  records.dashboardSnapshot.rows.push({ id: "dashboard", computedAt, payloadJson: {
    scope: "project", dashboardKind: "fde_readiness", evidenceVersion: 1, computedAt: computedAt.toISOString(),
    project: { id: projectId, name: "Example" }, decisions: [], changes: [], documents: [], responsibilities: [], findings: [],
    ...await seal(ref("project", projectId), ref("coding_requirement"))
  } });
  records.agentContextPack.rows.push({
    id: "agent_pack", generatedAt: new Date(0), bodyMarkdown: "Authorized derivative", sourceCount: 1,
    sectionsJson: await seal(ref("dashboard")),
    sources: [{id: "source-1", projectId, orgId, sourceRefType: "dashboard_snapshot", sourceRefId: "dashboard"}]
  });
  records.agentRun.rows.push({id: "agent_run", contextPackId: "agent_pack", exportRefJson: await seal(ref("agent_pack"))});
  records.agentQualityReview.rows.push({id: "agent_review", contextPackId: "agent_pack", agentRunId: "agent_run",
    fallbackMetadataJson: { runBinding: lineageDigest(records.agentRun.rows[0]), ...await seal(ref("agent_run"), ref("agent_pack")) }});
  records.agentMarkdownFileVersion.rows.push({id: "agent_file", fileId: "file", fileSetId: "set",
    file: { fileSetId: "set", fileKind: "agents" }, contentMarkdown: "Instructions", contentHash: sha256("Instructions"), sourceRefsJson: {
    sources: [{sourceRefType: "agent_quality_review", sourceRefId: "agent_review"}], ...await seal(ref("agent_review"))
  }});
  return { db, records, check };
}

describe("Agent derivative access", () => {
  it.each(["revoke", "replace", "membership"] as const)("blocks every downstream copy after %s", async change => {
    const {records, check} = await fixture();
    expect(await check()).toEqual(targets.map(() => true));
    if (change === "revoke") records.projectContextEntry.rows.pop();
    if (change === "replace") records.projectContextEntry.rows[1].bodyHash = "changed";
    if (change === "membership") records.projectMember.findFirst.mockResolvedValue(null);
    expect(await check()).toEqual(targets.map(() => false));
  });

  it("detects a same-time pack refresh even if the replacement is independently accessible", async () => {
    const {records, check} = await fixture();
    records.agentContextPack.rows[0].sources[0].id = "replacement";
    expect(await check()).toEqual([true, true, true, true, false, false, false]);
  });

  it("rejects unknown and omitted roots, missing review parents and unsealed historical file versions", async () => {
    const {records, check} = await fixture();
    const pack = records.agentContextPack.rows[0];
    pack.sources[0].sourceRefType = "not_a_source";
    expect((await check()).slice(3)).toEqual([false, false, false, false]);
    pack.sources[0].sourceRefType = "dashboard_snapshot";
    const original = pack.sectionsJson;
    pack.sectionsJson = {__lineage: {v: 1, refs: []}};
    expect((await check()).slice(3)).toEqual([false, false, false, false]);
    pack.sectionsJson = original;
    records.agentQualityReview.rows[0].fallbackMetadataJson = {__lineage: {v: 1, refs: []}};
    records.agentMarkdownFileVersion.rows[0].sourceRefsJson = [];
    expect(await check()).toEqual([true, true, true, true, true, false, false]);
  });
});

it("paginates and counts only currently readable packs and runs, including follow-up pressure", async () => {
  const projects = { ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager", project: { orgId } }) };
  const time = new Date(0);
  const source = { projectId, orgId, sourceRefType: "project_context", sourceRefId: "gone" };
  const packs = [
    { id: "restricted", orgId, title: "Hidden task", createdAt: time, sources: [source], sourceCount: 1,
      sectionsJson: { __lineage: { v: 1, refs: [ref("project_context", "gone")] } } },
    { id: "visible", orgId, title: "Visible task", createdAt: time, sources: [], sourceCount: 0,
      sectionsJson: { __lineage: { v: 1, refs: [] } } }
  ];
  const runs = [
    { id: "restricted-run", contextPackId: "restricted", taskTitle: "Hidden task", createdAt: time, updatedAt: time,
      status: "needs_follow_up", requiresHumanReview: true,
      exportRefJson: { __lineage: { v: 1, refs: [{ kind: "agent_pack", id: "restricted", hash: "stale" }] } } },
    { id: "ordinary-run", taskTitle: "Visible task", contextPackId: null, exportRefJson: null, createdAt: time,
      updatedAt: time, status: "completed", requiresHumanReview: true }
  ];
  const table = (rows: { id: string }[]) => ({
    findMany: vi.fn(async ({ where }: any) => rows.filter(row => !where.id || where.id.in.includes(row.id)))
  });
  const db: any = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "viewer" }]),
    projectMember: activeAgentMember(orgId), projectContextEntry: table([]), agentContextPack: table(packs), agentRun: table(runs)
  };
  const packService = new AgentContextPackService(db, {} as any, projects as any, {} as any);
  const runService = new AgentRunMemoryService(db, projects as any, {} as any);
  const page = { page: 1, pageSize: 1 };
  const entries = await packService.listPacks(projectId, actor, page);
  const history = await runService.listRuns(projectId, actor, page);
  const summary = await runService.getProjectAgentRunSummary(projectId, actor);
  expect(entries).toMatchObject({ items: [{ id: "visible" }], meta: { totalCount: 1, totalPages: 1 } });
  expect(history).toMatchObject({ items: [{ id: "ordinary-run" }], meta: { totalCount: 1, totalPages: 1 } });
  expect(summary).toMatchObject({ needingFollowUp: 0, needingReview: 1, recent: [{ id: "ordinary-run" }] });
  expect(JSON.stringify([entries, history, summary])).not.toContain("Hidden task");
});
