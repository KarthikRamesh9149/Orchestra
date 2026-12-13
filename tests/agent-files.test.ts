import { activeAgentMember, currentAgentArtifacts, connectedMessage } from "./agent-lineage.fixture.js";
import { sha256 } from "../src/modules/agent-files/sync.js";
import { createAgentFileSetSchema } from "../src/modules/agent-files/schemas.js";
import { authorizeLineage } from "../src/lib/retrieval/lineage.js";
import { describe, expect, it, vi } from "vitest";
import { AGENT_MARKDOWN_TEMPLATE_VERSION, DEFAULT_AGENT_MARKDOWN_FILES } from "../src/modules/agent-files/default-files.js";
import { AgentFilesService } from "../src/modules/agent-files/service.js";

const projectId = "37e6d602-cc1b-4cc9-bc6c-5547241fbf90";
const orgId = "11111111-1111-4111-8111-111111111111";
const actorUserId = "22222222-2222-4222-8222-222222222222";
const fileSetId = "33333333-3333-4333-8333-333333333333";

function createHarness(env: any = { MVP_MODE: true, MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai"] }) {
  const fileSets: any[] = [];
  const files: any[] = [];
  const versions: any[] = [];
  const syncRuns: any[] = [];
  const qualityReports: any[] = [];
  const driftReports: any[] = [];
  let productBrainId = "brain-v1";
  let productBrainVersionNumber = 1;
  let wording: Record<string, unknown> = {};
  let acceptedChangeSummary = "MCP is read-only by default.";

  const prisma = {
    projectMember: activeAgentMember(orgId),
    $queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const query = sql.join("");
      if (query.includes("FROM agent_markdown_file_sets")) return [{ id: values[0] }];
      if (query.includes("dashboard snapshot") || query.includes("dashboard delivery")) return [{ id: actorUserId, snapshot: "consistent" }];
      return [];
    }),
    $transaction: vi.fn(async (work: (db: unknown) => Promise<unknown>): Promise<unknown> => work(prisma)),
    project: {
      findFirst: vi.fn(async () => ({name: "Orchestra Backend", description: "Product memory"})),
      findUnique: vi.fn(async () => ({
        id: projectId,
        orgId,
        name: "Orchestra Backend",
        description: "Product Brain for humans and agents. OPENAI_API_KEY=sk-testsecret000000000000 DATABASE_URL=postgresql://example"
      }))
    },
    agentMarkdownFileSet: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: fileSetId, status: "active", ...data, createdAt: new Date("2026-05-01T00:00:00.000Z"), updatedAt: new Date("2026-05-01T00:00:00.000Z"), archivedAt: null };
        fileSets.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const row = fileSets.find((item) => item.id === where.id || item.projectId === where.projectId);
        return row ? { ...row, files: files.filter((file) => file.fileSetId === row.id).sort((a, b) => a.generationOrder - b.generationOrder).map((file) => ({ ...file, versions: versions.filter((version) => version.fileId === file.id).sort((a, b) => b.versionNumber - a.versionNumber).slice(0, 1) })) } : null;
      }),
      findMany: vi.fn(async () => fileSets.map((row) => ({ ...row, files: files.filter((file) => file.fileSetId === row.id) }))),
      update: vi.fn(async ({ where, data }: any) => {
        const row = fileSets.find((item) => item.id === where.id);
        if (row) Object.assign(row, data, { updatedAt: new Date("2026-05-02T00:00:00.000Z") });
        return row;
      })
    },
    agentMarkdownFile: {
      createMany: vi.fn(async ({ data }: any) => {
        data.forEach((item: any, index: number) => files.push({ id: `37e6d602-cc1b-4cc9-bc6c-5547241fbf9${index}`, ...item, status: item.status ?? "active", createdAt: new Date("2026-05-01T00:00:00.000Z"), updatedAt: new Date("2026-05-01T00:00:00.000Z"), archivedAt: null }));
        return { count: data.length };
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const file = files.find((item) => item.id === where.id && item.fileSetId === where.fileSetId);
        return file ? { ...file, versions: versions.filter((version) => version.fileId === file.id).sort((a, b) => b.versionNumber - a.versionNumber).slice(0, 1) } : null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const file = files.find((item) => item.id === where.id);
        if (file) Object.assign(file, data, { updatedAt: new Date("2026-05-04T00:00:00.000Z") });
        return file;
      })
    },
    agentMarkdownFileVersion: {
      findFirst: vi.fn(async ({ where }: any) => versions.filter((version) => version.fileId === where.fileId).sort((a, b) => b.versionNumber - a.versionNumber)[0] ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `version-${versions.length + 1}`, ...data, createdAt: new Date("2026-05-03T00:00:00.000Z") };
        versions.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: any) => versions.filter((version) =>
        where.id?.in ? where.id.in.includes(version.id) : version.fileId === where.fileId)
        .map(version => ({ ...version, file: files.find(file => file.id === version.fileId) })))
    },
    agentMarkdownSyncRun: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `sync-${syncRuns.length + 1}`, ...data, createdAt: new Date("2026-05-03T00:00:00.000Z") };
        syncRuns.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: any) => syncRuns.filter((row) => row.projectId === where.projectId && (where.id?.in ? where.id.in.includes(row.id) : row.fileSetId === where.fileSetId))),
      findFirst: vi.fn(async ({ where }: any) => syncRuns.find((row) => row.id === where.id && row.projectId === where.projectId && row.fileSetId === where.fileSetId) ?? null),
      update: vi.fn(async ({ where, data }: any) => {
        const row = syncRuns.find((item) => item.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      })
    },
    agentMarkdownFileQualityReport: {
      findMany: vi.fn(async ({ where }: any) => qualityReports.filter(row => where.id.in.includes(row.id))),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `quality-${qualityReports.length + 1}`, ...data, createdAt: new Date("2026-05-05T00:00:00.000Z") };
        qualityReports.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) => qualityReports.filter((row) => row.projectId === where.projectId && row.fileSetId === where.fileSetId).at(-1) ?? null)
    },
    agentMarkdownFileDriftReport: {
      findMany: vi.fn(async ({ where }: any) => driftReports.filter(row => where.id.in.includes(row.id))),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `drift-${driftReports.length + 1}`, ...data, createdAt: new Date("2026-05-05T00:00:00.000Z") };
        driftReports.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) => driftReports.filter((row) => row.projectId === where.projectId && row.fileSetId === where.fileSetId).at(-1) ?? null)
    },
    artifactVersion: {
      findMany: currentAgentArtifacts(),
      findFirst: vi.fn(async ({ where }: any) =>
        where.artifactType === "product_brain"
          ? { id: productBrainId, projectId, artifactType: "product_brain", versionNumber: productBrainVersionNumber, status: "accepted", payloadJson: { mission: "Keep Product Brain current." }, changeSummary: "Accepted truth", createdAt: new Date("2026-05-01T00:00:00.000Z") }
          : { id: "live-v1", projectId, artifactType: "live_doc", versionNumber: 1, status: "accepted", payloadJson: { summary: "Live Doc current layer." }, changeSummary: "Current live doc", createdAt: new Date("2026-05-01T00:00:00.000Z") }
      )
    },
    brainNode: { findMany: vi.fn(async () => [{ id: "node-1", artifactVersionId: "brain-v1", sectionLinks: [], title: "Agent safety", summary: "Agents cannot mutate Product Brain.", status: "accepted", createdAt: new Date("2026-05-01T00:00:00.000Z") }]) },
    specChangeProposal: { findMany: vi.fn(async () => [{ id: "change-1", acceptedBy: actorUserId, sourceMessageCount: 0, links: [], title: "Accepted MCP safety", summary: acceptedChangeSummary, status: "accepted", ...wording, acceptedAt: new Date("2026-05-01T00:00:00.000Z") }]) },
    decisionRecord: { findMany: vi.fn(async () => [{ id: "decision-1", acceptedBy: actorUserId, title: "Branch safety", statement: "Do not merge main into mvp-v0.", status: "accepted", acceptedAt: new Date("2026-05-01T00:00:00.000Z") }]) },
    projectCodingRequirements: { findMany: vi.fn(async () => [{ id: "coding-1", artifactVersionId: "coding-v1", artifactVersion: { payloadJson: { backend: "Project-scoped APIs only." } } }]) },
    projectDiagram: { findMany: vi.fn(async () => []) },
    projectResponsibility: { findMany: vi.fn(async () => []) },
    projectContextEntry: {
      findMany: vi.fn(async () => [
        {
          id: "ctx-1", source: "manual",
          title: "Manual note",
          body: "Do not guess open questions. OPENAI_API_KEY=sk-testsecret000000000000 DATABASE_URL=postgresql://example"
        }
      ])
    },
    communicationMessage: {
      // The discovery query sees every eligible provider. Lineage resolution
      // then requests only the selected IDs, as Prisma does in PostgreSQL.
      findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) => [
        { id: "slack-1", provider: "slack", bodyText: "hidden Slack text should not leak", sentAt: new Date("2026-05-01T00:00:00.000Z") },
        { id: "ff-1", provider: "fireflies_ai", bodyText: "Fireflies evidence says preserve citations.", sentAt: new Date("2026-05-01T00:00:00.000Z") },
        { id: "granola-1", provider: "granola", bodyText: "Granola evidence says scope changed in the kickoff note.", sentAt: new Date("2026-05-01T00:00:00.000Z") }
      ].filter(row => !where.id || where.id.in.includes(row.id))
        .map(row => connectedMessage({ ...row, bodyHash: sha256(row.bodyText) })))
    },
    agentContextPack: { findMany: vi.fn(async () => [{ id: "pack-1", sources: [], sourceCount: 0, sectionsJson: {__lineage: {v: 1, refs: []}}, title: "MCP pack", taskPrompt: "Implement safely.", generatedAt: new Date("2026-05-01T00:00:00.000Z") }]) },
    agentRun: { findMany: vi.fn(async () => [{ id: "run-1", taskTitle: "Codex implementation", provider: "codex", status: "completed", branchName: "feature/x", humanReviewResult: "unreviewed", risksFoundJson: ["Needs tests"], followUpQuestionsJson: ["Should docs be updated?"], createdAt: new Date("2026-05-02T00:00:00.000Z") }]) },
    agentQualityReview: { findMany: vi.fn(async () => [{ id: "review-1", reviewType: "agent_run_review", scoreLabel: "usable_with_warnings", recommendation: "needs_human_review", summary: "Review aid only.", findingsJson: [{ type: "test_gap", severity: "high", summary: "Tests not recorded." }], openQuestionsJson: ["Verify tests."], carryForwardNotesJson: ["Do not treat review as truth."], createdAt: new Date("2026-05-03T00:00:00.000Z") }]) },
    dashboardSnapshot: { findFirst: vi.fn(async () => null) }
  };
  const projectService = { ensureProjectAccess: vi.fn(async () => ({ id: "grant", projectId, project: { orgId },
    userId: actorUserId, canApproveTruthChanges: true, projectRole: "manager", isActive: true })) };
  const auditService = { record: vi.fn(async (_event: unknown) => undefined),
    recordWithClient: vi.fn(async (tx: unknown, event: unknown): Promise<undefined> => {
      expect(tx).toBe(prisma);
      return auditService.record(event);
    })
  };
  const service = new AgentFilesService(
    prisma as any,
    env,
    projectService as any,
    auditService as any
  );
  return {
    service,
    prisma,
    auditService,
    fileSets,
    files,
    versions,
    syncRuns,
    qualityReports,
    driftReports,
    setProductBrainVersion: (id: string, versionNumber: number) => {
      productBrainId = id;
      productBrainVersionNumber = versionNumber;
    },
    setWording: (value: Record<string, unknown>) => { wording = value; },
    setAcceptedChangeSummary: (summary: string) => {
      acceptedChangeSummary = summary;
    }
  };
}

