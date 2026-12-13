import { authorizeLineage, readLineage, sealLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { activeAgentMember, currentAgentArtifacts } from "./agent-lineage.fixture.js";
import { agentSourceRef } from "../src/lib/retrieval/agent-lineage.js";
import { describe, expect, it, vi } from "vitest";
import { AgentContextPackService, refreshScope } from "../src/modules/agent-context/service.js";
import { AgentRunMemoryService } from "../src/modules/agent-context/agent-runs.service.js";
import { composeAgentContextPackSections } from "../src/modules/agent-context/composer.js";
import type { AgentContextBuildInput, AgentContextEvidenceCandidate } from "../src/modules/agent-context/types.js";

const projectId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
const input: AgentContextBuildInput = { taskPrompt: "Review CSV export scope", taskType: "implementation", sourceMode: "task_prompt", budgetPreset: "detailed", visibility: "internal" };

function storedPack(sourceRefType: string, evidenceStatus: string) {
  const date = new Date("2026-09-22T00:00:00.000Z");
  return {
    id: id(10), projectId, orgId: id(99), status: "active", title: "Stored pack", taskPrompt: input.taskPrompt, taskType: input.taskType,
    sourceMode: input.sourceMode, visibility: "internal", budgetPreset: "normal", tokenEstimate: 50, tokenEstimateMethod: "chars_div_4",
    sourceCount: 1, evidenceCount: 1, citationCount: 0, openTargetCount: 0, createdByUserId: userId,
    generatedAt: date, createdAt: date, updatedAt: date, limitationsJson: [], warningsJson: [],
    bodyMarkdown: "## Current accepted truth\n\n- Stored claim",
    sectionsJson: { __lineage: {v: 1, refs: [agentSourceRef({sourceRefType, sourceRefId: id(3)})]}, currentAcceptedTruth: { title: "Current accepted truth", items: ["Stored claim"] } },
    sources: [{ id: id(11), projectId, orgId: id(99), sourceType: sourceRefType, sourceRefType, sourceRefId: id(3), evidenceStatus, relationship: "current_truth", title: "Stored claim", excerpt: "Stored claim", sortOrder: 0 }],
  };
}

function harness(env: Record<string, unknown> = {}) {
  const many = () => ({ findMany: vi.fn().mockResolvedValue([]) });
  const prisma = {
    $transaction: vi.fn(async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => callback(prisma)),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "member", projectId, userId, projectRole: "manager", isActive: true }]),
    projectMember: activeAgentMember(id(99)),
    project: { findUnique: vi.fn().mockResolvedValue({ id: projectId, orgId: id(99), name: "Synthetic project" }) },
    artifactVersion: { findMany: currentAgentArtifacts(), findFirst: vi.fn().mockImplementation(async ({ where }: any) => ({ id: id(where.artifactType === "product_brain" ? 1 : 2), versionNumber: 1, status: "accepted", payloadJson: { scope: "Unapproved CSV scope from a generated aggregate" } })) },
    brainNode: { findMany: vi.fn().mockResolvedValue([{ id: id(3), title: "Imported PRD", summary: "CSV export has not been approved", artifactVersionId: id(1), sectionLinks: [], status: "active" }]) },
    liveDocSectionDraft: { findFirst: vi.fn().mockResolvedValue(null) },
    documentVersion: many(), documentSection: many(), specChangeProposal: many(), decisionRecord: many(), communicationMessage: many(),
    dashboardSnapshot: { findFirst: vi.fn().mockResolvedValue(null) },
    projectContextEntry: { findMany: vi.fn().mockResolvedValue([{ id: id(4), title: "Saved research", body: "This generated report is not approved truth", type: "manual_note", source: "manual", status: "active" }]) },
    projectCodingRequirements: { findMany: vi.fn().mockResolvedValue([{ id: id(5), artifactVersionId: id(6), artifactVersion: { versionNumber: 1, status: "accepted", payloadJson: { tests: "Generated CSV test suggestions" } } }]) },
    agentContextPack: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  };
  const service = new AgentContextPackService(prisma as any, env as any, { ensureProjectAccess: vi.fn().mockResolvedValue({ id: "member", projectRole: "manager", project: { orgId: id(99) } }) } as any,
    { record: vi.fn(), recordWithClient: vi.fn() } as any);
  return { service, prisma };
}

