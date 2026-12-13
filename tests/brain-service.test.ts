import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { describe, expect, it, vi } from "vitest";
import { BrainService } from "../src/modules/brain/service.js";
import {
  brainGraphSchema,
  clarifiedBriefSchema,
  productBrainSchema,
  sourcePackageSchema
} from "../src/modules/brain/schemas.js";

const manager = { projectMember: { findFirst: vi.fn(async () => ({ projectRole: "manager", project: { orgId: "org-1" } })) } };
const manifest = { __lineage: { v: 1, refs: [] } };
describe("BrainService", () => {
  it("denies even independent decisions and empty history after project withdrawal", async () => {
    const prisma = {
      projectMember: { findFirst: vi.fn().mockResolvedValue(null) },
      artifactVersion: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
      decisionRecord: { findMany: vi.fn().mockResolvedValue([
        { id: "protected", statement: "No longer visible", acceptedBy: "actor", acceptedAt: new Date(), status: "accepted" }
      ]) },
      specChangeProposal: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new BrainService(prisma as never, {} as never, {} as never,
      { ensureProjectAccess: async () => ({ projectRole: "manager" }) } as never, {} as never);
    await expect(service.getCurrentBrain("project-1", "user-1")).rejects.toMatchObject({ code: "source_access_changed" });
    await expect(service.getBrainVersions("project-1", "user-1")).rejects.toMatchObject({ code: "source_access_changed" });
  });

  it("denies a now-client reader an earlier internal role even without a signed route", async () => {
    const prisma = {
      projectMember: { findFirst: vi.fn().mockResolvedValue({ projectRole: "client", project: { orgId: "org-1" } }) },
      project: { findFirst: vi.fn().mockResolvedValue({ name: "Project", description: null }) },
      artifactVersion: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
      decisionRecord: { findMany: vi.fn().mockResolvedValue([
        { id: "private", statement: "Internal decision", acceptedBy: "actor", acceptedAt: new Date(), status: "accepted" }
      ]) },
      specChangeProposal: { findMany: vi.fn().mockResolvedValue([]) }
    };
    const service = new BrainService(prisma as never, {} as never, {} as never,
      { ensureProjectAccess: async () => ({ projectRole: "dev" }) } as never, {} as never);
    await expect(service.getCurrentBrain("project-1", "user-1")).rejects.toMatchObject({ code: "source_access_changed" });
    await expect(service.getBrainVersions("project-1", "user-1")).rejects.toMatchObject({ code: "source_access_changed" });
  });

  it("returns unresolved areas and accepted decisions in the current brain read model", async () => {
    const prisma = {
      ...manager,
      project: { findFirst: vi.fn().mockResolvedValue({ name: "Project", description: null }) },
      artifactVersion: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: "brain-1",
            versionNumber: 3,
            payloadJson: {
              ...manifest,
              whatTheProductIs: "A product brain",
              whoItIsFor: ["Managers"],
              mainFlows: ["Ingest docs"],
              modules: ["Upload"],
              constraints: ["Immutable sources"],
              integrations: [],
              unresolvedAreas: ["Open client decision"],
              acceptedDecisions: [],
              recentAcceptedChanges: [],
              evidenceRefs: []
            },
            sourceRefsJson: [],
            acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
            createdAt: new Date("2026-01-01T00:00:00.000Z")
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
      },
      document: {
        findMany: vi.fn().mockResolvedValue([])
      },
      decisionRecord: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "decision-1",
            title: "Keep managers as approvers",
            statement: "Managers remain the only truth approvers",
            acceptedBy: "manager-1", acceptedAt: new Date(),
            status: "accepted"
          }
        ])
      },
      specChangeProposal: {
        findMany: vi.fn().mockResolvedValue([])
      }
    } as any;

    const service = new BrainService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }), ensureProjectManager: vi.fn() } as any,
      { record: vi.fn() } as any
    );

    const result = await service.getCurrentBrain("project-1", "user-1");

    expect(result.unresolvedAreas).toEqual(["Open client decision"]);
    expect(result.acceptedDecisions[0]).toMatchObject({
      id: "decision-1",
      title: "Keep managers as approvers"
    });
  });

  it("invalidates Socrates suggestions when a new accepted artifact version is created", async () => {
    const deleteMany = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      ...manager,
      artifactVersion: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: "source-1",
            payloadJson: {
              ...manifest,
              projectSummary: "Product source " + "x".repeat(20_000),
              actors: ["Manager"],
              features: ["Upload"],
              constraints: [],
              integrations: [],
              contradictions: [],
              unknowns: [],
              risks: [],
              sourceConfidence: 0.8,
              evidenceRefs: []
            }
          })
          .mockResolvedValueOnce({
            id: "clarified-1",
            payloadJson: {
              ...manifest,
              summary: "Clarified truth",
              targetUsers: ["Manager"],
              flows: ["Upload"],
              scope: ["Upload"],
              constraints: [],
              integrations: [],
              unresolvedDecisions: [],
              assumptions: [],
              risks: [],
              evidenceRefs: []
            }
          })
          .mockResolvedValueOnce({
            id: "graph-1",
            payloadJson: {
              ...manifest,
              nodes: [],
              edges: [],
              criticalPaths: [],
              riskyAreas: [],
              unresolvedAreas: []
            }
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: "old-brain", versionNumber: 2, changeSummary: "old" })
      },
      specChangeProposal: {
        findMany: vi.fn().mockResolvedValue([])
      },
      decisionRecord: {
        findMany: vi.fn().mockResolvedValue([])
      },
      socratesSuggestion: {
        deleteMany
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      $transaction: vi.fn(async (callback) =>
        callback({
          ...manager,
          $queryRaw: vi.fn(async () => [{ id: "project-1" }]),
          specChangeProposal: prisma.specChangeProposal, decisionRecord: prisma.decisionRecord, jobRun: prisma.jobRun,
          artifactVersion: {
            findMany: vi.fn(async () => Promise.all(prisma.artifactVersion.findFirst.mock.results.slice(0, 3)
              .map(async ({ value }: any) => ({ ...(await value), status: "accepted" })))),
            findFirst: prisma.artifactVersion.findFirst,
            updateMany: vi.fn().mockResolvedValue(undefined),
            create: vi.fn().mockResolvedValue({
              id: "new-brain",
              versionNumber: 3,
              payloadJson: {
                whatTheProductIs: "Current truth",
                whoItIsFor: ["Manager"],
                mainFlows: ["Upload"],
                modules: ["Product Brain"],
                constraints: [],
                integrations: [],
                unresolvedAreas: [],
                acceptedDecisions: [],
                recentAcceptedChanges: [],
                evidenceRefs: []
              },
              sourceRefsJson: [],
              acceptedAt: new Date(),
              createdAt: new Date(),
              changeSummary: "new-signature",
              artifactType: "product_brain",
              status: "accepted"
            })
          },
          socratesSuggestion: {
            deleteMany
          }
        })
      )
    } as any;
    const generateObject = vi.fn(async ({ fallback }: { fallback: () => unknown }) => fallback());

    const service = new BrainService(
      prisma,
      { generateObject } as any,
      { enqueue: vi.fn() } as any,
      { ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "manager" }), ensureProjectManager: vi.fn() } as any,
      { record: vi.fn() } as any
    );

    await service.generateProductBrain("project-1", "user-1");

    expect(generateObject).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        session: {
          projectId: "project-1"
        }
      }
    });
  });

  it.each([0, 60])("uses current source versions with %i withheld context chunks before the first eligible entry", async hidden => {
    const now = new Date("2026-01-05T00:00:00.000Z");
    const oldVersion = {
      id: "ver-old",
      documentId: "doc-1",
      projectId: "project-1",
      checksumSha256: "old-checksum",
      parseRevision: 1,
      processedAt: new Date("2026-01-01T00:00:00.000Z"),
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      status: "ready",
      document: { id: "doc-1", title: "Core PRD", kind: "prd" }
    };
    const currentVersion = {
      id: "ver-current",
      documentId: "doc-1",
      projectId: "project-1",
      checksumSha256: "current-checksum",
      parseRevision: 2,
      processedAt: now,
      createdAt: now,
      status: "ready",
      document: { id: "doc-1", title: "Core PRD", kind: "prd" }
    };
    const partialVersion = {
      id: "ver-partial-current",
      documentId: "doc-2",
      projectId: "project-1",
      checksumSha256: "partial-checksum",
      parseRevision: 1,
      processedAt: now,
      createdAt: now,
      status: "partial",
      document: { id: "doc-2", title: "Support SRS", kind: "srs" }
    };
    const generatedVersion = {
      id: "ver-generated-current",
      documentId: "doc-generated",
      projectId: "project-1",
      checksumSha256: "generated-checksum",
      parseRevision: 1,
      processedAt: now,
      createdAt: now,
      status: "ready",
      sourceLabel: "generated_by_socrates",
      document: { id: "doc-generated", title: "Generated MVP PRD", kind: "prd" }
    };

    const artifactCreate = vi.fn().mockResolvedValue({
      id: "source-new",
      artifactType: "source_package",
      versionNumber: 1,
      payloadJson: {},
      sourceRefsJson: [],
      acceptedAt: now,
      createdAt: now,
      changeSummary: "signature",
      status: "accepted"
    });
    const prisma = {
      document: {
        findMany: vi.fn().mockResolvedValue([
          { id: "doc-1", title: "Core PRD", kind: "prd", currentVersionId: "ver-current" },
          { id: "doc-2", title: "Support SRS", kind: "srs", currentVersionId: "ver-partial-current" },
          { id: "doc-generated", title: "Generated MVP PRD", kind: "prd", currentVersionId: "ver-generated-current" },
          { id: "doc-3", title: "Failed Draft", kind: "prd", currentVersionId: "ver-failed" }
        ])
      },
      documentVersion: {
        findMany: vi.fn(async (args?: any) => {
          if (args?.select?.checksumSha256) return [currentVersion, partialVersion, generatedVersion].map(v => ({
            ...v, document: { currentVersionId: v.id },
            lineageJson: v === generatedVersion ? { __lineage: { v: 1, refs: [{ kind: "project", id: "project-1",
              hash: lineageDigest({ name: "test", description: null }) }] } } : null
          }));
          if (args?.where?.id?.in) {
            return [currentVersion, partialVersion, generatedVersion];
          }
          return [oldVersion, currentVersion];
        })
      },
      documentSection: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sec-old",
            documentVersionId: "ver-old",
            parseRevision: 1,
            anchorText: "Old billing",
            normalizedText: "Old stale billing section must not feed current source package."
          },
          {
            id: "sec-current",
            documentVersionId: "ver-current",
            parseRevision: 2,
            anchorText: "Current billing",
            normalizedText: "Current billing section should feed the source package."
          },
          {
            id: "sec-partial",
            documentVersionId: "ver-partial-current",
            parseRevision: 1,
            anchorText: "Partial dispatch",
            normalizedText: "Partial current parsed section should feed the source package."
          },
          {
            id: "sec-generated",
            documentVersionId: "ver-generated-current",
            parseRevision: 1,
            anchorText: "Generated onboarding",
            normalizedText: "Generated onboarding section should feed the source package after processing."
          }
        ])
      },
      projectContextChunk: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "context-chunk-1",
            chunkIndex: 0,
            rawText: "Client PM said onboarding must support KYC before payment setup.",
            lexicalText: "KYC onboarding decision\ndecision_note\n\n\n\nClient PM said onboarding must support KYC before payment setup.",
            contextEntryId: "context-1",
            contextualText: "Manual context: decision_note / KYC onboarding decision — Client PM said onboarding must support KYC before payment setup.",
            updatedAt: now,
            contextEntry: {
              id: "context-1",
              title: "KYC onboarding decision",
              type: "decision_note",
              status: "active", body: "Client PM said onboarding must support KYC before payment setup.", bodyHash: "context-hash-1"
            }
          }
        ])
      },
      artifactVersion: {
        findFirst: vi.fn()
      },
      projectContextEntry: { findMany: vi.fn(async () => [{ id: "context-1", source: "manual", bodyHash: "context-hash-1" }]) },
      project: {
        findUnique: vi.fn().mockResolvedValue({ orgId: "org-1" }),
        findFirst: vi.fn(async () => ({ name: "test", description: null })),
        findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" })
      },
      jobRun: {
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      socratesSuggestion: {
        deleteMany: vi.fn().mockResolvedValue(undefined)
      },
      $transaction: vi.fn(async (callback) =>
        callback({
          ...prisma, ...manager,
          $queryRaw: vi.fn(async () => [{ orgId: "org-1" }]),
          artifactVersion: {
            findFirst: vi.fn().mockResolvedValue(null),
            updateMany: vi.fn().mockResolvedValue(undefined),
            create: artifactCreate
          },
          socratesSuggestion: {
            deleteMany: vi.fn().mockResolvedValue(undefined)
          }
        })
      )
    } as any;
    const generateObject = vi.fn(async ({ fallback }: { fallback: () => unknown }) => fallback());

    const service = new BrainService(
      prisma,
      { generateObject } as any,
      { enqueue: vi.fn() } as any,
      { ensureProjectAccess: vi.fn(), ensureProjectManager: vi.fn() } as any,
      { recordWithClient: vi.fn() } as any
    );

    if (hidden) {
      const [candidate] = await prisma.projectContextChunk.findMany();
      prisma.projectContextChunk.findMany.mockClear();
      prisma.projectContextChunk.findMany.mockResolvedValueOnce(Array.from({ length: hidden }, (_, i) => ({
        ...candidate, id: "withheld-chunk-" + i, contextEntryId: "withheld-" + i,
        contextEntry: { ...candidate.contextEntry, id: "withheld-" + i }
      })));
    }
    await service.generateSourcePackage("project-1", "manager-1");
    if (hidden) expect(prisma.projectContextChunk.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 60 }));

    expect(generateObject).not.toHaveBeenCalled();
    const persistedPayload = JSON.stringify(artifactCreate.mock.calls[0][0].data.payloadJson);
    expect(persistedPayload).toContain("Current billing section should feed the source package");
    expect(persistedPayload).toContain("Partial current parsed section should feed the source package");
    expect(persistedPayload).toContain("Generated onboarding section should feed the source package");
    expect(persistedPayload).toContain("KYC onboarding decision");
    expect(persistedPayload).not.toContain("withheld-");
    expect(persistedPayload).not.toContain("Old stale billing section");
    expect(artifactCreate.mock.calls[0][0].data.sourceRefsJson).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ documentVersionId: "ver-current", sectionId: "sec-current" }),
        expect.objectContaining({ documentVersionId: "ver-partial-current", sectionId: "sec-partial" }),
        expect.objectContaining({ documentVersionId: "ver-generated-current", sectionId: "sec-generated" }),
        expect.objectContaining({ contextId: "context-1", contextChunkId: "context-chunk-1" })
      ])
    );
  });

  it("rejects unknown fields in Product Brain artifact schemas", () => {
    expect(() =>
      sourcePackageSchema.parse({
        projectSummary: "Summary",
        actors: [],
        features: [],
        constraints: [],
        integrations: [],
        contradictions: [],
        unknowns: [],
        risks: [],
        sourceConfidence: 0.5,
        evidenceRefs: [],
        hallucinatedField: "must fail"
      })
    ).toThrow();

    expect(() =>
      clarifiedBriefSchema.parse({
        summary: "Summary",
        targetUsers: [],
        flows: [],
        scope: [],
        constraints: [],
        integrations: [],
        unresolvedDecisions: [],
        assumptions: [],
        risks: [],
        evidenceRefs: [],
        hallucinatedField: "must fail"
      })
    ).toThrow();

    expect(() =>
      brainGraphSchema.parse({
        nodes: [
          {
            nodeKey: "module-1",
            nodeType: "module",
            title: "Module",
            summary: "Module summary",
            status: "active",
            linkedSectionIds: [],
            hallucinatedField: "must fail"
          }
        ],
        edges: [
          {
            fromNodeKey: "module-1",
            toNodeKey: "module-1",
            edgeType: "relates_to",
            hallucinatedField: "must fail"
          }
        ],
        criticalPaths: [],
        riskyAreas: [],
        unresolvedAreas: []
      })
    ).toThrow();

    expect(() =>
      productBrainSchema.parse({
        whatTheProductIs: "Product",
        whoItIsFor: [],
        mainFlows: [],
        modules: [],
        constraints: [],
        integrations: [],
        unresolvedAreas: [],
        acceptedDecisions: [],
        recentAcceptedChanges: [],
        evidenceRefs: [],
        hallucinatedField: "must fail"
      })
    ).toThrow();
  });

  it("returns a client-safe current brain projection", async () => {
    const prisma = {
      projectMember: { findFirst: vi.fn(async () => ({ projectRole: "client", project: { orgId: "org-1" } })) },
      documentSection: { findMany: vi.fn(async () => [{
        id: "sec-shared", documentVersionId: "version-shared", normalizedText: "Shared excerpt", parseRevision: 1
      }]) },
      documentVersion: { findMany: vi.fn(async () => [{
        id: "version-shared", document: { currentVersionId: "version-shared" }, parseRevision: 1
      }]) },
      artifactVersion: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: "brain-2",
            versionNumber: 4,
            payloadJson: {
              whatTheProductIs: "A product brain",
              whoItIsFor: ["Managers", "Clients"],
              mainFlows: ["Ingest docs", "Review changes"],
              modules: ["Upload", "Brain"],
              constraints: ["Immutable sources"],
              integrations: [],
              unresolvedAreas: ["Pending launch wording"],
              acceptedDecisions: [{ decisionId: "decision-internal", title: "Internal decision", statement: "Internal statement" }],
              recentAcceptedChanges: [{ proposalId: "proposal-internal", title: "Internal proposal", summary: "Internal summary" }],
              evidenceRefs: [
                { documentId: "doc-shared", excerpt: "Shared excerpt" },
                { documentId: "doc-internal", excerpt: "Internal excerpt" },
                { documentId: "doc-shared", excerpt: "Shared excerpt", contextChunkId: "Internal identifier" }
              ]
            },
            sourceRefsJson: [],
            acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
            createdAt: new Date("2026-01-01T00:00:00.000Z")
          })
          .mockResolvedValueOnce({
            id: "source-2",
            versionNumber: 2,
            payloadJson: {
              projectSummary: "Internal source package",
              actors: ["Manager"],
              features: ["Upload"],
              constraints: [],
              integrations: [],
              contradictions: [],
              unknowns: [],
              risks: [],
              sourceConfidence: 0.9,
              evidenceRefs: []
            }
          })
          .mockResolvedValueOnce({
            id: "brief-2",
            versionNumber: 2,
            payloadJson: {
              summary: "Internal brief",
              targetUsers: ["Manager"],
              flows: ["Upload"],
              scope: ["Upload"],
              constraints: [],
              integrations: [],
              unresolvedDecisions: [],
              assumptions: [],
              risks: [],
              evidenceRefs: []
            }
          })
      },
      document: {
        findMany: vi.fn().mockResolvedValue([{ id: "doc-shared", currentVersionId: "version-shared" }])
      },
      decisionRecord: {
        findMany: vi.fn().mockResolvedValue([
          { id: "decision-1", title: "Internal decision", statement: "Internal", status: "accepted" }
        ])
      },
      specChangeProposal: {
        findMany: vi.fn().mockResolvedValue([
          { id: "proposal-1", title: "Internal proposal", summary: "Hidden", acceptedAt: new Date(), decisionRecordId: null }
        ])
      }
    } as any;

    const service = new BrainService(
      prisma,
      {} as any,
      { enqueue: vi.fn() } as any,
      { ensureProjectAccess: vi.fn().mockResolvedValue({ projectRole: "client" }), ensureProjectManager: vi.fn() } as any,
      { record: vi.fn() } as any
    );

    const result = await service.getCurrentBrain("project-1", "client-1");

    expect(result.sourcePackage).toBeNull();
    expect(result.clarifiedBrief).toBeNull();
    expect(result.acceptedDecisions).toEqual([]);
    expect(result.recentAcceptedChanges).toEqual([]);
    expect(result.currentBrain).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain("Internal");
    expect(JSON.stringify(result)).not.toContain("Pending launch wording");
    expect(result.currentBrain!.payload!.evidenceRefs).toEqual([{ documentId: "doc-shared", excerpt: "Shared excerpt" }]);
  });
});