describe("Product Brain Agent Files foundation", () => {
  it("previews unsaved defaults without fabricating persisted IDs or modifying a file table", async () => {
    const { service, fileSets, files, versions, syncRuns } = createHarness();
    const result = await service.previewDefault(projectId, actorUserId, { includeContent: true });
    expect(result.fileSetId).toBeNull();
    expect(result.files).toHaveLength(7);
    expect(result.files.every((row: any) => row.fileId === null && row.contentMarkdown.includes("Unsaved preview"))).toBe(true);
    expect([fileSets, files, versions, syncRuns]).toEqual([[], [], [], []]);
  });

  it.each(["client_safe", "implementation_only"] as const)("denies unsupported %s generation and legacy set delivery", async mode => {
    const { service, fileSets, syncRuns, versions } = createHarness();
    expect(createAgentFileSetSchema.safeParse({ redactionMode: mode }).success).toBe(false);
    await expect(service.createDefaultFileSet(projectId, actorUserId, { redactionMode: mode } as never))
      .rejects.toMatchObject({ code: "agent_file_redaction_unsupported" });
    expect(fileSets).toHaveLength(0);
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    const generated = await service.generateFileSet(projectId, set.id, actorUserId);
    fileSets[0].redactionMode = mode;
    const fileId = generated.files[0].fileId;
    const denied = { code: "agent_file_redaction_unsupported" };
    for (const read of [
      () => service.findDefault(projectId, actorUserId),
      () => service.getFile(projectId, set.id, fileId, actorUserId),
      () => service.previewFileSet(projectId, set.id, actorUserId),
      () => service.generateFileSet(projectId, set.id, actorUserId),
      () => service.refreshFileSet(projectId, set.id, actorUserId),
      () => service.getFileVersion(projectId, set.id, fileId, versions[0].id, actorUserId),
      () => service.getSyncRun(projectId, set.id, syncRuns[0].id, actorUserId),
      () => service.downloadBundle(projectId, set.id, actorUserId)
    ]) await expect(read()).rejects.toMatchObject(denied);
    expect(syncRuns).toHaveLength(1);
    expect(versions).toHaveLength(7);
  });

  it("keeps omitted content out of previews, generated files, nested source text and version metadata", async () => {
    const { service, versions, setAcceptedChangeSummary } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    setAcceptedChangeSummary("Sealed confidential design");
    for (const output of [await service.previewFileSet(projectId, set.id, actorUserId, { includeContent: false }),
      await service.generateFileSet(projectId, set.id, actorUserId, { includeContent: false })]) {
      expect(output.files).toHaveLength(7);
      expect(output.files.every((row: any) => /^[a-f0-9]{64}$/.test(row.contentHash))).toBe(true);
      expect(JSON.stringify(output)).not.toMatch(/contentMarkdown|sourceRefs|citations|openTargets|Sealed confidential design|Manual note|manual-notes/);
    }
    expect(versions).toHaveLength(7);
    expect(versions[2].contentMarkdown).toContain("Sealed confidential design");
  });

  it("renders verified acceptance, keeps independent decisions, and withholds unverifiable descriptions", async () => {
    const { service, setWording, setAcceptedChangeSummary, versions } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    setAcceptedChangeSummary("Require two reviewers");
    setWording({ newUnderstandingJson: { statement: "Require five reviewers" } });
    const view = await service.generateFileSet(projectId, set.id, actorUserId);
    expect(JSON.stringify(view)).not.toContain("Require two reviewers");
    expect(versions[2].contentMarkdown).toContain("Require five reviewers");
    expect(JSON.stringify(versions[0].sourceRefsJson)).toContain("Require five reviewers");
    for (const value of [{ newUnderstandingJson: { statement: "Require three reviewers", decision: "Require four reviewers" } },
      { decisionRecordId: "decision-1", proposalType: "decision_change" }]) {
      setWording(value);
      const result = await service.previewFileSet(projectId, set.id, actorUserId);
      expect(JSON.stringify(result)).not.toMatch(/Require (two|three|four|five) reviewers/);
      expect(result.files[2].contentMarkdown).toContain("Branch safety");
    }
  });

  it.each(["body", "reference", "hash"])("withholds a stale %s from direct, indirect and bundle replay", async change => {
    const { service, setWording, setAcceptedChangeSummary, versions, syncRuns } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    setAcceptedChangeSummary("Require two reviewers");
    setWording({ newUnderstandingJson: { statement: "Require five reviewers" } });
    await service.generateFileSet(projectId, set.id, actorUserId);
    const version = versions[2];
    const read = () => service.getFileVersion(projectId, set.id, version.fileId, version.id, actorUserId);
    expect((await read()).contentMarkdown).toContain("Require five reviewers");
    if (change === "reference") {
      version.sourceRefsJson = structuredClone(version.sourceRefsJson);
      version.sourceRefsJson.sources.find((s: any) => s.sourceRefType === "change_proposal").summary = "Require two reviewers";
    } else {
      version.contentMarkdown = version.contentMarkdown.replace("Require five reviewers", "Require two reviewers");
      if (change === "body") version.contentHash = sha256(version.contentMarkdown);
    }
    const denied = { code: "source_access_changed" };
    await expect(read()).rejects.toMatchObject(denied);
    await expect(service.getLatestFile(projectId, set.id, version.fileId, actorUserId)).rejects.toMatchObject(denied);
    await expect(service.getSyncRun(projectId, set.id, syncRuns[0].id, actorUserId)).rejects.toMatchObject(denied);
    expect((await service.listFileVersions(projectId, set.id, version.fileId, actorUserId)).meta.totalCount).toBe(0);
    const bundle = await service.downloadBundle(projectId, set.id, actorUserId);
    expect(JSON.stringify(bundle)).not.toContain("Require two reviewers");
    expect(JSON.stringify(bundle)).toContain("Require five reviewers");
  });

  it("checks the exact decision section even if the proposal and body checksum still match", async () => {
    const { service, versions } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    await service.generateFileSet(projectId, set.id, actorUserId);
    const version = versions[2];
    const read = () => service.getFileVersion(projectId, set.id, version.fileId, version.id, actorUserId);
    const original = (await read()).contentMarkdown;
    version.contentMarkdown = original.replace("Branch safety: Do not merge", "Branch safety: Merge");
    expect(version.contentMarkdown).not.toBe(original);
    version.contentHash = sha256(version.contentMarkdown);
    await expect(read()).rejects.toMatchObject({ code: "source_access_changed" });
  });

  it.each(["main", "custom"] as const)("keeps workspace provider restrictions across %s templates and saved exports", async branchProfile => {
    const env = { MVP_MODE: true, MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack", "fireflies_ai"] };
    const { service, versions, syncRuns } = createHarness(env);
    const set = await service.createDefaultFileSet(projectId, actorUserId, { branchProfile });
    const generated = await service.generateFileSet(projectId, set.id, actorUserId, { branchProfile, includeContent: true });
    expect(JSON.stringify(generated)).toContain("hidden Slack text");
    const file = versions[0];
    const messages = (manifest: { refs: Array<{ kind: string; id: string }> }) =>
      manifest.refs.filter(pin => pin.kind === "message").map(pin => pin.id).sort();
    expect(messages(file.sourceRefsJson.__lineage)).toEqual(["ff-1", "slack-1"]);
    const version = () => service.getFileVersion(projectId, set.id, file.fileId, file.id, actorUserId);
    expect((await version()).id).toBe(file.id);
    env.MVP_ENABLED_COMMUNICATION_PROVIDERS = ["fireflies_ai"];
    const denied = { code: "source_access_changed" };
    await expect(version()).rejects.toMatchObject(denied);
    await expect(service.getLatestFile(projectId, set.id, file.fileId, actorUserId)).rejects.toMatchObject(denied);
    await expect(service.getSyncRun(projectId, set.id, syncRuns[0].id, actorUserId)).rejects.toMatchObject(denied);
    expect((await service.listSyncRuns(projectId, set.id, actorUserId)).meta.totalCount).toBe(0);
    const preview = await service.previewFileSet(projectId, set.id, actorUserId, { branchProfile, includeContent: true });
    expect(JSON.stringify(preview)).not.toContain("hidden Slack text");
    expect(JSON.stringify(preview)).toContain("Fireflies evidence");
    expect(messages(syncRuns.at(-1).summaryJson.__lineage)).toEqual(["ff-1"]);
    expect(JSON.stringify(await service.downloadBundle(projectId, set.id, actorUserId))).not.toContain("slack-1");
    env.MVP_ENABLED_COMMUNICATION_PROVIDERS.push("slack");
    expect((await version()).id).toBe(file.id);
  });

  it("applies provider restrictions to indirect evidence without withdrawing unrelated project facts", async () => {
    const { prisma } = createHarness();
    prisma.artifactVersion.findMany.mockResolvedValue([
      { id: "private", status: "accepted", payloadJson: { __lineage: { v: 1, refs: [{ kind: "message", id: "slack-1" }] } } },
      { id: "other", status: "accepted", payloadJson: { __lineage: { v: 1, refs: [] } } }
    ] as never);
    const roots = ["private", "other"].map(id => [{ kind: "artifact", id }]);
    const check = (providers?: string[]) => authorizeLineage(prisma as any, projectId, actorUserId, roots,
      providers ? new Set(providers) : undefined);
    expect(await check()).toEqual([true, true]);
    expect(await check(["fireflies_ai"])).toEqual([false, true]);
    expect(await check(["slack"])).toEqual([true, true]);
  });

  it("propagates status write failures and never records publication success", async () => {
    const { service, prisma, syncRuns } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    prisma.agentMarkdownFile.update.mockRejectedValueOnce(new Error("update failed"));
    await expect(service.generateFileSet(projectId, set.id, actorUserId)).rejects.toThrow("update failed");
    expect(syncRuns).toHaveLength(0);
  });

  it("leaves status and sync runs intact on all GET projections", async () => {
    const { service, prisma, syncRuns } = createHarness();
    const set = await service.createDefaultFileSet(projectId, actorUserId);
    await service.getStaleness(projectId, set.id, actorUserId);
    await service.getDiff(projectId, set.id, actorUserId);
    await service.getManifest(projectId, set.id, actorUserId);
    await service.downloadBundle(projectId, set.id, actorUserId);
    await service.getReleaseGate(projectId, set.id, actorUserId);
    expect(prisma.agentMarkdownFile.update).not.toHaveBeenCalled();
    expect(syncRuns).toHaveLength(0);
  });

  it("inspects an absent set and previews status and manifest without writing project files", async () => {
    const { service, prisma, fileSets, syncRuns, auditService } = createHarness();
    expect(await service.findDefault(projectId, actorUserId)).toBeNull();
    expect(fileSets).toHaveLength(0);
    const created = await service.getOrCreateDefault(projectId, actorUserId);
    expect((await service.findDefault(projectId, actorUserId))?.id).toBe(created.id);
    auditService.record.mockClear();
    const status = await service.getStaleness(projectId, created.id, actorUserId, { persist: false });
    expect(status.staleFileCount).toBe(7);
    const manifest = await service.getManifest(projectId, created.id, actorUserId, { persist: false });
    expect(manifest.files).toHaveLength(7);
    expect(prisma.agentMarkdownFile.update).not.toHaveBeenCalled();
    expect(syncRuns).toHaveLength(0);
    // The provider exclusion audit remains valid even on a read-only path.
    expect(auditService.record).not.toHaveBeenCalledWith(expect.objectContaining({
      eventType: expect.stringMatching(/marked_stale|manifest_generated|version_created|file_set\.created/)
    }));
  });

  it("defines exactly seven default generated Markdown files", () => {
    expect(DEFAULT_AGENT_MARKDOWN_FILES.map((file) => file.filePath)).toEqual([
      "AGENTS.md",
      "ORCHESTRA_CONTEXT.md",
      "docs/orchestra/PRODUCT_BRAIN.md",
      "docs/orchestra/CODING_REQUIREMENTS.md",
      "docs/orchestra/OPEN_QUESTIONS.md",
      "docs/orchestra/AGENT_MEMORY.md",
      "docs/orchestra/DRIFT_AND_REVIEW.md"
    ]);
  });

  it("previews MVP-safe generated files without persisting versions or leaking disabled providers", async () => {
    const { service, prisma, auditService, versions } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const preview = await service.previewFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    expect(preview.files).toHaveLength(7);
    expect(preview.files.find((file: any) => file.filePath === "AGENTS.md")?.contentMarkdown).toContain("Do not merge main into mvp-v0");
    expect(JSON.stringify(preview)).not.toContain("hidden Slack text");
    expect(JSON.stringify(preview)).not.toContain("sk-testsecret");
    expect(JSON.stringify(preview)).not.toContain("DATABASE_URL=");
    expect(preview.limitations).toEqual(expect.arrayContaining([expect.stringContaining("does not write to GitHub")]));
    expect(versions).toHaveLength(0);
    expect(prisma.agentMarkdownSyncRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ mode: "preview" }) }));
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "agent_file.secret_like_content_redacted_or_blocked" }));
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "agent_file.previewed" }));
  });

  it("includes Slack evidence in MVP agent files when Slack is explicitly allowed", async () => {
    const { service } = createHarness({ MVP_MODE: true, MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "fireflies_ai", "slack", "clickup"] });
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const preview = await service.previewFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    expect(JSON.stringify(preview)).toContain("hidden Slack text should not leak");
  });

  it("includes Granola evidence in MVP agent files through the default provider profile", async () => {
    const { service } = createHarness({ MVP_MODE: true });
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const preview = await service.previewFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    expect(JSON.stringify(preview)).toContain("Granola evidence says scope changed in the kickoff note.");
  });

  it("generates and persists one version for every default file with content hashes and truth warnings", async () => {
    const { service, versions } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const generated = await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    expect(generated.files).toHaveLength(7);
    expect(versions).toHaveLength(7);
    expect(generated.noRepoWrite).toBe(true);
    expect(generated.files.every((file: any) => /^[a-f0-9]{64}$/.test(file.contentHash))).toBe(true);
    expect(generated.files.every((file: any) => file.contentMarkdown.includes("ORCHESTRA BEGIN generated"))).toBe(true);
    expect(generated.files.every((file: any) => file.contentMarkdown.includes("ORCHESTRA BEGIN manual-notes"))).toBe(true);
    expect(generated.files.find((file: any) => file.filePath.endsWith("AGENT_MEMORY.md"))?.contentMarkdown).toContain("implementation evidence, not Product Brain truth");
  });

  it("detects Product Brain staleness and refreshes stale files without repo writes", async () => {
    const { service, versions, setProductBrainVersion, auditService } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });
    setProductBrainVersion("brain-v2", 2);

    const staleness = await service.getStaleness(projectId, fileSet.id, actorUserId);
    expect(staleness.staleFileCount).toBe(7);
    expect(JSON.stringify(staleness)).toContain("product_brain");

    const refreshed = await service.refreshFileSet(projectId, fileSet.id, actorUserId, { staleOnly: true });
    expect(refreshed.changedFiles).toHaveLength(7);
    expect(versions).toHaveLength(14);
    expect(refreshed.noRepoWrite).toBe(true);
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "agent_file.refreshed" }));
  });

  it("detects template and projection-content staleness without relying only on Product Brain IDs", async () => {
    const { service, fileSets, setAcceptedChangeSummary } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    fileSets[0].defaultTemplateVersion = "legacy-template";
    setAcceptedChangeSummary("MCP is read-only by default and agent-file refresh must explain projection drift.");

    const staleness = await service.getStaleness(projectId, fileSet.id, actorUserId);
    expect(staleness.staleFileCount).toBe(7);
    expect(JSON.stringify(staleness)).toContain("template");
    expect(JSON.stringify(staleness)).toContain("projection_content");

    await service.refreshFileSet(projectId, fileSet.id, actorUserId, { staleOnly: true });
    expect(fileSets[0].defaultTemplateVersion).toBe(AGENT_MARKDOWN_TEMPLATE_VERSION);
  });

  it("returns deterministic manifest, diff, latest file, and download bundle contracts", async () => {
    const { service } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const generated = await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    const manifest = await service.getManifest(projectId, fileSet.id, actorUserId);
    expect(manifest.files).toHaveLength(7);
    expect(manifest.noGitHubWrite).toBe(true);

    const diff = await service.getDiff(projectId, fileSet.id, actorUserId);
    expect(diff.summary.unchanged).toBe(7);

    const latest = await service.getLatestFile(projectId, fileSet.id, generated.files[0].fileId, actorUserId);
    expect(latest.latestVersion.contentMarkdown).toContain("ORCHESTRA BEGIN generated");

    const bundle = await service.downloadBundle(projectId, fileSet.id, actorUserId);
    expect(bundle.files.map((file: any) => file.path)).toEqual(
      expect.arrayContaining(["AGENTS.md", "manifest.json", "README_GENERATED_BY_ORCHESTRA.md"])
    );
    expect(bundle.noGitHubWrite).toBe(true);
  });

  it("records local CLI conflicts as sync metadata without mutating Product Brain truth", async () => {
    const { service, files, syncRuns } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const generated = await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });
    const result = await service.reportConflict(projectId, fileSet.id, actorUserId, {
      fileId: generated.files[0].fileId,
      conflictType: "generated_zone_modified",
      markerStatus: "valid",
      localContentHash: "abc123",
      conflictSummary: "Local generated zone differs from latest Orchestra hash. ghp_123456789012345678901234567890123456"
    });

    expect(result.status).toBe("manual_conflict");
    expect(files.find((file) => file.id === generated.files[0].fileId)?.status).toBe("manual_conflict");
    expect(syncRuns.at(-1)?.mode).toBe("local_cli");
    expect(JSON.stringify(syncRuns.at(-1))).not.toContain("ghp_123456789012345678901234567890123456");
  });

  it("scores quality, detects generated-file drift, and blocks GitHub PR sync by default", async () => {
    const { service, qualityReports, driftReports, syncRuns, auditService } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, { repoOwner: "KarthikRamesh9149", repoName: "orchestrav2" });
    await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });

    const quality = await service.refreshQualityReport(projectId, fileSet.id, actorUserId, { includeEvidence: false });
    expect(quality.overallScore).toBeGreaterThan(0);
    expect(quality.readiness.noTruthMutation).toBe(true);
    expect(qualityReports).toHaveLength(1);

    const drift = await service.refreshDriftReport(projectId, fileSet.id, actorUserId, { includeEvidence: false, includeLowConfidenceFindings: true });
    expect(drift.noTruthMutation).toBe(true);
    expect(driftReports).toHaveLength(1);

    const readiness = await service.getGithubReadiness(projectId, fileSet.id, actorUserId);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toEqual(expect.arrayContaining([expect.stringContaining("FEATURE_AGENT_FILES_GITHUB_SYNC_ENABLED")]));

    const prSync = await service.syncGithubPr(projectId, fileSet.id, actorUserId, { dryRun: true, force: false });
    expect(prSync.githubWriteAttempted).toBe(false);
    expect(prSync.noAutoMerge).toBe(true);
    expect(prSync.noCodeFileWrite).toBe(true);
    expect(prSync.changedFiles.map((file: any) => file.filePath)).toEqual(
      expect.arrayContaining(["AGENTS.md", "docs/orchestra/manifest.json"])
    );
    expect(JSON.stringify(prSync.changedFiles)).not.toContain("package.json");
    expect(syncRuns.at(-1)?.mode).toBe("github_pr");
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "agent_file.github_sync_denied" }));

    const unsafePrSync = await service.syncGithubPr(projectId, fileSet.id, actorUserId, {
      dryRun: true,
      force: false,
      body: "Generated projection with leaked ghp_123456789012345678901234567890123456 token"
    });
    expect(unsafePrSync.status).toBe("blocked");
    expect(JSON.stringify(unsafePrSync)).not.toContain("ghp_123456789012345678901234567890123456");
    expect(JSON.stringify(syncRuns.at(-1))).not.toContain("ghp_123456789012345678901234567890123456");

    const metadataRun = await service.createSyncRun(projectId, fileSet.id, actorUserId, {
      mode: "local_cli",
      status: "completed",
      summary: { note: "local CLI saw mcp_123456789012345678901234567890 secret" },
      changedFiles: [{ filePath: "AGENTS.md", note: "Bearer 123456789012345678901234567890" }]
    });
    expect(JSON.stringify(metadataRun)).not.toContain("mcp_123456789012345678901234567890");
    expect(JSON.stringify(metadataRun)).not.toContain("Bearer 123456789012345678901234567890");
  });

  it("withdraws reports, sync history and file exports together when any source disappears", async () => {
    const { service, prisma, versions, syncRuns, qualityReports, driftReports } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const generated = await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });
    const quality = await service.refreshQualityReport(projectId, fileSet.id, actorUserId);
    const drift = await service.refreshDriftReport(projectId, fileSet.id, actorUserId);
    const run = await service.createSyncRun(projectId, fileSet.id, actorUserId, {
      mode: "local_cli", status: "running", summary: { note: "local status", __lineage: { v: 1, refs: [] } }
    });
    const updated = await service.updateSyncRun(projectId, fileSet.id, run.id, actorUserId, {
      status: "completed", summary: { note: "finished", __lineage: { v: 1, refs: [] } }
    });
    expect(updated.summary).toEqual({ note: "finished" });
    expect(JSON.stringify([quality, drift, updated])).not.toContain("__lineage");
    for (const manifest of [qualityReports[0].readinessJson, driftReports[0].citationsJson, ...syncRuns.map(row => row.summaryJson)]) {
      expect(manifest.__lineage.refs).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "agent_file", id: versions[0].id }),
        expect.objectContaining({ kind: "artifact", id: "brain-v1" })
      ]));
    }
    const groups = [[{ kind: "agent_quality", id: qualityReports[0].id }], [{ kind: "agent_drift", id: driftReports[0].id }]];
    expect(await authorizeLineage(prisma as any, projectId, actorUserId, groups)).toEqual([true, true]);
    const visible = await service.listSyncRuns(projectId, fileSet.id, actorUserId);
    expect(visible.meta.totalCount).toBe(syncRuns.length);
    expect(JSON.stringify(visible)).not.toContain("__lineage");
    prisma.artifactVersion.findMany.mockResolvedValue([]);
    expect(await authorizeLineage(prisma as any, projectId, actorUserId, groups)).toEqual([false, false]);
    expect(await service.listSyncRuns(projectId, fileSet.id, actorUserId)).toEqual({ items: [], meta: { totalCount: 0 } });
    const denied = { code: "source_access_changed" };
    await expect(service.getSyncRun(projectId, fileSet.id, run.id, actorUserId)).rejects.toMatchObject(denied);
    await expect(service.updateSyncRun(projectId, fileSet.id, run.id, actorUserId, { status: "running" })).rejects.toMatchObject(denied);
    await expect(service.getLatestFile(projectId, fileSet.id, generated.files[0].fileId, actorUserId)).rejects.toMatchObject(denied);
    await expect(service.getFileVersion(projectId, fileSet.id, generated.files[0].fileId, versions[0].id, actorUserId)).rejects.toMatchObject(denied);
    const status = await service.getStaleness(projectId, fileSet.id, actorUserId);
    expect(status.staleFileCount).toBe(7);
    expect(JSON.stringify(status)).not.toMatch(/__lineage|latestVersionRaw|sourceRefsJson|Keep Product Brain current/);
    const refreshed = await service.refreshFileSet(projectId, fileSet.id, actorUserId, { staleOnly: true });
    expect(refreshed.changedFiles).toHaveLength(7);
    expect(versions.slice(7).every(row => row.versionNumber === 2)).toBe(true);
  });

  it("fails release gate when critical manual conflicts are present", async () => {
    const { service } = createHarness();
    const fileSet = await service.createDefaultFileSet(projectId, actorUserId, {});
    const generated = await service.generateFileSet(projectId, fileSet.id, actorUserId, { includeContent: true });
    await service.reportConflict(projectId, fileSet.id, actorUserId, {
      fileId: generated.files[0].fileId,
      conflictType: "missing_markers",
      markerStatus: "missing_markers",
      conflictSummary: "Local file lacks Orchestra markers."
    });

    const gate = await service.checkReleaseGate(projectId, fileSet.id, actorUserId);
    expect(gate.status).toBe("fail");
    expect(gate.noTruthMutation).toBe(true);
    expect(gate.noAutoMerge).toBe(true);
  });
});