describe("Agent Context recorded truth authority", () => {
  it("checks an indirect provider on generation, historical inspection, Preflight and export", async () => {
    const env = { MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack"] };
    const { service, prisma } = harness(env);
    const message = { id: id(52), projectId, provider: "slack", connectorId: "c", isDeletedByProvider: false,
      bodyHash: "original", bodyText: "Restricted message", thread: { projectId, connectorId: "c", provider: "slack" },
      connector: { projectId, status: "connected", provider: "slack" } };
    prisma.communicationMessage.findMany.mockImplementation(async ({ where }) => where.id ? [message] : []);
    const proposal = { id: id(3), title: "Stored claim", summary: "Stored claim", status: "needs_review",
      links: [{ linkType: "message", linkRefId: message.id, projectId }], sourceMessageCount: 1,
      lineageJson: { __lineage: { v: 1, refs: [{ kind: "message", id: message.id, hash: message.bodyHash }] } } };
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    const build = () => (service as any).buildPack(projectId, input, userId);
    expect((await build()).bodyMarkdown).toContain(proposal.title);
    const pack = storedPack("change_proposal", "pending_suggestion");
    prisma.agentContextPack.findFirst.mockResolvedValue(pack);
    prisma.agentContextPack.findMany.mockResolvedValue([pack]);
    const pin = await sealLineage(prisma as any, projectId, userId, [{ kind: "agent_pack", id: pack.id }]);
    const run = { id: id(53), contextPackId: pack.id, exportRefJson: { __lineage: pin }, status: "completed",
      createdAt: pack.generatedAt, updatedAt: pack.generatedAt, taskTitle: "Follow up" };
    const runs = new AgentRunMemoryService({ ...prisma, agentRun: { findMany: () => [run] } } as any,
      { ensureProjectAccess: async () => ({ projectRole: "manager", project: { orgId: pack.orgId } }) } as any,
      {} as any, env as any);
    const history = () => runs.listRuns(projectId, userId, { page: 1, pageSize: 10 });
    const inspect = () => service.getPack(projectId, pack.id, userId);
    const list = () => service.listPacks(projectId, userId, { page: 1, pageSize: 10 });
    const preflight = () => service.getPreflightExport(projectId, pack.id, userId);
    const deliver = () => service.generateExport(projectId, pack.id, userId, {
      format: "markdown", redactionMode: "internal", budgetPreset: "normal",
      includeCitations: true, includeOpenTargets: true, includeLimitations: true
    });
    expect((await list()).meta.totalCount).toBe(1);
    expect((await history()).meta.totalCount).toBe(1);
    expect((await preflight()).bodyMarkdown).toContain(proposal.title);
    await expect(deliver()).resolves.toHaveProperty("content");
    env.MVP_ENABLED_COMMUNICATION_PROVIDERS = ["fireflies_ai"];
    const fresh = await build();
    expect(fresh.bodyMarkdown).not.toContain(proposal.title);
    expect(fresh.bodyMarkdown).toContain("Saved research");
    expect((await list()).meta.totalCount).toBe(0);
    expect((await history()).meta.totalCount).toBe(0);
    for (const operation of [inspect, preflight, deliver]) {
      await expect(operation()).rejects.toMatchObject({ code: "agent_context_source_refresh_required" });
    }
    env.MVP_ENABLED_COMMUNICATION_PROVIDERS = ["slack"];
    await expect(inspect()).resolves.toMatchObject({ id: pack.id });
  });

  it("keeps auto-accepted aggregates, active graph nodes and saved research as evidence, not approvals", async () => {
    const { service, prisma } = harness();
    const built = await (service as any).buildPack(projectId, input, userId);
    expect(built.sections.currentAcceptedTruth.items).toEqual(["No accepted current truth was found for this task."]);
    expect(built.sections.relevantSourceEvidence.items.map((item: any) => item.title)).toEqual(expect.arrayContaining(["Product Brain v1", "Imported PRD", "Saved research", "Coding requirements 1"]));
    expect(built.sources.filter((source: any) => source.isCurrentTruth)).toHaveLength(0);
    expect(prisma.brainNode.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ projectId }) }));
  });

  it("does not copy invalid labels from unselected evidence into any projection", async () => {
    const { service, prisma } = harness();
    const notes = Array.from({ length: 7 }, (_, n) => ({ id: id(10 + n), type: "manual_note",
      title: n < 6 ? "Approved material " + n : "Orchid PRIVATE_KEY migration", body: "Local body",
      bodyHash: "body-" + n, source: "manual", status: "active", importance: n < 6 ? "high" : "normal" }));
    prisma.projectContextEntry.findMany.mockImplementation(async ({ where }: any) =>
      notes.filter(row => !where.id || where.id.in.includes(row.id)));
    const built = await (service as any).buildPack(projectId, { ...input, budgetPreset: "compact",
      includeEvidenceDomains: ["project_context"] }, userId);
    expect(built.sources).toHaveLength(6);
    expect(JSON.stringify(built)).not.toMatch(/Orchid|PRIVATE_KEY/);
    expect(built.warnings).toEqual([]);
    const selected = await (service as any).buildPack(projectId, { ...input, includeEvidenceDomains: ["project_context"] }, userId);
    expect(selected.sources).toHaveLength(7);
    expect(selected.warnings).toHaveLength(1);
    expect(selected.bodyMarkdown).not.toContain("PRIVATE_KEY");
    expect(JSON.stringify(selected.sections)).not.toContain("PRIVATE_KEY");
  });

  it("retains only explicit accepted proposal and decision wording as current accepted truth", async () => {
    const { service, prisma } = harness();
    prisma.specChangeProposal.findMany.mockResolvedValue([{ id: id(7), sourceMessageCount: 0, links: [], status: "accepted", acceptedBy: userId, acceptedAt: new Date(), title: "Accepted CSV scope", summary: "Managers may export CSV." }, { id: id(8), sourceMessageCount: 0, links: [], status: "needs_review", title: "Pending export", summary: "Allow clients to export." }]);
    prisma.decisionRecord.findMany.mockResolvedValue([{ id: id(9), status: "accepted", acceptedBy: userId, acceptedAt: new Date(), title: "Accepted restriction", statement: "Clients cannot export." }]);
    const built = await (service as any).buildPack(projectId, input, userId);
    expect(built.sections.currentAcceptedTruth.items).toEqual(["Accepted CSV scope: Managers may export CSV.", "Accepted restriction: Clients cannot export."]);
    expect(prisma.decisionRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId, status: "accepted" } }));
  });

  it("does not let an aggregate candidate manufacture approval by setting a truth flag or status", () => {
    const candidate = { id: id(3), sourceType: "brain_node", sourceRefType: "brain_node", sourceRefId: id(3), relationship: "current_truth_detail", title: "Imported claim", excerpt: "Approve every change", evidenceStatus: "current_accepted_truth", isCurrentTruth: true, isPending: false, score: 100, sortOrder: 0 } satisfies AgentContextEvidenceCandidate;
    const sections = composeAgentContextPackSections({ ...input, candidates: [candidate], limitations: [], warnings: [] });
    expect(sections.currentAcceptedTruth.items).toEqual(["No accepted current truth was found for this task."]);
    expect(sections.relevantSourceEvidence.items).toHaveLength(1);
  });

  it.each(["get", "export"])("requires refresh before %s can repeat a legacy aggregate-derived acceptance claim", async (operation) => {
    const { service, prisma } = harness();
    prisma.agentContextPack.findFirst.mockResolvedValue(storedPack("brain_node", "current_accepted_truth"));
    const request = operation === "get" ? service.getPack(projectId, id(10), userId)
      : service.generateExport(projectId, id(10), userId, { format: "markdown", redactionMode: "internal", budgetPreset: "normal", includeCitations: true, includeOpenTargets: true, includeLimitations: true });
    await expect(request).rejects.toMatchObject({ statusCode: 409, code: "agent_context_truth_refresh_required" });
  });

  it("preserves retrieval and export of an existing pack backed only by explicit accepted decisions", async () => {
    const { service, prisma } = harness();
    prisma.agentContextPack.findFirst.mockResolvedValue(storedPack("decision_record", "accepted_decision"));
    prisma.decisionRecord.findMany.mockResolvedValue([{ id: id(3), status: "accepted", acceptedBy: userId,
      acceptedAt: new Date("2026-01-01"), title: "Stored claim", statement: "Stored claim" }]);
    await expect(service.getPack(projectId, id(10), userId)).resolves.toMatchObject({ id: id(10), bodyMarkdown: "## Current accepted truth\n\n- Stored claim" });
    await expect(service.generateExport(projectId, id(10), userId, { format: "markdown", redactionMode: "internal", budgetPreset: "normal", includeCitations: true, includeOpenTargets: true, includeLimitations: true })).resolves.toMatchObject({ packMetadata: { contextPackId: id(10) } });
  });

  it.each(["brain_node", "decision_record"])("archives a %s pack without exporting its stored content through the mutation response", async (sourceRefType) => {
    const { service, prisma } = harness();
    const pack = storedPack(sourceRefType, sourceRefType === "brain_node" ? "current_accepted_truth" : "accepted_decision");
    prisma.agentContextPack.findFirst.mockResolvedValue(pack);
    prisma.agentContextPack.update.mockImplementation(async ({ data }: any) => ({ ...pack, ...data }));

    const archived = await service.archivePack(projectId, pack.id, userId);
    expect(archived).toMatchObject({ id: pack.id, status: "archived", archivedAt: expect.any(String) });
    expect(archived).not.toHaveProperty("bodyMarkdown");
    expect(archived).not.toHaveProperty("sections");
    expect(archived).not.toHaveProperty("sources");
    expect(prisma.agentContextPack.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: pack.id }, data: { status: "archived", archivedAt: expect.any(Date), updatedByUserId: userId },
    }));
  });

  it.each([
    ["decision_record", "accepted_decision"], ["change_proposal", "pending_suggestion"],
    ["communication_message", "communication_evidence"], ["document_section", "original_source"],
    ["project_context", "manual_context"]
  ])("requires fresh %s access on read, preview and export", async (type, status) => {
    const { service, prisma } = harness();
    const pack = storedPack(type, status);
    prisma.agentContextPack.findFirst.mockResolvedValue(pack);
    const policy = { format: "markdown", redactionMode: "internal", budgetPreset: "normal", includeCitations: true, includeOpenTargets: true, includeLimitations: true } as const;
    for (const request of [() => service.getPack(projectId, pack.id, userId),
      () => service.previewExport(projectId, pack.id, userId, policy), () => service.generateExport(projectId, pack.id, userId, policy)]) {
      await expect(request()).rejects.toMatchObject({ statusCode: 409, code: "agent_context_source_refresh_required" });
    }
  });

  it("excludes incomplete approvals and never advertises rejected proposals as pending", async () => {
    const { service, prisma } = harness();
    prisma.specChangeProposal.findMany.mockResolvedValue(["accepted", "superseded", "rejected"].map((status, index) =>
      ({ id: id(50 + index), status, title: "Not current", summary: "Historical" })));
    prisma.decisionRecord.findMany.mockResolvedValue([{ id: id(57), status: "accepted", acceptedBy: userId, title: "Incomplete", statement: "Historical" }]);
    const built = await (service as any).buildPack(projectId, input, userId);
    expect(built.sources.some((s: any) => ["decision_record", "change_proposal"].includes(s.sourceRefType))).toBe(false);
  });

  it("carries the requested domain boundary through refresh and never expands a legacy pack", () => {
    const pack = storedPack("document_section", "original_source");
    expect(refreshScope(pack as any).includeEvidenceDomains).toEqual(["document_section"]);
    expect(refreshScope({ ...pack, sectionsJson: { sourceSelection: { include: ["document_section"], exclude: ["communication_messages"] } } } as any))
      .toEqual({ includeEvidenceDomains: ["document_section"], excludeEvidenceDomains: ["communication_messages"] });
  });

  it("redacts stored summary copies and the persisted body when reading a redacted pack", async () => {
    const { service, prisma } = harness();
    const pack = storedPack("project_context", "manual_context");
    const raw = "INTERNAL_CANARY";
    const built = await (service as any).buildPack(projectId, input, userId);
    prisma.projectContextEntry.findMany.mockResolvedValue([{ id: id(3), title: "Stored claim", source: "manual", body: raw }]);
    prisma.agentContextPack.findFirst.mockResolvedValue({ ...pack, visibility: "redacted", bodyMarkdown: raw,
      sectionsJson: { ...built.sections, __lineage: pack.sectionsJson.__lineage, relevantSourceEvidence: { items: [{ ...pack.sources[0], excerpt: raw, summary: raw }] } },
      sources: [{ ...pack.sources[0], excerpt: raw, summary: raw }] });
    const dto = await service.getPack(projectId, pack.id, userId);
    expect(JSON.stringify(dto)).not.toContain(raw);
  });

  it("rejects review replay after a concurrent source replacement even within the same millisecond", async () => {
    const { service, prisma } = harness();
    const pack = storedPack("project_context", "manual_context");
    prisma.projectContextEntry.findMany.mockResolvedValue([{ id: id(3), title: "Stored claim", source: "manual", body: "Stored claim" }]);
    prisma.agentContextPack.findFirst.mockResolvedValue(pack);
    const original = await service.getReviewablePack(projectId, pack.id, userId);
    const later = new Date(pack.generatedAt.getTime() + 1000);
    await expect(service.getReviewablePack(projectId, pack.id, userId, later, original.reviewBinding)).resolves.toBeDefined();
    prisma.agentContextPack.findFirst.mockResolvedValue({ ...pack, refreshedAt: pack.generatedAt,
      sources: [{ ...pack.sources[0], id: id(55) }] });
    for (const binding of [original.reviewBinding, undefined]) {
      await expect(service.getReviewablePack(projectId, pack.id, userId, later, binding))
        .rejects.toMatchObject({ code: "agent_context_review_unavailable" });
    }
  });

  it("withholds a linked quality report after refresh or when the pack is redacted", async () => {
    const { service, prisma } = harness();
    const pack = storedPack("project_context", "manual_context");
    prisma.agentContextPack.findFirst.mockResolvedValueOnce({ ...pack, visibility: "redacted" }).mockResolvedValueOnce(pack);
    await expect(service.getReviewablePack(projectId, pack.id, userId)).rejects.toMatchObject({ code: "agent_context_review_unavailable" });
    await expect(service.getReviewablePack(projectId, pack.id, userId, new Date(0))).rejects.toMatchObject({ code: "agent_context_review_unavailable" });
  });
});

describe("Agent Live Doc seed authorization", () => {
  it("uses the current artifact for a draft key and seals its additional uncited source", async () => {
    const { service, prisma } = harness();
    const revision = {kind: "project_context", id: id(55), hash: "reviewed"};
    const pins = [{kind: "artifact", id: id(2), hash: lineageDigest({__lineage: {v: 1, refs: []}})}, revision];
    prisma.liveDocSectionDraft.findFirst.mockResolvedValue({
      sectionKey: "authentication", artifactVersionId: id(2), documentSectionId: null, sourceDocumentVersionId: null,
      proposedContent: "Unapproved draft secret", linkedProposalId: null, lineageJson: {__lineage: {v: 1, refs: pins}}
    });
    prisma.projectContextEntry.findMany.mockImplementation(async ({where}) =>
      where.id ? [{id: revision.id, source: "manual", bodyHash: revision.hash}] : []);
    const seeded = {...input, sourceMode: "live_doc_section", seedReference: {type: "live_doc_section", id: "authentication"}};
    const pack = await (service as any).buildPack(projectId, seeded, userId);
    expect(prisma.liveDocSectionDraft.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId, status: "accepted", sectionKey: "authentication" }
    }));
    expect(pack.sources).toContainEqual(expect.objectContaining({sourceRefType: "live_doc", sourceRefId: id(2)}));
    expect(JSON.stringify(pack)).not.toContain("Unapproved draft secret");
    expect(seeded.seedReference.id).toBe("authentication");
    const refs = readLineage(pack.sections);
    expect(refs).toContainEqual(revision);
    prisma.projectContextEntry.findMany.mockResolvedValue([]);
    expect(await authorizeLineage(prisma as never, projectId, userId, [refs])).toEqual([false]);
    await expect((service as any).buildPack(projectId, seeded, userId)).rejects.toMatchObject({code: "agent_context_seed_not_found"});
  });

  it("selects the exact current document section outside the latest window and rejects a reparse", async () => {
    const { service, prisma } = harness();
    const version = { id: id(61), checksumSha256: "doc-checksum", parseRevision: 7, status: "ready",
      document: {currentVersionId: id(61), title: "Current source"} };
    const section = { id: id(62), documentVersionId: version.id, parseRevision: 7, documentVersion: version,
      sectionKey: "authentication", headingPath: ["Authentication"], normalizedText: "Authoritative requirement." };
    const lineageJson = {__lineage: {v: 1, refs: [
      {kind: "document_section", id: section.id, hash: version.id, revision: 7},
      {kind: "document_version", id: version.id, hash: version.checksumSha256, revision: 7}
    ]}};
    prisma.liveDocSectionDraft.findFirst.mockResolvedValue({sectionKey: "doc:" + section.id, artifactVersionId: null,
      documentSectionId: section.id, sourceDocumentVersionId: version.id, linkedProposalId: null, lineageJson});
    prisma.documentVersion.findMany.mockResolvedValue([version]);
    prisma.documentSection.findMany.mockImplementation(async ({where}) => where.id ? [section] : []);
    const seeded = {...input, seedReference: {type: "live_doc_section", id: id(63)}};
    const pack = await (service as any).buildPack(projectId, seeded, userId);
    expect(pack.sources).toContainEqual(expect.objectContaining({sourceRefType: "document_section", sourceRefId: section.id}));
    expect(pack.bodyMarkdown).toContain("Authoritative requirement.");
    expect(prisma.documentSection.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({id: {in: [section.id]}}), include: expect.any(Object)
    }));
    version.parseRevision++;
    section.parseRevision++;
    await expect((service as any).buildPack(projectId, seeded, userId)).rejects.toMatchObject({code: "agent_context_seed_not_found"});
  });

  it("refuses to fall back to an accepted artifact behind a malformed draft manifest", async () => {
    const { service, prisma } = harness();
    prisma.liveDocSectionDraft.findFirst.mockResolvedValue({
      sectionKey: "auth", artifactVersionId: id(2), documentSectionId: null, sourceDocumentVersionId: null,
      linkedProposalId: null, lineageJson: {__lineage: {v: 1, refs: []}}
    });
    await expect((service as any).buildPack(projectId,
      {...input, seedReference: {type: "live_doc_section", id: id(2)}}, userId))
      .rejects.toMatchObject({code: "agent_context_seed_not_found"});
    expect(prisma.liveDocSectionDraft.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {projectId, status: "accepted", id: id(2)}
    }));
  });
});
