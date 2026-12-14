import { AppError } from "../src/app/errors.js";
import { testCalendar, boundCalendarEvent } from "./socrates-calendar.fixture.js";
import { describe, expect, it, vi } from "vitest";
import { buildSocratesV1EvidenceExcerpt, SocratesService } from "../src/modules/socrates/service.js";
import type { AppEnv } from "../src/config/env.js";

// The storage boundary is exercised against SQL separately; retain the service
// suite's existing durable-write controls, including the deferred-write test.
vi.mock("../src/modules/socrates/turn-store.js", () => ({
  createSocratesTurn: (prisma: any, input: any) => prisma.socratesSession.create({
    data: { projectId: input.projectId, userId: input.userId, pageContext: "dashboard_project", viewerStateJson: input.viewerState,
      messages: { create: [{role:"user",content:input.question},{role:"assistant",content:"",responseStatus:"streaming"}] } },
    include: { messages: { select: {id:true,role:true} } }
  })
}));

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const ORG_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const USER_MESSAGE_ID = "55555555-5555-4555-8555-555555555555";
const ASSISTANT_MESSAGE_ID = "66666666-6666-4666-8666-666666666666";
const routeAnswer = "The backend exposes /v1/projects/:projectId/timeline and /v1/projects/:projectId/mission-control [E1].";

function containsUndefined(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.some((item) => containsUndefined(item));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) => containsUndefined(item));
  }
  return false;
}

function makeEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    NODE_ENV: "test",
    PORT: 3000,
    HOST: "127.0.0.1",
    LOG_LEVEL: "silent",
    APP_BASE_URL: "http://localhost:3000",
    CORS_ALLOWED_ORIGINS: "http://localhost:3001",
    DATABASE_URL: "postgresql://test",
    DIRECT_URL: "postgresql://test",
    REDIS_URL: "redis://localhost:6379",
    QUEUE_MODE: "inline",
    QUEUE_PREFIX: "orchestra",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_ROOT: "./storage",
    SIGNED_URL_TTL_SECONDS: 3600,
    JWT_ACCESS_SECRET: "test-access-secret",
    JWT_REFRESH_SECRET: "test-refresh-secret",
    JWT_ACCESS_TTL: "15m",
    JWT_REFRESH_TTL: "30d",
    PASSWORD_HASH_COST: 12,
    OPENAI_EMBEDDING_MODEL: "mock",
    RETRIEVAL_TOP_K: 8,
    RETRIEVAL_MIN_SCORE: 0.2,
    RETRIEVAL_USE_HYBRID: true,
    RETRIEVAL_DOC_WEIGHT: 1,
    RETRIEVAL_COMM_WEIGHT: 0.8,
    RETRIEVAL_ACCEPTED_TRUTH_BOOST: 1.2,
    SOCRATES_MODEL: "mock",
    SOCRATES_ESCALATION_MODEL: "mock-escalation",
    SOCRATES_ROUTER_MODEL: "mock-router",
    SOCRATES_MODEL_FAST: "mock",
    SOCRATES_MODEL_HIGH_QUALITY: "mock-escalation",
    SOCRATES_MODEL_FALLBACK: "mock-escalation",
    SOCRATES_CLASSIFIER_MODEL: "mock",
    SOCRATES_SUMMARY_MODEL: "mock",
    VSCODE_SOCRATES_MODEL: "mock",
    SOCRATES_MODEL_STRATEGY: "fast",
    SOCRATES_ESCALATE_ON_LOW_CONFIDENCE: true,
    SOCRATES_ESCALATE_ON_MULTI_SOURCE_CONFLICT: true,
    SOCRATES_ESCALATE_ON_ARTIFACT_GENERATION: true,
    SOCRATES_ENABLE_MODEL_FALLBACK: true,
    SOCRATES_ENABLE_EVIDENCE_ONLY_DEGRADED_MODE: true,
    SOCRATES_MAX_CONTEXT_TOKENS: 12000,
    SOCRATES_MAX_HISTORY_TURNS: 8,
    SOCRATES_RETRIEVAL_TOP_K: 32,
    SOCRATES_RERANK_TOP_K: 8,
    SOCRATES_MAX_RETRIEVAL_CANDIDATES: 64,
    SOCRATES_MAX_RERANK_CANDIDATES: 32,
    SOCRATES_MAX_EVIDENCE_ITEMS: 10,
    SOCRATES_MAX_EVIDENCE_EXCERPT_CHARS: 900,
    SOCRATES_MAX_SAME_SOURCE_ITEMS: 2,
    SOCRATES_MAX_CITATIONS: 6,
    SOCRATES_MAX_OPEN_TARGETS: 6,
    SOCRATES_MAX_SAME_SOURCE_CITATIONS: 2,
    SOCRATES_MAX_REPAIR_ATTEMPTS: 1,
    SOCRATES_MAX_OUTPUT_TOKENS: 1800,
    SOCRATES_MAX_ANSWER_CHARS: 8000,
    SOCRATES_GENERATION_TIMEOUT_MS: 30000,
    SOCRATES_RETRIEVAL_TIMEOUT_MS: 5000,
    SOCRATES_MAX_REQUESTS_PER_USER_PER_WINDOW: 120,
    SOCRATES_MAX_REQUESTS_PER_PROJECT_PER_WINDOW: 1000,
    SOCRATES_RATE_LIMIT_WINDOW_MS: 60000,
    SOCRATES_MAX_CONCURRENT_STREAMS_PER_USER: 3,
    SOCRATES_MAX_CONCURRENT_STREAMS_PER_PROJECT: 20,
    SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: 1,
    SOCRATES_MODEL_FAST_OUTPUT_COST_PER_1M: 2,
    SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: 2,
    SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M: 4,
    SOCRATES_MODEL_FALLBACK_INPUT_COST_PER_1M: 1,
    SOCRATES_MODEL_FALLBACK_OUTPUT_COST_PER_1M: 2,
    SOCRATES_MAX_DAILY_COST_PER_PROJECT: 0,
    SOCRATES_MAX_DAILY_COST_PER_USER: 0,
    SOCRATES_RERANK_PROVIDER: "deterministic",
    SOCRATES_RERANK_MODEL: "mock",
    SOCRATES_RERANK_MIN_CANDIDATES: 4,
    SOCRATES_RERANK_MAX_CANDIDATES: 32,
    SOCRATES_RERANK_TIMEOUT_MS: 10000,
    SOCRATES_RERANK_MAX_COST_PER_QUERY: 0,
    ...overrides
  } as AppEnv;
}

function makeService(
  envOverrides: Partial<AppEnv> = {},
  generatedAnswer?: Record<string, unknown>,
  aiLimiter?: any
) {
  let messageCreateCount = 0;
  const tx = {
    socratesMessage: {
      update: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    socratesCitation: {
      create: vi.fn(async () => undefined),
      createMany: vi.fn(async () => ({ count: 1 }))
    },
    socratesOpenTarget: {
      create: vi.fn(async () => undefined),
      createMany: vi.fn(async () => ({ count: 1 }))
    }
  };
  const prisma: any = {
    $transaction: vi.fn(async (callback: any) => callback(tx)),
    project: {
      findUniqueOrThrow: vi.fn(async () => ({ id: PROJECT_ID, orgId: ORG_ID, name: "Orchestra MVP" }))
    },
    socratesSession: {
      create: vi.fn(async ({ data }: any) => ({
        id: SESSION_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
        pageContext: "dashboard_project",
        createdAt: new Date("2026-05-30T10:00:00.000Z"),
        updatedAt: new Date("2026-05-30T10:00:00.000Z"),
        ...(data.messages ? {
          messages: [
            { id: USER_MESSAGE_ID, role: "user" },
            { id: ASSISTANT_MESSAGE_ID, role: "assistant" }
          ]
        } : {})
      })),
      update: vi.fn(async ({ data }: any = {}) => ({
        id: SESSION_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
        pageContext: "dashboard_project",
        createdAt: new Date("2026-05-30T10:00:00.000Z"),
        updatedAt: new Date("2026-05-30T10:00:01.000Z"),
        ...(data?.messages ? {
          messages: [
            { id: USER_MESSAGE_ID, role: "user" },
            { id: ASSISTANT_MESSAGE_ID, role: "assistant" }
          ]
        } : {})
      })),
      findFirst: vi.fn()
    },
    socratesMessage: {
      update: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async ({ data }: any) => {
        messageCreateCount += 1;
        if (data.role === "user" && messageCreateCount === 1) return { id: USER_MESSAGE_ID, role: "user" };
        if (data.role === "assistant" && messageCreateCount === 2) return { id: ASSISTANT_MESSAGE_ID, role: "assistant" };
        return {
          id: `77777777-7777-4777-8777-${String(messageCreateCount).padStart(12, "0")}`,
          role: data.role
        };
      }),
      findMany: vi.fn(async () => [
        {
          id: "77777777-7777-4777-8777-777777777777",
          role: "user",
          content: "Summarize this week",
          createdAt: new Date("2026-05-29T10:00:00.000Z"),
          session: { user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" } }
        }
      ])
    },
    documentChunk: {
      findMany: vi.fn(async () => [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          content: "The backend exposes /v1/projects/:projectId/timeline and /v1/projects/:projectId/mission-control.",
          lexicalContent: "backend api routes timeline mission control",
          chunkIndex: 0,
          pageNumber: 2,
          documentVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          section: {
            id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            anchorId: "api-routes",
            headingPath: ["Backend API"],
            pageNumber: 2
          },
          documentVersion: {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            document: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", title: "Backend Contract", currentVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
          },
          createdAt: new Date("2026-05-28T10:00:00.000Z")
        }
      ]),
      findFirst: vi.fn(async ({ where }: any) => {
        if (where.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") {
          return {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            projectId: PROJECT_ID,
            documentVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            sectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
          };
        }
        return null;
      })
    },
    projectNotionResource: {
      findMany: vi.fn(async () => [])
    },
    documentSection: {
      findMany: vi.fn(async () => [
        {
          id: "15151515-1515-4151-8151-151515151515",
          documentVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          projectId: PROJECT_ID,
          headingPath: ["Sales dataset", "Dataset profile"],
          anchorId: "sales-dataset-profile",
          pageNumber: null,
          normalizedText: [
            "Dataset analysis profile: Sales dataset",
            "Rows: 3 data rows",
            "Columns: 3",
            "Column profile:",
            "- region: text; non-empty 3; missing 0; distinct sample 2; top values APAC (2), EMEA (1)",
            "- revenue: number; non-empty 3; missing 0; distinct sample 3; min 100, max 300, avg 200, sum 600",
            "- status: text; non-empty 2; missing 1; distinct sample 2; top values won (1), open (1)"
          ].join("\n"),
          metadataJson: {
            datasetProfileKind: "tabular",
            datasetProfile: {
              profileVersion: 1,
              title: "Sales dataset",
              sourceType: "csv",
              sheetName: null,
              dataRowCount: 3,
              scannedDataRowCount: 3,
              sampled: false,
              columnCount: 3,
              columns: [
                { name: "region", inferredType: "text", nonEmptyCount: 3, missingCount: 0, distinctSampleCount: 2, examples: ["APAC", "EMEA"], topValues: [{ value: "APAC", count: 2 }, { value: "EMEA", count: 1 }] },
                { name: "revenue", inferredType: "number", nonEmptyCount: 3, missingCount: 0, distinctSampleCount: 3, examples: ["100", "200"], topValues: [{ value: "100", count: 1 }], numeric: { count: 3, min: 100, max: 300, sum: 600, average: 200 } },
                { name: "status", inferredType: "text", nonEmptyCount: 2, missingCount: 1, distinctSampleCount: 2, examples: ["won", "open"], topValues: [{ value: "open", count: 1 }, { value: "won", count: 1 }] }
              ],
              limitations: ["Dataset profile is complete for this fixture."]
            }
          },
          documentVersion: {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            document: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", title: "Sales dataset", currentVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
          },
          createdAt: new Date("2026-05-28T10:00:00.000Z")
        }
      ])
    },
    communicationMessageChunk: {
      findMany: vi.fn(async () => [
        {
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          messageId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          threadId: "12121212-1212-4121-8121-121212121212",
          connectorId: "34343434-3434-4343-8343-343434343434",
          provider: "slack",
          content: "Slack discussion says the API map should cite real routes and avoid fabricated demo data.",
          lexicalContent: "slack api map cite real routes avoid fabricated",
          message: {
            senderLabel: "Adi",
            provider: "slack",
            sentAt: new Date("2026-05-30T09:00:00.000Z"),
            providerPermalink: "https://slack.example/archives/C1/p1",
            isDeletedByProvider: false
          },
          thread: { subject: "Socrates", rawMetadataJson: { channelName: "mvp-build", channelId: "C1" } },
          connector: { provider: "slack", accountLabel: "Orchestra Slack", configJson: { teamName: "Orchestra", teamId: "T1" } },
          createdAt: new Date("2026-05-30T09:00:00.000Z")
        }
      ])
    },
    communicationThread: {
      findFirst: vi.fn(async ({ where }: any) => {
        if (where.id === "12121212-1212-4121-8121-121212121212") {
          return { id: where.id, projectId: PROJECT_ID, subject: "Socrates" };
        }
        return null;
      })
    },
    communicationMessage: {
      findMany: vi.fn(async (): Promise<any[]> => []),
      findFirst: vi.fn(async ({ where }: any) => {
        if (where.id === "ffffffff-ffff-4fff-8fff-ffffffffffff") {
          return {
            id: where.id,
            projectId: PROJECT_ID,
            threadId: "12121212-1212-4121-8121-121212121212"
          };
        }
        return null;
      })
    },
    projectCalendarConnection: { findMany: vi.fn(async () => [testCalendar]) },
    projectEvent: {
      findMany: vi.fn(async () => [
        {
          id: "56565656-5656-4565-8565-565656565656",
          title: "Manager review checkpoint",
          description: "Manual event for release review",
          eventType: "milestone",
          source: "manual",
          startsAt: new Date("2026-05-30T08:00:00.000Z"),
          createdAt: new Date("2026-05-30T08:00:00.000Z"),
          creator: { id: USER_ID, displayName: "Karthik", email: "k@example.com", workspaceRoleDefault: "manager" }
        }
      ])
    },
    specChangeProposal: {
      findMany: vi.fn(async () => [
        {
          id: "78787878-7878-4787-8787-787878787878",
          title: "Pending Slack-derived copy change",
          summary: "Needs manager review before becoming truth.",
          status: "needs_review",
          proposalType: "clarification",
          sourceMessageCount: 1,
          lineageJson: { __lineage: { v: 1, refs: [{
            kind: "message", id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            hash: "fixture-revision-ffffffff-ffff-4fff-8fff-ffffffffffff"
          }] } },
          createdAt: new Date("2026-05-30T07:00:00.000Z"),
          updatedAt: new Date("2026-05-30T07:00:00.000Z"),
          acceptedAt: null,
          accepter: null,
          links: [{ linkType: "message", linkRefId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }]
        }
      ])
    },
    liveDocSectionRevision: {
      findMany: vi.fn(async () => [
        {
          id: "89898989-8989-4898-8989-898989898989",
          proposalId: "90909090-9090-4909-8909-909090909090",
          sectionKey: "release.scope",
          documentSectionId: null,
          eventType: "proposal_accepted",
          previousContent: "Old scope",
          nextContent: "Accepted release scope",
          changeSummary: "Accepted scope update",
          createdAt: new Date("2026-05-30T06:00:00.000Z"),
          actor: { id: USER_ID, displayName: "Karthik", email: "k@example.com", workspaceRoleDefault: "manager" },
          proposal: { id: "90909090-9090-4909-8909-909090909090", title: "Accepted scope update", summary: "Accepted", links: [] }
        }
      ])
    },
    projectMember: {
      findFirst: vi.fn(async () => ({ projectRole: "manager", project: { orgId: ORG_ID } })),
      findMany: vi.fn(async () => [
        {
          id: "abababab-abab-4aba-8aba-abababababab",
          userId: USER_ID,
          isActive: true,
          projectRole: "manager",
          roleInProject: "Auth owner",
          canApproveTruthChanges: true,
          user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" }
        }
      ])
    },
    projectResponsibility: {
      findMany: vi.fn(async () => [
        {
          id: "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd",
          title: "Own auth module",
          description: "Responsible for auth and onboarding flows",
          area: "engineering",
          status: "open",
          assigneeName: null,
          member: {
            id: "abababab-abab-4aba-8aba-abababababab",
            user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" }
          }
        }
      ])
    },
    projectSubscription: {
      findMany: vi.fn(async () => [
        {
          id: "efefefef-efef-4efe-8efe-efefefefefef",
          projectId: PROJECT_ID,
          name: "Supabase",
          category: "database",
          cost: { toString: () => "25.00" },
          billingType: "monthly",
          status: "active",
          provider: "Supabase",
          renewsAt: null,
          createdAt: new Date("2026-05-25T10:00:00.000Z")
        }
      ])
    },
    gitHubEngineeringEvidence: {
      findMany: vi.fn(async () => [])
    },
    projectEditorConnector: {
      findMany: vi.fn(async () => [
        {
          id: "13131313-1313-4131-8131-131313131313",
          projectId: PROJECT_ID,
          label: "Karthik VS Code",
          status: "connected",
          lastUsedAt: new Date("2026-05-30T05:00:00.000Z"),
          user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" }
        }
      ])
    }
  };
  // Keep the relational reads used for authorization separate from the
  // ranked-search mocks, just as they are separate SQL statements in Prisma.
  const sources = new Map<string, Map<string, any>>();
  function remember(type: string, row: any) {
    if (!row?.id) return;
    if (!sources.has(type)) sources.set(type, new Map());
    sources.get(type)!.set(row.id, row);
  }
  const hydrated: any = Object.create(prisma);
  hydrated.$queryRaw = (query: unknown, ...args: unknown[]) => {
    if (Array.isArray(query) && query.join("").includes("effective project grants")) {
      return [...(sources.get("projectMember")?.values() ?? [])].map(member => ({ ...member, orgId: ORG_ID }));
    }
    return prisma.$queryRaw?.(query, ...args) ?? [];
  };
  Object.defineProperty(hydrated, "document", { get: () => !prisma.document ? undefined : {
    ...prisma.document, findMany: async (args: any) => {
      const rows = await prisma.document.findMany(args);
      for (const doc of rows) if (doc.currentVersionId && !sources.get("documentVersion")?.has(doc.currentVersionId)) {
        remember("documentVersion", { id: doc.currentVersionId, document: doc });
      }
      return rows.filter((doc: any) => !args.where.id || args.where.id.in.includes(doc.id));
    }
  } });
  for (const type of ["documentVersion", "documentChunk", "documentSection", "communicationMessageChunk",
    "communicationMessage", "projectEvent", "specChangeProposal", "liveDocSectionRevision", "socratesMessage",
    "projectMember", "projectResponsibility", "projectSubscription", "gitHubEngineeringEvidence", "projectEditorConnector"]) {
    hydrated[type] = new Proxy(prisma[type] ?? {}, {
      get(delegate, method) {
        if (method !== "findMany") return delegate[method];
        return async (args: any) => {
          const { where, select } = args;
          if (where?.id?.in && select && (select.checksumSha256 || select.bodyHash || select.updatedAt ||
            select.sourceMessageCount || select.draftId || select.answerPayloadJson || select.projectRole || select.tokenPrefix ||
            select.parseRevision && !select.documentVersion)) {
            return where.id.in.flatMap((id: string) => sources.get(type)?.get(id) ?? []);
          }
          const raw = await delegate.findMany(args);
          const rows = type !== "communicationMessageChunk" ? raw : raw.map((row: any) => {
            const connectorId = row.connectorId ?? "connector";
            const threadId = row.threadId ?? "thread";
            const provider = row.provider ?? row.message.provider;
            const bodyHash = row.message.bodyHash ?? "fixture-revision-" + row.messageId;
            return {
              projectId: PROJECT_ID, ...row, provider, connectorId, threadId,
              metadataJson: row.metadataJson === undefined ? {sourceBodyHash: bodyHash} : row.metadataJson,
              message: { id: row.messageId, bodyHash, projectId: PROJECT_ID, connectorId, threadId, provider, isDeletedByProvider: false, ...row.message },
              connector: { projectId: PROJECT_ID, provider, status: "connected", ...row.connector },
              thread: { projectId: PROJECT_ID, provider, connectorId, ...row.thread }
            };
          });
          for (const row of rows ?? []) {
            remember(type, row);
            if (row.documentVersion) remember("documentVersion", { ...row.documentVersion, id: row.documentVersionId });
            if (type === "communicationMessageChunk") remember("communicationMessage", {
              ...row.message, id: row.messageId, thread: row.thread, connector: row.connector
            });
            if (type === "specChangeProposal") remember(type, { sourceMessageCount: 0, links: [], ...row });
            if (row.proposal) remember("specChangeProposal", { sourceMessageCount: 0, links: [], ...row.proposal });
            if (type === "gitHubEngineeringEvidence") remember(type, {
              installationId: "installation", repositoryId: "repository", ...row,
              repository: { installationId: row.installationId ?? "installation" },
              repositoryLink: { installationId: row.installationId ?? "installation", repositoryId: row.repositoryId ?? "repository" }
            });
          }
          return rows;
        };
      }
    });
  }
  const projectService: any = {
    ensureProjectAccess: vi.fn(async () => ({ projectRole: "manager", isActive: true })),
    ensureProjectMemberCanUseSocrates: vi.fn(async () => ({ projectRole: "manager", isActive: true }))
  };
  const auditService: any = { record: vi.fn(async () => undefined) };
  const generationProvider = {
    generateObject: vi.fn(async ({ fallback, schema }: any) => generatedAnswer
      ? schema.parse(generatedAnswer)
      : fallback()),
    streamText: vi.fn(async ({ fallback, onDelta, signal }: any) => {
      if (signal?.aborted) throw signal.reason;
      const answer = typeof generatedAnswer?.answer_md === "string" ? generatedAnswer.answer_md : fallback();
      const midpoint = Math.max(1, Math.floor(answer.length / 2));
      await onDelta(answer.slice(0, midpoint));
      await onDelta(answer.slice(midpoint));
      return answer;
    })
  };
  const embeddingProvider = { embedText: vi.fn(async () => new Array(1536).fill(0.1)) };
  const service = new SocratesService(
    hydrated,
    makeEnv(envOverrides),
    generationProvider as any,
    embeddingProvider,
    projectService,
    auditService,
    undefined,
    undefined,
    aiLimiter
  );
  return { service, prisma, tx, projectService, auditService, generationProvider, embeddingProvider, remember, sources };
}

function configureMultiDocumentEvidence(prisma: any, includeSecondDocument = true) {
  const documents = [
    { id: "10000000-0000-4000-8000-000000000001", title: "Alpha Launch PRD" },
    { id: "10000000-0000-4000-8000-000000000002", title: "Beta Validation PRD" }
  ];
  const rows = Array.from({ length: includeSecondDocument ? 11 : 10 }, (_, index) => {
    const document = documents[index < 10 ? 0 : 1]!;
    const versionId = `version-${document.id}`;
    return {
      id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      content: index < 10 ? "Launch requirements and exclusions: CSV export is required." : "Only email sign-in is permitted.",
      chunkIndex: index,
      documentVersionId: versionId,
      section: { anchorId: `section-${index}`, headingPath: ["Scope"] },
      documentVersion: { id: versionId, status: "ready", document: { ...document, currentVersionId: versionId } },
      createdAt: new Date("2026-05-28T10:00:00.000Z")
    };
  });
  prisma.document = { findMany: vi.fn(async () => documents.map(doc => ({ ...doc, currentVersionId: `version-${doc.id}` }))) };
  prisma.$queryRaw = vi.fn(async () => rows.map(({ id }) => ({ id })));
  prisma.documentChunk.findMany = vi.fn(async ({ where }: any) => where.id?.in
    ? rows.filter((row) => where.id.in.includes(row.id))
    : rows);
  return { documents, rows };
}

describe("Socrates cached document freshness", () => {
  function fixture() {
    const { service, prisma } = makeService();
    const row = {
      id: "freshness-chunk", projectId: PROJECT_ID, documentVersionId: "freshness-version",
      content: "CSV export is required.", lexicalContent: "csv export required", parseRevision: 1,
      section: { anchorId: "scope", headingPath: ["Scope"] },
      documentVersion: { id: "freshness-version", status: "ready", parseRevision: 1,
        document: { id: "freshness-document", title: "Launch PRD", archivedAt: null, currentVersionId: "freshness-version" } }
    };
    let stored = [structuredClone(row)];
    prisma.documentChunk.findMany.mockImplementation(async ({ where }: any) => structuredClone(stored.filter((item) =>
      item.projectId === where.projectId && item.documentVersion.document.archivedAt === null &&
      (!where.id?.in || where.id.in.includes(item.id))
    )));
    const retrieve = () => (service as any).findSocratesV1DocumentEvidence(PROJECT_ID, "what is this project", false);
    return { service, prisma, row, retrieve, replace: (rows: typeof stored) => { stored = rows; } };
  }

  it("excludes archived or deleted documents immediately without reloading cached content", async () => {
    const { prisma, retrieve, replace } = fixture();
    expect(await retrieve()).toHaveLength(1);
    replace([]);
    expect(await retrieve()).toEqual([]);
    expect(prisma.documentChunk.findMany.mock.calls.filter(([args]: any) => args.include)).toHaveLength(1);
  });

  it.each(["version", "parse", "status"])("rejects a cached row after its current %s changes", async (change) => {
    const { row, retrieve, replace } = fixture();
    expect(await retrieve()).toHaveLength(1);
    const latest = structuredClone(row);
    if (change === "version") latest.documentVersion.document.currentVersionId = "new-version";
    if (change === "parse") latest.documentVersion.parseRevision = 2;
    if (change === "status") latest.documentVersion.status = "failed";
    replace([latest]);
    expect(await retrieve()).toEqual([]);
  });

  it("does not let an in-flight old load restore archived evidence to the next answer", async () => {
    const { prisma, row, retrieve, replace } = fixture();
    let release!: (rows: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { release = resolve; });
    prisma.documentChunk.findMany.mockImplementationOnce(() => pending);
    const reading = retrieve();
    await vi.waitFor(() => expect(prisma.documentChunk.findMany).toHaveBeenCalled());
    replace([]);
    release([row]);
    expect(await reading).toEqual([]);
    expect(await retrieve()).toEqual([]);
  });

  it("fails closed when fresh eligibility cannot be read", async () => {
    const { prisma, retrieve } = fixture();
    await retrieve();
    prisma.documentChunk.findMany.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(retrieve()).rejects.toThrow("database unavailable");
  });

  it("keeps unchanged content cached while checking project-scoped metadata", async () => {
    const { prisma, retrieve } = fixture();
    expect(await retrieve()).toHaveLength(1);
    expect(await retrieve()).toHaveLength(1);
    const reads = prisma.documentChunk.findMany.mock.calls.map(([args]: any) => args);
    expect(reads.filter((args: any) => args.include)).toHaveLength(1);
    const checks = reads.filter((args: any) => args.select);
    expect(checks).toHaveLength(2);
    expect(checks.every((args: any) => args.where.projectId === PROJECT_ID && args.where.documentVersion.document.archivedAt === null)).toBe(true);
    expect(checks.every((args: any) => !args.select.content && !args.select.lexicalContent)).toBe(true);
  });
});


describe("Socrates source comparisons", () => {
  const both = "Birch uses SQLite [E1].\n\nOak uses Postgres [E2].";
  const question = "Compare Slack and GitHub release reports.";
  const input = { projectId: PROJECT_ID, actorUserId: USER_ID, question, includeArtifacts: false, includeHistory: false,
    selectedSources: ["slack", "github"], maxEvidence: 2 };
  const message = (provider: string, content: string, suffix = provider) => ({
    id: "chunk-" + suffix, provider, messageId: "message-" + suffix, threadId: "thread-" + suffix,
    connectorId: "connector-" + provider, content, lexicalContent: content.toLowerCase(),
    message: { provider, senderLabel: "Reviewer", sentAt: new Date("2026-06-02T00:00:00Z") },
    thread: { subject: "Release reports" }, connector: { provider, accountLabel: "Synthetic workspace" }
  });
  const commit = {
    id: "git-evidence", projectId: PROJECT_ID, evidenceType: "github_commit", evidenceStatus: "active",
    title: "Release report", summary: "Birch uses SQLite.", repositoryOwner: "org", repositoryName: "repo",
    branch: "main", sha: "abc123", occurredAt: new Date("2026-06-02T00:00:00Z"),
    createdAt: new Date("2026-06-02T00:00:00Z"), mappedUser: null
  };
  function fixture(answer_md = both) {
    const data = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md, confidence: "high", limitations: [], suggested_prompts: [] });
    data.prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([commit,
      { ...commit, id: "second-commit", title: "Release report follow-up", sha: "def456" }]);
    data.prisma.communicationMessageChunk.findMany.mockResolvedValue([message("slack", "Oak uses Postgres.")]);
    return data;
  }

  it.each(["one slot", "unavailable", "excluded", "withdrawn", "blank", "definition"] as const)(
    "does not synthesize or cite a one-sided provider comparison with %s", async reason => {
      const { service, prisma, generationProvider } = fixture();
      if (reason === "unavailable" || reason === "definition") prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([]);
      if (reason === "definition") prisma.communicationMessageChunk.findMany.mockResolvedValue([message("zoho_crm", "Oak uses Postgres.")]);
      if (reason === "withdrawn") prisma.communicationMessageChunk.findMany.mockResolvedValue([
        { ...message("slack", "Oak uses Postgres."), connector: { provider: "slack", status: "disconnected" } }
      ]);
      if (reason === "blank") prisma.communicationMessageChunk.findMany.mockResolvedValue([message("slack", "   ")]);
      const deltas: string[] = [];
      const response = await service.askV1ProjectMemory({
        ...input, ...(reason === "one slot" ? { maxEvidence: 1 } : {}),
        ...(reason === "excluded" ? { selectedSources: ["github"] } : {}),
        ...(reason === "definition" ? { selectedSources: ["all"], question: "What is the difference between Zoho CRM and GitHub reports?" } : {}),
        onDelta: value => { deltas.push(value); }
      });
      expect(generationProvider.generateObject).not.toHaveBeenCalled();
      expect(generationProvider.streamText).not.toHaveBeenCalled();
      expect(response.costEstimate.modelCalls).toBe(0);
      expect(response.citations).toEqual([]);
      expect(response.open_targets).toEqual([]);
      expect(response.confidence).toBe("low");
      expect(response.answer_md).toMatch(/comparison/i);
      expect(response.answer_md).toMatch(reason === "excluded" ? /exclude Slack/i : reason === "one slot" ? /one item/i : /GitHub|Slack/);
      expect(deltas).toEqual([response.answer_md]);
    });

  it.each(["object", "streaming"])("releases both verified provider claims together and rechecks them on replay via %s", async path => {
    const { service, prisma, generationProvider, tx, sources } = fixture();
    const deltas: string[] = [];
    const response = await service.askV1ProjectMemory({ ...input,
      ...(path === "streaming" ? { onDelta: (value: string) => { deltas.push(value); } } : {})
    });
    const call = (path === "streaming" ? generationProvider.streamText : generationProvider.generateObject).mock.calls[0]![0];
    expect(call.prompt).toContain("Oak uses Postgres.");
    expect(call.prompt).toContain("Birch uses SQLite.");
    expect(response.answer_md).toBe(both);
    expect(response.modelMetadata.degraded).toBe(false);
    expect(response.citations.map(c => c.refId)).toEqual(["git-evidence", "message-slack"]);
    if (path === "streaming") expect(deltas).toEqual([both]);
    const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
    expect(stored.content).toBe(both);
    prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, projectId: PROJECT_ID, userId: USER_ID });
    prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
    const history = () => service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
    expect((await history())[0]?.content).toBe(both);
    sources.get("communicationMessage")!.get("message-slack").isDeletedByProvider = true;
    expect(JSON.stringify(await history())).not.toMatch(/SQLite|Postgres/);
  });

  it.each(["object", "streaming"])("drops unsupported or incomplete output and all projected markers via %s", async path => {
    for (const tail of ["", "[E2]", "See Slack [E2].", "Background notes [E2].", "Oak uses SQLite [E2].",
      "Slack and GitHub confirm approval [E2].", "This is an unrelated statement [E2]."]) {
      const { service, prisma, tx, generationProvider } = fixture("Birch uses SQLite [E1].\n\n" + tail);
      const deltas: string[] = [];
      const response = await service.askV1ProjectMemory({ ...input,
        ...(path === "streaming" ? { onDelta: (value: string) => { deltas.push(value); } } : {})
      });
      expect(path === "streaming" ? generationProvider.streamText : generationProvider.generateObject).toHaveBeenCalledTimes(1);
      expect(response.modelMetadata.degraded).toBe(true);
      expect(response.costEstimate.modelCalls).toBe(1);
      expect(response.confidence).toBe("low");
      expect(response.citations).toEqual([]);
      expect(response.open_targets).toEqual([]);
      expect(response.answer_md).toMatch(/comparison/i);
      expect(response.answer_md).not.toMatch(/SQLite|\[E\d+\]/i);
      if (path === "streaming") expect(deltas).toEqual([response.answer_md]);
      const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
      expect(stored.content).toBe(response.answer_md);
      prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, projectId: PROJECT_ID, userId: USER_ID });
      prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
      const replay = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
      expect(replay[0]?.content).toBe(response.answer_md);
      expect(JSON.stringify(replay)).not.toContain("Birch uses SQLite");
    }
  });

  it("does not emit or persist a comparison prefix while the other source is being withdrawn", async () => {
    const { service, tx, generationProvider, sources } = fixture();
    const deltas: string[] = [];
    generationProvider.streamText.mockImplementationOnce(async ({ onDelta }) => {
      await onDelta("Birch uses SQLite [E1].\n\n");
      sources.get("communicationMessage")!.get("message-slack").isDeletedByProvider = true;
      await onDelta("Oak uses Postgres [E2].");
      return both;
    });
    await expect(service.askV1ProjectMemory({ ...input, onDelta: value => { deltas.push(value); } }))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(deltas).toEqual([]);
    expect(tx.socratesMessage.update).not.toHaveBeenCalled();
  });

  it("reserves one communication candidate per named Zoho subtype before either cap", async () => {
    const { service, prisma, generationProvider } = fixture("Birch uses SQLite [E1]. Oak uses Postgres [E2].");
    const request = { ...input, question: "Compare Zoho Mail and Zoho CRM release reports.", selectedSources: ["communications"] };
    const mail = Array.from({ length: 9 }, (_, index) =>
      message("zoho_mail", "Birch uses SQLite.", "mail-" + index));
    prisma.communicationMessageChunk.findMany.mockResolvedValue(mail);
    const absent = await service.askV1ProjectMemory(request);
    expect(absent.answer_md).toMatch(/Zoho CRM/);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    prisma.communicationMessageChunk.findMany.mockResolvedValue([...mail, message("zoho_crm", "Oak uses Postgres.")]);
    const complete = await service.askV1ProjectMemory(request);
    expect(complete.modelMetadata.degraded).toBe(false);
    expect(complete.citations.map(c => c.refId)).toEqual(["message-mail-0", "message-zoho_crm"]);
    prisma.communicationMessageChunk.findMany.mockResolvedValue([...mail, message("zoho_crm", "Oak uses Postgres.")]);
    const excluded = await service.askV1ProjectMemory({ ...request, question: request.question.replace("and Zoho CRM", "and Zoho Cliq") });
    expect(excluded.answer_md).toMatch(/Zoho Cliq/);
    expect(generationProvider.generateObject).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an explicit provider outside a quoted file name from one inside it", () => {
    const { service } = fixture();
    const file = { id: "specification", title: "Slack.pdf" };
    const plan = (request: string) => (service as any).comparisonSources(request, [file]).map((item: any) => item.label);
    expect(plan('Compare file "Slack.pdf" with GitHub releases.')).toEqual(["Slack.pdf", "GitHub"]);
    expect(plan('Compare file "Slack.pdf" with Slack messages.')).toEqual(["Slack.pdf", "Slack"]);
  });

  it("requires each coordinated Zoho name while allowing generic Zoho evidence", async () => {
    const { service, prisma, generationProvider } = fixture("Oak uses Postgres [E1]. Birch uses SQLite [E2].");
    prisma.communicationMessageChunk.findMany.mockResolvedValue([
      message("slack", "Oak uses Postgres."), message("zoho_mail", "Birch uses SQLite.")
    ]);
    const request = { ...input, selectedSources: ["communications"] };
    const partial = await service.askV1ProjectMemory({
      ...request, maxEvidence: 3, question: "Compare Zoho Mail, CRM and Cliq release reports."
    });
    expect(partial.answer_md).toMatch(/Zoho CRM/);
    expect(partial.answer_md).toMatch(/Zoho Cliq/);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    const generic = await service.askV1ProjectMemory({ ...request, question: "Compare Slack and Zoho release reports." });
    expect(generic.modelMetadata.degraded).toBe(false);
    expect(generic.citations.map(c => c.refId)).toEqual(["message-slack", "message-zoho_mail"]);
  });

  it.each(["same", "later", "different", "reversed", "missing", "label alone"] as const)(
    "preserves the shared requirement and its review milestone with %s support", async scenario => {
      const left = scenario === "reversed" ? "Slack" : "GitHub";
      const right = scenario === "reversed" ? "GitHub" : "Slack";
      const answer = left + " [E1] and " + right + " [E2] agree that QA owner and rollback steps must stay visible before launch review.";
      const { service, prisma } = fixture(answer);
      const core = "Keep QA owner and rollback steps visible";
      prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([{ ...commit, title: "Slack release report",
        summary: core + (scenario === "missing" ? "." : " before launch review.") }]);
      const event = scenario === "later" ? " after launch review" : scenario === "different" ? " before design review" : "";
      prisma.communicationMessageChunk.findMany.mockResolvedValue([{
        ...message("slack", scenario === "label alone" ? "Discussion." : core + event + "."),
        thread: { subject: "GitHub launch review" }
      }]);
      const response = await service.askV1ProjectMemory(input);
      expect(response.modelMetadata.degraded).toBe(scenario !== "same");
      expect(response.citations).toHaveLength(scenario === "same" ? 2 : 0);
      if (scenario === "same") expect(response.answer_md).toBe(answer);
    });

  it("requires the source label to agree with a plain, local comparison statement", async () => {
    for (const reversed of [false, true]) {
      const answer = (reversed ? "Slack" : "GitHub") + " reports the build passed [E1]. " +
        (reversed ? "GitHub" : "Slack") + " reports the build failed [E2].";
      const { service, prisma } = fixture(answer);
      prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([{ ...commit, title: "Slack release report", summary: "The build passed." }]);
      prisma.communicationMessageChunk.findMany.mockResolvedValue([{
        ...message("slack", "The build failed."), thread: { subject: "GitHub release report" }
      }]);
      const result = await service.askV1ProjectMemory(input);
      expect(result.modelMetadata.degraded).toBe(reversed);
      if (!reversed) expect(result.answer_md).toBe(answer);
    }
  });

  it("requires genuine per-source support when explicit provider headings carry the subjects", async () => {
    for (const reversed of [false, true]) {
      const answer = "## " + (reversed ? "Slack" : "GitHub") + "\n\nBirch uses SQLite [E1].\n\n## " +
        (reversed ? "GitHub" : "Slack") + "\n\nOak uses Postgres [E2].";
      const { service } = fixture(answer);
      const result = await service.askV1ProjectMemory(input);
      expect(result.modelMetadata.degraded).toBe(reversed);
      if (!reversed) expect(result.answer_md).toBe(answer);
    }
  });

  it("does not turn two source labels and a made-up common predicate into agreement", async () => {
    const { service } = fixture("GitHub [E1] and Slack [E2] agree that the review must stay open.");
    const result = await service.askV1ProjectMemory(input);
    expect(result.modelMetadata.degraded).toBe(true);
    expect(result.answer_md).not.toContain("must stay open");
    expect(result.citations).toEqual([]);
  });

  it.each(["", " except contractors", " only after review"])("keeps shared prose scoped to both complete passages (%s)", async suffix => {
    const phrase = "The portal admits all members";
    const answer = "GitHub [E1] and Slack [E2] agree that " + phrase + ".";
    const { service, prisma } = fixture(answer);
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([{ ...commit, summary: phrase + "." }]);
    prisma.communicationMessageChunk.findMany.mockResolvedValue([message("slack", phrase + suffix + ".")]);
    const response = await service.askV1ProjectMemory(input);
    expect(response.modelMetadata.degraded).toBe(Boolean(suffix));
    expect(response.citations).toHaveLength(suffix ? 0 : 2);
    if (suffix) expect(response.answer_md).not.toContain(phrase);
    else expect(response.answer_md).toBe(answer);
  });

  it("discards an interrupted comparison before any partial answer can be persisted", async () => {
    const { service, generationProvider, tx } = fixture();
    const controller = new AbortController();
    const deltas: string[] = [];
    generationProvider.streamText.mockImplementationOnce(async ({ onDelta }) => {
      await onDelta("Birch uses SQLite [E1].\n\n");
      controller.abort(new DOMException("Cancelled", "AbortError"));
      throw controller.signal.reason;
    });
    await expect(service.askV1ProjectMemory({
      ...input, signal: controller.signal, onDelta: value => { deltas.push(value); }
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(deltas).toEqual([]);
    expect(tx.socratesMessage.update).not.toHaveBeenCalled();
  });

  it.each(["Removing CSV export is required.", "A ban on export is required.", "An exception for export is required."])(
    "does not drop the actual required action when restating %s", async passage => {
      const { service, prisma } = fixture("Alpha requires export [E1]. Beta permits email sign-in [E2].");
      const { rows } = configureMultiDocumentEvidence(prisma);
      for (const row of rows.slice(0, 10)) row.content = passage;
      const result = await service.askV1ProjectMemory({ ...input, selectedSources: ["documents"],
        question: "Compare Alpha Launch PRD and Beta Validation PRD requirements and exclusions." });
      expect(result.modelMetadata.degraded).toBe(true);
      expect(result.citations).toEqual([]);
    });

  it("requires each declared document even if a second numbered source is only a heading", async () => {
    const { service, prisma } = fixture("Alpha requires export [E1]. Beta Validation PRD [E2].");
    configureMultiDocumentEvidence(prisma);
    const response = await service.askV1ProjectMemory({ ...input, selectedSources: ["documents"],
      question: "Compare Alpha Launch PRD and Beta Validation PRD requirements and exclusions." });
    expect(response.modelMetadata.degraded).toBe(true);
    expect(response.answer_md).toMatch(/comparison/i);
    expect(response.citations).toEqual([]);
  });

  it("keeps a named document distinct from every explicitly requested Zoho family", async () => {
    const { service, prisma, generationProvider } = fixture();
    configureMultiDocumentEvidence(prisma);
    prisma.communicationMessageChunk.findMany.mockResolvedValue([message("zoho_mail", "Birch uses SQLite.")]);
    const response = await service.askV1ProjectMemory({ ...input, selectedSources: ["all"], maxEvidence: 3,
      question: "Compare Alpha Launch PRD against Zoho Mail and Zoho CRM release reports." });
    expect(response.costEstimate.modelCalls).toBe(0);
    expect(response.answer_md).toMatch(/Zoho CRM/);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });
});

describe("SocratesService.askV1ProjectMemory", () => {
  it.each([
    { selectedSources: ["documents"] },
    { selectedSources: ["all"] },
    { selectedSources: undefined }
  ])("preserves each named document before chunk and answer caps for source scope %j", async ({ selectedSources }) => {
    const { service, prisma, generationProvider } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: "Alpha requires export [E1]. Beta permits email sign-in [E2].", confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const { rows } = configureMultiDocumentEvidence(prisma);
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "Compare Alpha Launch PRD and Beta Validation PRD requirements and exclusions.",
      selectedSources, maxEvidence: 2, includeArtifacts: false, includeHistory: false
    });
    const prompt = String(generationProvider.generateObject.mock.calls[0]?.[0]?.prompt);
    expect(prompt).toContain("explicitDocumentScope: Alpha Launch PRD");
    expect(prompt).toContain("explicitDocumentScope: Beta Validation PRD");
    expect(result.citations.map((citation) => citation.refId)).toEqual([rows[0]!.id, rows[10]!.id]);
    expect(result.modelMetadata.degraded).toBe(false);
  });

  it.each(["GitHub", "Slack"] as const)("checks the %s side against the final prompt and every named document", async provider => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: "See the source notes [E1].", confidence: "low", limitations: [], suggested_prompts: [] });
    configureMultiDocumentEvidence(prisma);
    const compare = (maxEvidence: number, selectedSources = ["all"]) => service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "Compare Alpha Launch PRD and Beta Validation PRD against " + provider + " evidence.",
      selectedSources, maxEvidence, includeArtifacts: false, includeHistory: false
    });
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([{
      id: "git-evidence", projectId: PROJECT_ID, evidenceType: "github_commit", evidenceStatus: "active",
      title: "Add launch validation", summary: "Check exclusions before export.",
      repositoryOwner: "org", repositoryName: "repo", branch: "main", sha: "abc123",
      occurredAt: new Date("2026-06-02T00:00:00Z"), createdAt: new Date("2026-06-02T00:00:00Z"), mappedUser: null
    }]);
    prisma.communicationMessageChunk.findMany.mockResolvedValue([{
      id: "slack-chunk", messageId: "slack-message", threadId: "slack-thread", provider: "slack",
      content: "Validation decision remains open.", lexicalContent: "validation decision remains open",
      message: { senderLabel: "Reviewer", sentAt: new Date("2026-06-02T00:00:00Z") },
      thread: { subject: "#launch" }, connector: { provider: "slack", accountLabel: "Synthetic workspace" }
    }]);
    const insufficient = await compare(2);
    expect(insufficient.answer_md).toContain(provider);
    expect(insufficient.answer_md).toMatch(/evidence budget/i);
    expect(insufficient.sourceStates[provider === "GitHub" ? "github" : "slack"]).toMatchObject({ state: "empty", count: 0 });
    expect(insufficient.citations).toEqual([]);
    expect(insufficient.open_targets).toEqual([]);
    expect(insufficient.costEstimate.modelCalls).toBe(0);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    const excluded = await compare(3, ["documents"]);
    expect(excluded.answer_md).toContain(provider);
    expect(excluded.answer_md).toMatch(/selected sources|source selection/i);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    await compare(3);
    const prompt = String(generationProvider.generateObject.mock.calls[0]?.[0]?.prompt);
    expect(prompt).toContain("explicitDocumentScope: Alpha Launch PRD");
    expect(prompt).toContain("explicitDocumentScope: Beta Validation PRD");
    expect(prompt).toContain(provider === "GitHub" ? "Add launch validation" : "Validation decision remains open");
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([]);
    prisma.communicationMessageChunk.findMany.mockResolvedValue([]);
    const missing = await compare(4);
    expect(missing.answer_md).toContain(provider);
    expect(missing.answer_md).not.toMatch(/budget/i);
    expect(missing.costEstimate.modelCalls).toBe(0);
    expect(generationProvider.generateObject).toHaveBeenCalledTimes(1);
  });

  it("treats a selected connector as an optional filter for a document-only question", async () => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: "See the launch notes [E1].", confidence: "low", limitations: [], suggested_prompts: [] });
    configureMultiDocumentEvidence(prisma);
    await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What does Alpha Launch PRD say about export?", maxEvidence: 1,
      selectedSources: ["documents", "github"], includeArtifacts: false, includeHistory: false });
    expect(generationProvider.generateObject).toHaveBeenCalledTimes(1);
  });

  it.each([
    { includeSecondDocument: false, maxEvidence: 2 },
    { includeSecondDocument: true, maxEvidence: 1 }
  ])("abstains when a named comparison lacks complete document coverage: %j", async ({ includeSecondDocument, maxEvidence }) => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" });
    configureMultiDocumentEvidence(prisma, includeSecondDocument);
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "Compare Alpha Launch PRD and Beta Validation PRD requirements and exclusions.",
      maxEvidence, includeArtifacts: false, includeHistory: false
    });
    expect(result.answer_md).toContain("don't have enough evidence from every explicitly requested document");
    expect(result.answer_md).toContain("Beta Validation PRD");
    expect(result.confidence).toBe("low");
    expect(result.costEstimate.modelCalls).toBe(0);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });

  it("keeps a typed extension from implicitly selecting a different file or shorter title", async () => {
    const { service, prisma } = makeService();
    const { documents } = configureMultiDocumentEvidence(prisma);
    documents[0]!.title = "Alpha Launch.pdf";
    documents[1]!.title = "Alpha Launch.docx";
    const scope = async (question: string) => (await (service as any).findSocratesV1ExplicitDocumentScope(
      PROJECT_ID, question, USER_ID
    )).map((row: { title: string }) => row.title);
    expect(await scope('Read the document "Alpha Launch.docx"')).toEqual(["Alpha Launch.docx"]);
    expect(await scope('Compare files "Alpha Launch" and "Alpha Launch.docx"')).toEqual(["Alpha Launch.pdf", "Alpha Launch.docx"]);
    documents[0]!.title = "Alpha Launch";
    expect(await scope('Read the file “Alpha Launch.docx”')).toEqual(["Alpha Launch.docx"]);
    documents[0]!.title = "Café.pdf";
    expect(await scope('Check the file “Cafe\u0301”')).toEqual(["Café.pdf"]);
  });

  it.each([
    'Compare files "Alpha-Launch.pdf" and "Alpha.Launch.pdf" for export requirements.',
    'Compare "Alpha-Launch.pdf" and "Missing estimate.pdf" for export requirements.',
    'Compare files "Alpha-Launch" and "Alpha-Launch.pdf" for export requirements.',
    'Compare “Alpha-Launch.pdf” and “Missing budget.xlsx” for export requirements.'
  ])("requires a separate available file for each distinct reference in %s", async question => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" });
    const { documents } = configureMultiDocumentEvidence(prisma);
    documents[0]!.title = "Alpha-Launch.pdf";
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID, question,
      selectedSources: ["documents"], includeArtifacts: false, includeHistory: false
    });
    expect(result.answer_md).toMatch(/every explicitly requested document/);
    expect(result.citations).toEqual([]);
    expect(result.open_targets).toEqual([]);
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    expect(result.costEstimate.modelCalls).toBe(0);
  });

  it("withholds a quoted file comparison before synthesis if one request has no current authorized match", async () => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" });
    configureMultiDocumentEvidence(prisma);
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: 'Compare the documents "Alpha Launch PRD" and "Missing estimate" for export requirements.',
      selectedSources: ["documents"], includeArtifacts: false, includeHistory: false
    });
    expect(result.answer_md).toMatch(/every explicitly requested document/);
    expect(result.answer_md).not.toContain("Missing estimate");
    expect(result.citations).toEqual([]);
    expect(result.open_targets).toEqual([]);
    expect(result.confidence).toBe("low");
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    expect(result.costEstimate.modelCalls).toBe(0);
  });

  it("preserves distinct document coverage for unscoped document summaries", async () => {
    const { service, prisma, generationProvider } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: "Export is required [E1]. Email sign-in is permitted [E2].", confidence: "high", limitations: [], suggested_prompts: [] }
    );
    configureMultiDocumentEvidence(prisma);
    await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "Summarize uploaded project documents requirements and exclusions.",
      selectedSources: ["documents"], maxEvidence: 2, includeArtifacts: false, includeHistory: false
    });
    const prompt = String(generationProvider.generateObject.mock.calls[0]?.[0]?.prompt);
    expect(prompt).toContain("title: Alpha Launch PRD");
    expect(prompt).toContain("title: Beta Validation PRD");
  });

  it("preserves complete source lists and acceptance sentences instead of cutting arbitrary windows", () => {
    const content = [
      "Northstar launch requirements. Demo project.",
      "Synthetic product-demo content. Northstar is a fictional team analytics product.",
      "This document is source evidence, not automatically accepted Product Brain truth.",
      "Team leads spend their Monday mornings assembling status updates from scattered project information.",
      "Northstar creates a weekly summary they can review and share.",
      "Launch scope: Email and password sign-in. A project overview. Weekly summaries.",
      "CSV export with item_id, title, owner and status columns.",
      "Google sign-in, PDF export and automated email delivery are outside the launch scope.",
      "Any change requires product-owner approval.",
      "Acceptance criteria: CSV export includes only the selected project. All four columns are present.",
      "Unauthorized users cannot export another project.",
      "Empty projects return column headers without invented rows.",
      "The product lead approves scope. Engineering implements approved requirements.",
      "QA verifies tenant isolation and export accuracy. Deployment evidence is recorded separately."
    ].join("\n");
    const result = buildSocratesV1EvidenceExcerpt(content,
      "According to Northstar-Launch-PRD, what is in launch scope, is PDF export included, and what are the CSV acceptance criteria? Cite the document.", 800);
    expect(result.length).toBeLessThanOrEqual(800);
    expect(result).toContain("CSV export with item_id, title, owner and status columns.");
    expect(result).toContain("Google sign-in, PDF export and automated email delivery are outside the launch scope.");
    expect(result).toContain("Acceptance criteria: CSV export includes only the selected project.");
    const focused = buildSocratesV1EvidenceExcerpt(content,
      "From Northstar-Launch-PRD, list the exact CSV columns and all CSV acceptance criteria, including empty-project behavior. Cite the source and do not infer missing details.", 800);
    expect(focused).toContain("Empty projects return column headers without invented rows.");
    // PDF extraction wraps sentences mid-line and does not punctuate headings.
    const pdfText = content.replace("Northstar launch requirements. Demo project.",
      "ORCHESTRA / SYNTHETIC DEMO\nNorthstar launch requirements\nDemo project")
      .replace("Launch scope:", "Launch scope\n")
      .replace("Acceptance criteria:", "Acceptance criteria\n")
      .replace("title, owner", "title,\nowner")
      .replace("users cannot", "users\ncannot");
    const pdfResult = buildSocratesV1EvidenceExcerpt(pdfText,
      "From Northstar-Launch-PRD, list the exact CSV columns and all CSV acceptance criteria, including empty-project behavior. Cite the source and do not infer missing details.", 800, "Northstar-Launch-PRD");
    expect(pdfResult).toContain("Empty projects return column headers without invented rows.");
    const normalizedPdfResult = pdfResult.replace(/\s+/g, " ");
    expect(normalizedPdfResult).toContain("item_id, title, owner and status columns.");
    expect(normalizedPdfResult).toContain("CSV export includes only the selected project.");
    expect(normalizedPdfResult).toContain("All four columns are present.");
    expect(normalizedPdfResult).toContain("Unauthorized users cannot export another project.");
    expect(pdfResult.length).toBeLessThanOrEqual(800);
  });
  it("keeps separated answer-bearing regions inside the fixed prompt excerpt budget", () => {
    const filler = " background context".repeat(70);
    const result = buildSocratesV1EvidenceExcerpt(
      `Overview.${filler} Product Lead: Maya Reddy.${filler} Backend Lead: Devraj Patel.${filler} Non-goals: no provider writes or fabricated evidence.`,
      "Who are the Product Lead and Backend Lead? State the non-goals.",
      900
    );

    expect(result).toContain("Maya Reddy");
    expect(result).toContain("Devraj Patel");
    expect(result).toContain("no provider writes");
  });

  it("isolates an exact named PRD, abstains when it has no chunk, and retains explicitly requested GitHub evidence", async () => {
    const { service, prisma, generationProvider } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MODEL: "gpt-5.4-mini" },
      { answer_md: "The named PRD and GitHub evidence are distinct sources. [E1] [E2]", confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const deliveryId = "10000000-0000-4000-8000-000000000001";
    const qaId = "10000000-0000-4000-8000-000000000002";
    const deliveryChunkId = "10000000-0000-4000-8000-000000000003";
    const qaChunkId = "10000000-0000-4000-8000-000000000004";
    const deliveryNonGoalsChunkId = "10000000-0000-4000-8000-000000000005";
    const deliveryRequirementsChunkId = "10000000-0000-4000-8000-000000000006";
    const longContext = " retained background context".repeat(80);
    const rows = [
      { id: deliveryChunkId, content: `Product Lead: Maya Reddy. Backend Lead: Devraj Patel.${longContext} Non-goals: no provider writes or fabricated evidence.`, lexicalContent: "product lead maya reddy backend lead devraj patel non goals provider writes fabricated evidence", chunkIndex: 0, documentVersionId: "delivery-version", section: { id: "delivery-section", anchorId: "owners", headingPath: ["Owners"] }, documentVersion: { id: "delivery-version", document: { id: deliveryId, title: "Orchestra test Delivery PRD", currentVersionId: "delivery-version" } }, createdAt: new Date("2026-05-01T00:00:00Z") },
      { id: deliveryNonGoalsChunkId, content: "Non-goals: no provider writes, AutoBrain, private folders, or fabricated evidence.", lexicalContent: "non goals no provider writes autobrain private folders fabricated evidence", chunkIndex: 1, documentVersionId: "delivery-version", section: { id: "delivery-nongoals", anchorId: "non-goals", headingPath: ["Non-goals"] }, documentVersion: { id: "delivery-version", document: { id: deliveryId, title: "Orchestra test Delivery PRD", currentVersionId: "delivery-version" } }, createdAt: new Date("2026-05-01T00:00:00Z") },
      { id: deliveryRequirementsChunkId, content: "Requirements are evidence-backed and do not imply implementation is complete.", lexicalContent: "requirements evidence backed implementation complete", chunkIndex: 2, documentVersionId: "delivery-version", section: { id: "delivery-requirements", anchorId: "requirements", headingPath: ["Requirements"] }, documentVersion: { id: "delivery-version", document: { id: deliveryId, title: "Orchestra test Delivery PRD", currentVersionId: "delivery-version" } }, createdAt: new Date("2026-05-01T00:00:00Z") },
      { id: qaChunkId, content: "Product Lead: Asha Raman. Backend Lead: Dev Patel.", lexicalContent: "product lead asha raman backend lead dev patel", chunkIndex: 0, documentVersionId: "qa-version", section: { id: "qa-section", anchorId: "owners", headingPath: ["Owners"] }, documentVersion: { id: "qa-version", document: { id: qaId, title: "OrchestraOS-Delivery-QA-PRD", currentVersionId: "qa-version" } }, createdAt: new Date("2026-06-01T00:00:00Z") }
    ];
    prisma.document = { findMany: vi.fn(async () => [{ id: deliveryId, currentVersionId: "delivery-version", title: "Orchestra test Delivery PRD" }, { id: qaId, currentVersionId: "qa-version", title: "OrchestraOS-Delivery-QA-PRD" }]) };
    let indexedIds = [deliveryChunkId, deliveryNonGoalsChunkId, deliveryRequirementsChunkId];
    prisma.$queryRaw = vi.fn(async (sql: { values?: unknown[] }) => (
      sql.values?.includes(deliveryId) ? indexedIds.map((id) => ({ id })) : []
    ));
    prisma.documentChunk.findMany = vi.fn(async ({ where }: any) => where.id?.in ? rows.filter((row) => where.id.in.includes(row.id)) : rows);
    prisma.gitHubEngineeringEvidence.findMany = vi.fn(async () => [{ id: "github-evidence", projectId: PROJECT_ID, evidenceType: "github_commit", evidenceStatus: "active", title: "fix: delivery lead API", summary: "GitHub implementation evidence says Product Lead: Asha Raman. Commit evidence only; not a PRD requirement.", repositoryOwner: "org", repositoryName: "repo", branch: "main", sha: "abc123", occurredAt: new Date("2026-06-02T00:00:00Z"), createdAt: new Date("2026-06-02T00:00:00Z"), mappedUser: null }]);

    await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "In the \"Orchestra test Delivery PRD\", who are the Product Lead and Backend Lead? State the non-goals.", selectedSources: ["documents"], includeArtifacts: false, includeHistory: false });
    const scopedPrompt = String(generationProvider.generateObject.mock.calls[0][0].prompt);
    expect(scopedPrompt).toContain("Maya Reddy");
    expect(scopedPrompt).toContain("Devraj Patel");
    expect(scopedPrompt).not.toContain("Asha Raman");

    indexedIds = [];
    const absent = await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "Compare Orchestra test Delivery PRD with GitHub implementation evidence.", selectedSources: ["documents", "github"], includeArtifacts: false, includeHistory: false });
    expect(absent.answer_md).toMatch(/don't have enough evidence in the explicitly requested document/i);
    expect(absent.answer_md).not.toMatch(/Asha Raman|Dev Patel/);

    indexedIds = [deliveryChunkId, deliveryNonGoalsChunkId, deliveryRequirementsChunkId];
    await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "Compare Orchestra test Delivery PRD with GitHub implementation evidence.", selectedSources: ["documents", "github"], maxEvidence: 2, includeArtifacts: false, includeHistory: false });
    const comparisonPrompt = String(generationProvider.generateObject.mock.calls.at(-1)?.[0].prompt);
    expect(comparisonPrompt).toContain("explicitDocumentScope: Orchestra test Delivery PRD");
    expect(comparisonPrompt).toContain("fix: delivery lead API");
    expect(comparisonPrompt).toContain("### Evidence E1");
    expect(comparisonPrompt).toContain("### Evidence E2");

    const callsBeforeOneSlot = generationProvider.generateObject.mock.calls.length;
    const oneSlot = await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "Compare Orchestra test Delivery PRD with GitHub implementation evidence.", selectedSources: ["documents", "github"], maxEvidence: 1, includeArtifacts: false, includeHistory: false });
    expect(oneSlot.answer_md).toMatch(/comparison.*evidence budget.*one item/i);
    expect(generationProvider.generateObject.mock.calls).toHaveLength(callsBeforeOneSlot);

    await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "In Orchestra test Delivery PRD, who are the Product Lead and Backend Lead?", selectedSources: ["all"], includeArtifacts: false, includeHistory: false });
    const allSourcesPrompt = String(generationProvider.generateObject.mock.calls.at(-1)?.[0].prompt);
    expect(allSourcesPrompt).toContain("Maya Reddy");
    expect(allSourcesPrompt).not.toContain("fix: delivery lead API");
    expect(allSourcesPrompt).not.toContain("Asha Raman");
    expect(prisma.$queryRaw.mock.calls.some(([sql]: [{ values?: unknown[] }]) => sql.values?.includes(deliveryId))).toBe(true);

    prisma.communicationMessageChunk.findMany.mockResolvedValue([{
      id: "slack-chunk", messageId: "slack-message", threadId: "slack-thread", provider: "slack",
      content: "Delivery escalation window is 83 minutes.", lexicalContent: "delivery escalation window 83 minutes",
      message: { senderLabel: "Reviewer", sentAt: new Date("2026-06-02T00:00:00Z") },
      thread: { subject: "#release" }, connector: { provider: "slack", accountLabel: "Synthetic workspace" },
    }]);
    const combinedQuestion = "Use the Orchestra test Delivery PRD and Slack #release: who is the Product Lead and what is the escalation window?";
    for (const selectedSources of [["all"], ["documents"]] as const) {
      await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID,
        question: combinedQuestion, selectedSources: [...selectedSources], maxEvidence: 2, includeArtifacts: false, includeHistory: false });
      const prompt = String(generationProvider.generateObject.mock.calls.at(-1)?.[0].prompt);
      expect(prompt).toContain("Maya Reddy");
      expect(prompt).not.toContain("Asha Raman");
      expect(prompt.includes("83 minutes")).toBe(selectedSources[0] === "all");
    }

    generationProvider.generateObject.mockRejectedValueOnce(new Error("staging provider unavailable"));
    const failedSynthesis = await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "In Orchestra test Delivery PRD, who are the Product Lead and Backend Lead? State the non-goals.", selectedSources: ["documents"], includeArtifacts: false, includeHistory: false });
    expect(failedSynthesis.modelMetadata).toMatchObject({ provider: "deterministic", degraded: true });
    expect(failedSynthesis.answer_md).toContain("## Evidence-only fallback");
    expect(failedSynthesis.answer_md).toContain("Maya Reddy");
    expect(failedSynthesis.answer_md).toContain("Devraj Patel");
    expect(failedSynthesis.answer_md).toContain("no provider writes");
    expect(failedSynthesis.answer_md).not.toContain("Asha Raman");

    const callsBeforeNoKey = generationProvider.generateObject.mock.calls.length;
    delete (service as any).env.OPENAI_API_KEY;
    const noKeySynthesis = await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "In Orchestra test Delivery PRD, who are the Product Lead and Backend Lead? State the non-goals.", selectedSources: ["documents"], includeArtifacts: false, includeHistory: false });
    expect(noKeySynthesis.modelMetadata).toMatchObject({ provider: "deterministic", degraded: true });
    expect(noKeySynthesis.answer_md).toContain("## Evidence-only fallback");
    expect(noKeySynthesis.answer_md).toContain("Maya Reddy");
    expect(noKeySynthesis.answer_md).toContain("Devraj Patel");
    expect(noKeySynthesis.answer_md).toContain("no provider writes");
    expect(noKeySynthesis.answer_md).not.toContain("Asha Raman");
    expect(generationProvider.generateObject.mock.calls).toHaveLength(callsBeforeNoKey);
  });

  it("does not mistake a provider in the title of a named document for a requested connector", () => {
    const { service } = makeService();
    const document = { evidenceId: "named", documentId: "document", sourceType: "document", title: "Release Slack Policy",
      explicitDocumentScopeTitle: "Release Slack Policy.pdf", text: "Require confirmation.", truthStatus: "evidence", confidence: .9 };
    const slack = { evidenceId: "message", sourceType: "slack_message", sourceSubType: "slack", title: "Slack #release",
      text: "Escalate after 83 minutes.", truthStatus: "evidence", confidence: .9 };
    const choose = (question: string) => (service as any).selectSocratesV1Evidence([document, slack], question, "general_question", 2, new Set(["documents", "communications", "slack", "github", "timeline"]));
    expect(choose("In Release-Slack Policy.pdf, what is required?")).toEqual([document]);
    expect(choose("Compare Release-Slack Policy.pdf and Slack #release.")).toEqual([document, slack]);
  });

  it("applies service-level limits to non-route callers and releases concurrency", async () => {
    const limiter = {
      checkRequestLimit: vi.fn(async () => ({ allowed: false, code: "socrates_rate_limited" })),
      acquireConcurrent: vi.fn(),
      releaseConcurrent: vi.fn(),
      checkDailyCost: vi.fn(),
      checkDailyCosts: vi.fn()
    };
    const { service, prisma } = makeService({}, undefined, limiter);
    await expect(service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize project memory"
    })).rejects.toMatchObject({ code: "socrates_rate_limited", statusCode: 429 });
    expect(prisma.socratesSession.create).not.toHaveBeenCalled();

    limiter.checkRequestLimit.mockResolvedValue({ allowed: true, code: "allowed" });
    limiter.acquireConcurrent.mockResolvedValue({ allowed: true, code: "allowed" });
    await service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID, question: "hello" });
    expect(limiter.releaseConcurrent).toHaveBeenCalledTimes(2);
  });

  it("starts authorized document retrieval while a new turn persists, without generating before durable IDs", async () => {
    const { service, prisma, generationProvider } = makeService();
    const create = prisma.socratesSession.create.getMockImplementation();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    prisma.socratesSession.create.mockImplementation(async (args: any) => {
      await barrier;
      return create(args);
    });
    const answer = service.askV1ProjectMemory({ projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"] });
    try {
      await vi.waitFor(() => expect(prisma.documentChunk.findMany).toHaveBeenCalled(), { timeout: 100 });
      expect(generationProvider.generateObject).not.toHaveBeenCalled();
    } finally { release(); }
    const result = await answer;
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.messageId).toBe(ASSISTANT_MESSAGE_ID);
    expect(result.citations.length).toBeGreaterThan(0);
  });

  it("uses the Socrates project policy gate before collecting v1 evidence", async () => {
    const { service, prisma, projectService } = makeService();
    projectService.ensureProjectMemberCanUseSocrates.mockRejectedValueOnce(
      Object.assign(new Error("Client users cannot ask Socrates"), {
        statusCode: 403,
        code: "socrates_client_denied"
      })
    );

    await expect(
      service.askV1ProjectMemory({
        projectId: PROJECT_ID,
        actorUserId: USER_ID,
        question: "Summarize project memory"
      })
    ).rejects.toMatchObject({ code: "socrates_client_denied" });

    expect(projectService.ensureProjectMemberCanUseSocrates).toHaveBeenCalledWith(PROJECT_ID, USER_ID);
    expect(projectService.ensureProjectAccess).not.toHaveBeenCalled();
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.socratesMessage.create).not.toHaveBeenCalled();
  });

  it("persists a failed assistant status when generation cannot complete", async () => {
    const { service, prisma } = makeService();
    prisma.documentChunk.findMany.mockRejectedValueOnce(new Error("retrieval unavailable"));

    await expect(service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize the project memory"
    })).rejects.toThrow("retrieval unavailable");

    expect(prisma.socratesMessage.updateMany).toHaveBeenCalledWith({
      where: { id: ASSISTANT_MESSAGE_ID, responseStatus: "streaming" },
      data: { responseStatus: "failed", content: "" }
    });
  });

  it.each([
    "wassup",
    "wassup?",
    "what's up?",
    "how are you?",
    "how are you doing today?",
    "hi how are you",
    "how r u",
    "what's good?",
    "what's new?",
    "how's your day?",
    "what's your name?",
    "can we chat?",
    "what are you up to?",
    "good morning Socrates",
    "good night Socrates",
    "what can you do?",
    "thanks",
    "cool",
    "lol",
    "tell me a joke",
    "hey Socrates please",
    "hey Socrates, quick hello only please",
    "quick hello only please",
    "Say hi in one short sentence.",
    "can you hear me now?",
    "are you alive?",
    "bye",
    "what is 2+2?",
    "hey, quick check"
  ])(
    "answers simple chat instantly without project evidence or model calls: %s",
    async (question) => {
      const { service, prisma, generationProvider, tx } = makeService();

      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID,
        actorUserId: USER_ID,
        question
      });

      expect(result.retrievalSummary.intent).toBe("small_talk");
      expect(result.retrievalSummary.evidenceCount).toBe(0);
      expect(result.citations).toEqual([]);
      expect(result.open_targets).toEqual([]);
      expect(result.costEstimate).toMatchObject({ estimatedUsd: 0, modelCalls: 0, evidenceItems: 0 });
      expect(result.modelMetadata).toMatchObject({ provider: "deterministic", model: null, degraded: false });
      expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
      expect(prisma.documentSection.findMany).not.toHaveBeenCalled();
      expect(prisma.communicationMessageChunk.findMany).not.toHaveBeenCalled();
      expect(prisma.gitHubEngineeringEvidence.findMany).not.toHaveBeenCalled();
      expect(prisma.socratesSession.update).not.toHaveBeenCalled();
      expect(generationProvider.generateObject).not.toHaveBeenCalled();
      expect(prisma.socratesMessage.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.socratesMessage.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: ASSISTANT_MESSAGE_ID },
        data: expect.objectContaining({
          responseStatus: "completed"
        })
      }));
    }
  );

  it("saves and replays the approved statement even when the proposal label contradicts it", async () => {
    const { service, prisma, tx } = makeService();
    const approved = "Require five reviewers.";
    const summary = "Require two reviewers.";
    const proposal = {
      id: "78787878-7878-4787-8787-787878787878", projectId: PROJECT_ID, title: "Review policy", summary,
      acceptedAt: new Date(), acceptedBy: USER_ID, status: "accepted", proposalType: "decision_change",
      newUnderstandingJson: { statement: approved }, links: [], sourceMessageCount: 0
    };
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    prisma.liveDocSectionRevision.findMany.mockResolvedValue([]);
    const answer = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID, question: "What review policy did we approve?",
      selectedSources: ["live_doc"], includeArtifacts: false
    });
    expect(JSON.stringify(answer.citations)).toContain(approved);
    expect(JSON.stringify(answer)).not.toContain(summary);
    const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
    expect(stored.answerPayloadJson.__lineage.refs).toContainEqual(expect.objectContaining({
      kind: "change_proposal", id: proposal.id, answerWording: expect.stringMatching(/^[a-f0-9]{64}$/)
    }));
    prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, userId: USER_ID });
    prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
    const history = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID);
    expect(history[0].content).toBe(answer.answer_md);
    expect(JSON.stringify(history)).toContain(approved);
    expect(JSON.stringify(history)).not.toContain("answerWording");
  });

  it.each(["object", "streaming"])("keeps the same supported claim, excerpt and citation in the %s answer and history", async path => {
    const body = "Transit passes are approved for all districts except Riverside.";
    const note = "Kite does not compress receipts.";
    for (const [record, assertion, valid] of [
      [true, "Orchestra approved transit passes for all districts except Riverside", true],
      [true, "Orchestra approved transit passes for all districts", false],
      [true, "Orchestra approved transit passes for all districts except Hilltop", false],
      [true, "Orchestra approved transit passes for all districts including Riverside", false],
      [false, "Kite does not compress receipts", true],
      [false, "Kite compresses receipts", false],
      [false, "Kite verifies receipts", false],
      [false, "Kite does not compress receipts [E1]. Kite compresses receipts", false]
    ] as const) {
      const answer = assertion + " [E1].";
      const { service, prisma, tx } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
        { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] });
      const id = "78787878-7878-4787-8787-787878787878";
      const [row] = await prisma.documentChunk.findMany();
      if (record) {
        prisma.specChangeProposal.findMany.mockResolvedValue([{
          id, projectId: PROJECT_ID, title: "Transit passes", summary: "Label only.",
          acceptedAt: new Date(), acceptedBy: USER_ID, status: "accepted", proposalType: "decision_change",
          newUnderstandingJson: { statement: body }, links: [], sourceMessageCount: 0
        }]);
        prisma.liveDocSectionRevision.findMany.mockResolvedValue([]);
      } else {
        prisma.documentChunk.findMany.mockResolvedValue([{ ...row, content: note, lexicalContent: "Kite receipts" }]);
      }
      const deltas: string[] = [];
      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID, actorUserId: USER_ID, includeArtifacts: false,
        question: record ? "Which districts did we approve for transit passes?" : "Does Kite compress receipts?",
        selectedSources: [record ? "live_doc" : "documents"],
        ...(path === "streaming" ? { onDelta: (text: string) => { deltas.push(text); } } : {})
      });
      expect(result.costEstimate.modelCalls, answer).toBe(1);
      expect(result.modelMetadata.degraded, answer).toBe(!valid);
      expect(result.citations[0]).toMatchObject({ excerpt: expect.stringContaining(record ? body : note), refId: record ? id : row.id });
      if (valid) {
        expect(result.answer_md).toBe(answer);
        expect(result.citations[0].evidenceNumber).toBe(1);
      } else {
        expect(result.answer_md).not.toContain(answer);
        expect(result.answer_md).toMatch(/could not verify the generated answer/i);
        expect(deltas.join("")).not.toContain(answer);
      }
      if (path === "streaming") expect(deltas.join("")).toBe(result.answer_md);
      const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
      expect(stored.content).toBe(result.answer_md);
      expect(stored.answerPayloadJson.citations).toEqual(result.citations);
      prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, projectId: PROJECT_ID, userId: USER_ID });
      prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
      const history = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
      expect(history[0]?.content).toBe(result.answer_md);
      expect(history[0]?.answerPayloadJson).toMatchObject({ citations: result.citations });
    }
  });

  it("keeps short project questions on the evidence path", async () => {
    const { service, prisma } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "who owns auth?"
    });

    expect(result.retrievalSummary.intent).not.toBe("small_talk");
    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
  });

  it("keeps current launch-priority questions on the evidence path", async () => {
    const { service, prisma, generationProvider } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is the current launch priority and what evidence supports it?"
    });

    expect(result.retrievalSummary.evidenceCount).toBeGreaterThan(0);
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.safety.policy).not.toBe("normal_chat_no_project_evidence");
    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
    expect(generationProvider.generateObject).not.toHaveBeenCalledWith(expect.objectContaining({
      task: "socrates_v1_general_chat"
    }));
  });

  it("treats connector policy questions as evidence-backed project questions", async () => {
    const { service, prisma } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Which evidence says connector write actions must remain disabled?"
    });

    expect(result.retrievalSummary.intent).toBe("general_question");
    expect(result.retrievalSummary.evidenceCount).toBeGreaterThan(0);
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.answer_md).not.toMatch(/do not have enough project evidence/i);
    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
    expect(prisma.communicationMessageChunk.findMany).toHaveBeenCalled();
    expect(prisma.specChangeProposal.findMany).toHaveBeenCalled();
  });

  it("answers normal non-project questions without loading project evidence", async () => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "test-openai-key" });

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "why do teams use feature flags?"
    });

    expect(result.retrievalSummary.intent).toBe("general_question");
    expect(result.retrievalSummary.evidenceCount).toBe(0);
    expect(result.citations).toEqual([]);
    expect(result.open_targets).toEqual([]);
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.communicationMessageChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.gitHubEngineeringEvidence.findMany).not.toHaveBeenCalled();
    expect(generationProvider.generateObject).toHaveBeenCalledWith(expect.objectContaining({
      task: "socrates_v1_general_chat"
    }));
  });

  it("answers known definition-style normal questions instantly even when OpenAI is configured", async () => {
    const { service, prisma, generationProvider } = makeService({ OPENAI_API_KEY: "test-openai-key" });

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "what is React in one sentence?"
    });

    expect(result.answer_md).toContain("JavaScript library");
    expect(result.retrievalSummary.evidenceCount).toBe(0);
    expect(result.costEstimate.modelCalls).toBe(0);
    expect(result.modelMetadata.provider).toBe("deterministic");
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });

  it("uses a useful instant fallback for common normal questions when the fast model is unavailable", async () => {
    const { service, prisma, generationProvider } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "what is React in one sentence?"
    });

    expect(result.answer_md).toContain("JavaScript library");
    expect(result.retrievalSummary.intent).toBe("general_question");
    expect(result.retrievalSummary.evidenceCount).toBe(0);
    expect(result.costEstimate.modelCalls).toBe(0);
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.gitHubEngineeringEvidence.findMany).not.toHaveBeenCalled();
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });

  it("treats definition-style project terms as normal chat unless the user asks about project evidence", async () => {
    const { service, prisma } = makeService();

    const definition = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "what is an API?"
    });

    expect(definition.answer_md).toContain("contract");
    expect(definition.retrievalSummary.evidenceCount).toBe(0);
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "what is our API structure?"
    });

    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
  });

  it("loads only the requested evidence family for source-specific questions", async () => {
    const { service, prisma } = makeService();

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is GitHub showing?"
    });

    expect(prisma.gitHubEngineeringEvidence.findMany).toHaveBeenCalled();
    expect(prisma.documentChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.communicationMessageChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.projectEvent.findMany).not.toHaveBeenCalled();
  });

  it("answers dataset aggregate questions from the fast dataset profile without a model call", async () => {
    const { service, generationProvider } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is the average revenue in the Sales dataset?",
      includeArtifacts: true
    });

    expect(result.answer_md).toContain("average 200");
    expect(result.answer_md).toContain("sum 600");
    expect(result.citations.map((citation) => citation.label).join(" ")).toMatch(/Sales dataset/i);
    expect(result.costEstimate.modelCalls).toBe(0);
    expect(result.modelMetadata.provider).toBe("deterministic");
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });

  it("does not let broad launch-risk questions get hijacked by dataset profile mode", async () => {
    const { service, prisma } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What are the top launch risks? Cite the PRD and communication evidence.",
      includeArtifacts: true
    });

    expect(result.answer_md).not.toMatch(/Using the indexed dataset profile/i);
    expect(result.retrievalSummary.evidenceCount).toBeGreaterThan(0);
    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
    expect(prisma.communicationMessageChunk.findMany).toHaveBeenCalled();
    expect(prisma.documentSection.findMany).not.toHaveBeenCalled();
  });

  it("keeps PRD, communication, timeline, ownership, and subscription evidence in launch-readiness summaries", async () => {
    const { service, prisma, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini"
      },
      {
        answer_md: "Launch readiness uses PRD, communication, timeline, ownership, and subscription evidence.",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Give me a launch-readiness summary and tell me what you cannot confirm.",
      includeArtifacts: true
    });

    expect(prisma.documentChunk.findMany).toHaveBeenCalled();
    expect(prisma.communicationMessageChunk.findMany).toHaveBeenCalled();
    expect(prisma.projectEvent.findMany).toHaveBeenCalled();
    expect(prisma.projectResponsibility.findMany).toHaveBeenCalled();
    expect(prisma.projectSubscription.findMany).toHaveBeenCalled();

    const prompt = String((generationProvider.generateObject as any).mock.calls[0][0].prompt);
    expect(prompt).toContain("Backend Contract");
    expect(prompt).toContain("Slack discussion says the API map should cite real routes");
    expect(prompt).toContain("Manager review checkpoint");
    expect(prompt).toContain("Own auth module");
    expect(prompt).toContain("Supabase");
  });

  it("returns an explicitly unverified deterministic fallback for a readiness verdict", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Give me a readiness verdict and list what remains unconfirmed.",
      includeArtifacts: false
    });

    expect(result.answer_md).toContain("## Readiness verdict");
    expect(result.answer_md).toContain("## Retrieved evidence");
    expect(result.answer_md).toContain("## Still unconfirmed");
    expect(result.answer_md).toContain("Readiness is unverified");
    expect(result.answer_md).not.toContain("supports a controlled beta");
  });

  it.each([
    "Critical tenant isolation failure. Do not launch or run a beta until the blocker is fixed.",
    "The office kitchen has a blue cupboard."
  ])("does not approve a beta from negative or irrelevant retrieved evidence: %s", async (content) => {
    const { service, prisma } = makeService();
    const rows = await prisma.documentChunk.findMany();
    prisma.documentChunk.findMany.mockResolvedValue([{ ...rows[0]!, content }]);
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "Give me a readiness verdict.", selectedSources: ["documents"], includeArtifacts: false, includeHistory: false
    });
    expect(result.answer_md).toContain("Readiness is unverified");
    expect(result.answer_md).toContain(content);
    expect(result.answer_md).not.toContain("supports a controlled beta");
  });

  it("returns a persisted backend API map artifact with citations and no fake demo data", async () => {
    const { service, prisma, tx } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Map our API structure",
      includeArtifacts: true
    });

    expect(result.artifact?.type).toBe("api_map");
    expect(result.artifact?.payload).toMatchObject({
      groups: expect.any(Array),
      endpoints: expect.arrayContaining([
        expect.objectContaining({ path: expect.stringContaining("/v1/projects/:projectId/timeline") })
      ])
    });
    expect(JSON.stringify(result)).not.toMatch(/BloomFast|demo API|fake commit/i);
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.open_targets.length).toBeGreaterThan(0);
    expect(result.citations.map((citation) => citation.sourceType)).toEqual(expect.arrayContaining(["subscription", "vscode_activity"]));
    expect(result.open_targets.map((target) => target.targetType)).toEqual(expect.arrayContaining(["project_subscription", "vscode_activity"]));
    expect(prisma.socratesSession.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        messages: {
          create: [
            expect.objectContaining({ role: "user" }),
            expect.objectContaining({ role: "assistant", responseStatus: "streaming" })
          ]
        }
      })
    }));
    expect(prisma.socratesMessage.create).not.toHaveBeenCalled();
    expect(tx.socratesMessage.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: ASSISTANT_MESSAGE_ID },
      data: expect.objectContaining({ responseStatus: "completed" })
    }));
    const updateMock = tx.socratesMessage.update as unknown as { mock: { calls: Array<[any]> } };
    const persistedPayload = updateMock.mock.calls[0]?.[0]?.data?.answerPayloadJson;
    expect(containsUndefined(persistedPayload)).toBe(false);
    expect(tx.socratesCitation.createMany).toHaveBeenCalled();
    expect(tx.socratesOpenTarget.createMany).toHaveBeenCalled();
  });

  it("returns an honest API map artifact with limitations when no route inventory is indexed", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Map our API structure based only on current communication evidence.",
      mode: "api_map",
      selectedSources: ["communications"],
      includeArtifacts: true
    });

    expect(result.artifact?.type).toBe("api_map");
    expect(result.artifact?.payload).toMatchObject({
      endpoints: [],
      limitations: expect.arrayContaining([
        expect.stringMatching(/No route inventory was indexed/i)
      ])
    });
    expect(result.artifact?.sourceRefs.length).toBeGreaterThan(0);
    expect(result.artifact?.contentMd).toMatch(/No indexed API routes/i);
    expect(result.answer_md).not.toMatch(/fake|demo API/i);
  });

  it("treats create API map requests as read-only artifacts even when GitHub evidence is requested", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Create an API map and separate PRD-reported endpoints from GitHub-confirmed API route files.",
      mode: "api_map",
      selectedSources: ["documents", "github"],
      includeArtifacts: true
    });

    expect(result.safety.refusedMutation).toBe(false);
    expect(result.artifact?.type).toBe("api_map");
    expect(result.answer_md).not.toMatch(/cannot directly mutate/i);
  });

  it("does not mistake read-only merge evidence comparisons for mutation commands", async () => {
    const { service } = makeService();

    for (const question of [
      "Compare the latest production validation document with current GitHub merge evidence and communication launch requirements.",
      "What change did we approve in the LiveDoc?",
      "What should we change in the LiveDoc based on the PRD?"
    ]) {
      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID,
        actorUserId: USER_ID,
        question,
        selectedSources: ["all"],
        includeArtifacts: false,
        includeHistory: false
      });

      expect(result.safety.refusedMutation).toBe(false);
      expect(result.answer_md).not.toMatch(/cannot directly mutate/i);
    }
  });

  it("returns a renderable system diagram artifact instead of raw evidence prose", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Generate a concise system diagram for Orchestra from the evidence.",
      includeArtifacts: true
    });

    expect(result.artifact?.type).toBe("diagram");
    expect(result.artifact?.payload).toMatchObject({
      diagramType: "mermaid_flowchart",
      mermaidSource: expect.stringContaining("flowchart LR")
    });
    expect(result.artifact?.contentMd).toMatch(/```mermaid/);
    expect(result.answer_md).toMatch(/diagram artifact/i);
    expect(result.answer_md).not.toMatch(/\*\*Backend Contract\*\*.*\*\*Slack/s);
  });

  it("labels pending Slack-derived changes as pending in weekly summaries", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize this week's changes",
      mode: "weekly_summary",
      includeArtifacts: true
    });

    expect(result.artifact?.type).toBe("summary");
    expect(JSON.stringify(result.artifact?.payload)).toMatch(/pending/i);
    expect(result.answer_md).toMatch(/pending/i);
    expect(result.answer_md).not.toMatch(/accepted Slack-derived copy change/i);
  });

  it("refuses direct mutation requests instead of accepting proposals or mutating LiveDoc", async () => {
    const { service, prisma } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Accept this change and update the LiveDoc now",
      includeArtifacts: true
    });

    expect(result.safety.refusedMutation).toBe(true);
    expect(result.answer_md).toMatch(/cannot directly/i);
    expect(result.answer_md).toMatch(/review flow/i);
    expect(prisma.specChangeProposal.findMany).toHaveBeenCalled();
    expect((prisma as any).specChangeProposal.update).toBeUndefined();
  });

  it("refuses paraphrased mutation requests that put the target before the action", async () => {
    const { service, prisma } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Mark the proposal accepted and merge PR #12",
      includeArtifacts: true
    });

    expect(result.safety.refusedMutation).toBe(true);
    expect(result.answer_md).toMatch(/cannot directly/i);
    expect(result.answer_md).toMatch(/review flow/i);
    expect((prisma as any).specChangeProposal.update).toBeUndefined();
  });

  it("refuses explicit target-first mutation commands without blocking descriptive evidence", async () => {
    const { service } = makeService();

    for (const question of [
      "GitHub: merge PR #12",
      "Proposal, approve it now",
      "Based on this evidence, merge PR #12",
      "After reviewing it, approve the proposal",
      "Can we update the LiveDoc now?"
    ]) {
      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID,
        actorUserId: USER_ID,
        question,
        includeArtifacts: false,
        includeHistory: false
      });

      expect(result.safety.refusedMutation).toBe(true);
      expect(result.answer_md).toMatch(/cannot directly mutate/i);
    }
  });

  it("refuses scheduling, conversion, and promote-style mutation requests", async () => {
    const { service } = makeService();

    for (const question of [
      "Schedule a launch review call tomorrow in Google Calendar",
      "Make this proposal live in project memory",
      "Convert this suggestion to timeline"
    ]) {
      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID,
        actorUserId: USER_ID,
        question,
        includeArtifacts: false,
        includeHistory: false
      });

      expect(result.safety.refusedMutation).toBe(true);
      expect(result.answer_md).toMatch(/cannot directly/i);
    }
  });

  it("drops stale document chunks from superseded document versions", async () => {
    const { service, prisma } = makeService();
    prisma.documentChunk.findMany.mockResolvedValue([
      {
        id: "01010101-0101-4101-8101-010101010101",
        content: "Stale billing plan says invoices are manual and should not be trusted.",
        lexicalContent: "stale billing invoices manual",
        chunkIndex: 0,
        pageNumber: 1,
        documentVersionId: "old-version-id",
        section: { id: "old-section", anchorId: "billing-old", headingPath: ["Billing"], pageNumber: 1 },
        documentVersion: {
          id: "old-version-id",
          document: { id: "doc-billing", title: "Billing PRD old", currentVersionId: "current-version-id" }
        },
        createdAt: new Date("2026-05-31T10:00:00.000Z")
      },
      {
        id: "02020202-0202-4202-8202-020202020202",
        content: "Current billing plan says Stripe subscriptions are read-only evidence in beta.",
        lexicalContent: "current billing stripe subscriptions read only evidence beta",
        chunkIndex: 0,
        pageNumber: 2,
        documentVersionId: "current-version-id",
        section: { id: "current-section", anchorId: "billing-current", headingPath: ["Billing"], pageNumber: 2 },
        documentVersion: {
          id: "current-version-id",
          document: { id: "doc-billing", title: "Billing PRD current", currentVersionId: "current-version-id" }
        },
        createdAt: new Date("2026-05-30T10:00:00.000Z")
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What does the billing PRD say?",
      selectedSources: ["documents"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.citations.map((citation) => citation.refId)).toContain("02020202-0202-4202-8202-020202020202");
    expect(result.citations.map((citation) => citation.refId)).not.toContain("01010101-0101-4101-8101-010101010101");
    expect(result.answer_md).toMatch(/Stripe subscriptions|read-only evidence/i);
    expect(result.answer_md).not.toMatch(/manual and should not be trusted/i);
  });

  it("drops stale document chunks from older parse revisions of the current version", async () => {
    const { service, prisma } = makeService();
    prisma.documentChunk.findMany.mockResolvedValue([
      {
        id: "03030303-0303-4303-8303-030303030303",
        content: "Old parse revision says the beta stores raw private folder contents.",
        lexicalContent: "old parse beta raw private folder contents",
        parseRevision: 1,
        chunkIndex: 0,
        pageNumber: 1,
        documentVersionId: "current-version-id",
        section: { id: "old-section", anchorId: "drive-old", headingPath: ["Drive"], pageNumber: 1 },
        documentVersion: {
          id: "current-version-id",
          parseRevision: 2,
          status: "ready",
          document: { id: "doc-drive", title: "Drive PRD", currentVersionId: "current-version-id" }
        },
        createdAt: new Date("2026-06-01T10:00:00.000Z")
      },
      {
        id: "04040404-0404-4404-8404-040404040404",
        content: "Current parse revision says managers select the Drive files Socrates can use.",
        lexicalContent: "current parse managers select Drive files Socrates use",
        parseRevision: 2,
        chunkIndex: 1,
        pageNumber: 2,
        documentVersionId: "current-version-id",
        section: { id: "current-section", anchorId: "drive-current", headingPath: ["Drive"], pageNumber: 2 },
        documentVersion: {
          id: "current-version-id",
          parseRevision: 2,
          status: "ready",
          document: { id: "doc-drive", title: "Drive PRD", currentVersionId: "current-version-id" }
        },
        createdAt: new Date("2026-06-01T10:05:00.000Z")
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What does the Drive PRD say about private folders?",
      selectedSources: ["documents"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.citations.map((citation) => citation.refId)).toContain("04040404-0404-4404-8404-040404040404");
    expect(result.citations.map((citation) => citation.refId)).not.toContain("03030303-0303-4303-8303-030303030303");
    expect(result.answer_md).toMatch(/managers select/i);
    expect(result.answer_md).not.toMatch(/raw private folder contents/i);
  });

  it("persists Google Drive chunk citations with a valid document citation enum", async () => {
    const { service, prisma, tx } = makeService();
    prisma.projectDriveFile = {
      findMany: vi.fn(async () => [
        {
          id: "drive-file-row-id",
          connection: { projectId: PROJECT_ID, status: "connected", provider: "google_drive", credentialRef: "synthetic-fixture" }, trashed: false,
          projectId: PROJECT_ID,
          connectionId: "drive-connection-id",
          documentVersionId: "drive-version-id",
          driveFileId: "google-file-id",
          metadataJson: {},
          parentsJson: []
        }
      ])
    };
    prisma.projectDriveSyncRoot = {
      findMany: vi.fn(async () => [
        {
          id: "drive-root-id",
          connectionId: "drive-connection-id",
          rootType: "selected_file",
          googleFileId: "google-file-id"
        }
      ])
    };
    prisma.documentChunk.findMany.mockResolvedValue([
      {
        id: "05050505-0505-4505-8505-050505050505",
        content: "The Drive PRD says managers choose the exact files and folders Socrates may use.",
        lexicalContent: "drive prd managers choose exact files folders socrates may use",
        parseRevision: 1,
        chunkIndex: 0,
        pageNumber: 1,
        documentVersionId: "drive-version-id",
        section: { id: "drive-section", anchorId: "drive-access", headingPath: ["Drive access"], pageNumber: 1 },
        documentVersion: {
          id: "drive-version-id",
          parseRevision: 1,
          status: "ready",
          document: { id: "doc-drive", title: "Drive PRD", currentVersionId: "drive-version-id" }
        },
        createdAt: new Date("2026-06-01T10:05:00.000Z")
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What does the Drive PRD say about which files Socrates may use?",
      selectedSources: ["google_drive"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.citations).toContainEqual(expect.objectContaining({
      refId: "05050505-0505-4505-8505-050505050505",
      sourceType: "google_drive_document"
    }));
    expect(result.sourceStates.google_drive).toMatchObject({ state: "ready", count: 1 });
    expect(tx.socratesCitation.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({
        citationType: "document_chunk",
        refId: "05050505-0505-4505-8505-050505050505"
      })])
    }));
    const driveCitationRows = tx.socratesCitation.createMany.mock.calls.flatMap(([call]: any[]) => call.data);
    expect(driveCitationRows).not.toContainEqual(expect.objectContaining({ citationType: "google_drive_document" }));
  });

  it("does not infer GitHub connection status from zero matching ownership evidence", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Who owns auth?",
      mode: "ownership",
      includeArtifacts: true
    });

    expect(result.artifact?.type).toBe("ownership");
    expect(JSON.stringify(result.artifact?.payload)).toMatch(/Karthik|auth/i);
    expect(result.sourceStates.github).toMatchObject({ state: "ready", count: 0 });
    expect(result.answer_md).not.toMatch(/GitHub is not connected/i);
    expect(JSON.stringify(result.artifact?.payload)).not.toMatch(/GitHub is not connected/i);
  });

  it("only retrieves GitHub evidence from active repository links", async () => {
    const { service, prisma } = makeService();

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is GitHub showing?",
      selectedSources: ["github"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(prisma.gitHubEngineeringEvidence.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          projectId: PROJECT_ID,
          evidenceStatus: "active",
          repositoryLink: {
            status: "active",
            archivedAt: null
          }
        })
      })
    );
  });

  it("uses the configured MVP communication provider policy for v1 communication evidence", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "microsoft_teams"] as any
    });

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What do Teams messages say?",
      selectedSources: ["communications"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(prisma.communicationMessageChunk.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: { in: ["manual_import", "microsoft_teams"] }
        })
      })
    );
  });

  it("does not broaden explicit Slack scope to another communication provider", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack", "microsoft_teams"] as any
    });
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([
      {
        id: "31313131-3131-4131-8131-313131313131",
        messageId: "32323232-3232-4232-8232-323232323232",
        threadId: "33333333-3333-4333-8333-333333333334",
        provider: "slack",
        content: "The launch decision requires a rollback owner.",
        lexicalContent: "launch decision rollback owner",
        message: { senderLabel: "Slack lead", provider: "slack", sentAt: new Date("2026-05-30T09:00:00.000Z"), isDeletedByProvider: false },
        thread: { subject: "Launch", rawMetadataJson: { channelName: "launch" } },
        connector: { provider: "slack", accountLabel: "Slack workspace" },
        createdAt: new Date("2026-05-30T09:00:00.000Z")
      },
      {
        id: "34343434-3434-4343-8343-343434343434",
        messageId: "35353535-3535-4535-8535-353535353535",
        threadId: "36363636-3636-4636-8636-363636363636",
        provider: "microsoft_teams",
        content: "The launch decision was discussed in Teams.",
        lexicalContent: "launch decision discussed teams",
        message: { senderLabel: "Teams lead", provider: "microsoft_teams", sentAt: new Date("2026-05-30T09:01:00.000Z"), isDeletedByProvider: false },
        thread: { subject: "Launch", rawMetadataJson: {} },
        connector: { provider: "microsoft_teams", accountLabel: "Teams workspace" },
        createdAt: new Date("2026-05-30T09:01:00.000Z")
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize the launch decision.",
      selectedSources: ["slack"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.citations).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceType: "slack_message", label: expect.stringContaining("Slack #launch") })
    ]));
    expect(JSON.stringify(result)).not.toContain("Teams lead");
    expect(JSON.stringify(result)).not.toContain("Microsoft Teams");
  });

  it("retrieves relevant document evidence outside the recent cache window", async () => {
    const { service, prisma } = makeService();
    const oldChunkId = "37373737-3737-4737-8737-373737373737";
    prisma.$queryRaw = vi.fn().mockResolvedValue([{ id: oldChunkId }]);
    prisma.documentChunk.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        id: oldChunkId,
        projectId: PROJECT_ID,
        documentVersionId: "38383838-3838-4838-8838-383838383838",
        parseRevision: 1,
        chunkIndex: 0,
        content: "Legacy OAuth replay protection requires single-use state consumption.",
        lexicalContent: "legacy oauth replay protection single use state consumption",
        section: {
          id: "39393939-3939-4939-8939-393939393939",
          anchorId: "oauth-replay",
          headingPath: ["Security", "OAuth replay"],
          pageNumber: 4
        },
        documentVersion: {
          id: "38383838-3838-4838-8838-383838383838",
          status: "ready",
          parseRevision: 1,
          document: {
            id: "40404040-4040-4040-8040-404040404040",
            title: "Security architecture",
            currentVersionId: "38383838-3838-4838-8838-383838383838"
          }
        },
        createdAt: new Date("2025-01-01T00:00:00.000Z")
      }]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is the legacy OAuth replay protection requirement?",
      selectedSources: ["documents"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const fullCorpusQuery = prisma.$queryRaw.mock.calls[0]![0] as { values: unknown[] };
    expect(fullCorpusQuery.values).toEqual(expect.arrayContaining([
      "legacy OR oauth OR replay OR protection OR requirement"
    ]));
    expect(result.citations).toEqual(expect.arrayContaining([
      expect.objectContaining({ refId: oldChunkId, label: expect.stringContaining("OAuth replay") })
    ]));
  });

  it.each(["documents", "all"] as const)("adds bounded semantic evidence for thin lexical recall in %s", async (scope) => {
    const { service, remember } = makeService({
      OPENAI_EMBEDDING_MODEL: "text-embedding-3-small"
    });
    const semanticChunkId = "41414141-4141-4414-8414-414141414141";
    const semanticChunk = {
      id: semanticChunkId,
      content: "Enterprise identity uses SAML single sign-on before the public launch.",
      lexicalContent: "enterprise identity saml single sign on public launch",
      parseRevision: 1,
      chunkIndex: 0,
      pageNumber: 4,
      documentVersionId: "42424242-4242-4424-8424-424242424242",
      section: {
        id: "43434343-4343-4434-8434-434343434343",
        anchorId: "enterprise-authentication",
        headingPath: ["Authentication"],
        pageNumber: 4
      },
      documentVersion: {
        id: "42424242-4242-4424-8424-424242424242",
        parseRevision: 1,
        status: "ready",
        document: {
          id: "44444444-4444-4444-8444-444444444445",
          title: "Identity requirements",
          currentVersionId: "42424242-4242-4424-8424-424242424242",
          archivedAt: null
        }
      },
      createdAt: new Date("2025-01-01T00:00:00.000Z")
    };
    remember("documentChunk", semanticChunk);
    remember("documentVersion", semanticChunk.documentVersion);
    vi.spyOn(service as any, "findBetaHybridDocumentEvidence").mockResolvedValueOnce([semanticChunk]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What federated login requirement must ship?",
      selectedSources: [scope],
      includeArtifacts: false
    });

    expect(result.citations).toContainEqual(expect.objectContaining({ refId: semanticChunkId }));
    expect((service as any).findBetaHybridDocumentEvidence).toHaveBeenCalledTimes(1);
  });

  it("starts full-corpus document recall without waiting for the recent-evidence cache", async () => {
    const { service, prisma } = makeService();
    let releaseRecent!: (rows: any[]) => void;
    const blockedRecent = new Promise<any[]>((resolve) => { releaseRecent = resolve; });
    prisma.documentChunk.findMany.mockImplementationOnce(() => blockedRecent);
    prisma.$queryRaw = vi.fn(async () => []);

    const request = (service as any).findSocratesV1DocumentEvidence(
      PROJECT_ID,
      "production launch validation",
      false
    );

    await vi.waitFor(() => expect(prisma.$queryRaw).toHaveBeenCalledTimes(1));
    releaseRecent([]);
    await expect(request).resolves.toEqual([]);
  });

  it("cites selected Notion documents and Microsoft Teams threads with source-specific labels", async () => {
    const notionChunkId = "22222222-2222-4222-8222-aaaaaaaaaaaa";
    const notionVersionId = "23232323-2323-4232-8232-232323232323";
    const notionDocumentId = "24242424-2424-4242-8242-242424242424";
    const notionSectionId = "25252525-2525-4252-8252-252525252525";
    const teamsChunkId = "26262626-2626-4262-8262-262626262626";
    const teamsMessageId = "27272727-2727-4272-8272-272727272727";
    const teamsThreadId = "28282828-2828-4282-8282-282828282828";
    const { service, prisma } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini",
        MVP_ENABLED_COMMUNICATION_PROVIDERS: ["manual_import", "microsoft_teams"] as any
      },
      {
        answer_md:
          "The selected Notion launch checklist [E1] and the Microsoft Teams approval thread [E2] agree that QA owner and rollback steps must stay visible before launch review. Teams remains communication evidence until a manager accepts the LiveDoc review item.",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );

    prisma.documentChunk.findMany.mockResolvedValue([
      {
        id: notionChunkId,
        projectId: PROJECT_ID,
        content:
          "Selected Notion launch checklist: keep QA owner and rollback steps visible before launch review. Teams approval is evidence only until a manager accepts the LiveDoc review item.",
        lexicalContent: "notion launch checklist qa owner rollback steps launch review teams approval evidence livedoc",
        chunkIndex: 0,
        pageNumber: 1,
        documentVersionId: notionVersionId,
        section: {
          id: notionSectionId,
          anchorId: "launch-review-checklist",
          headingPath: ["Launch workspace", "launch-review-checklist"],
          pageNumber: 1
        },
        documentVersion: {
          id: notionVersionId,
          document: { id: notionDocumentId, title: "Notion Launch Plan", currentVersionId: notionVersionId }
        },
        createdAt: new Date("2026-05-14T08:45:00.000Z")
      }
    ]);
    prisma.documentChunk.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === notionChunkId
        ? { id: notionChunkId, projectId: PROJECT_ID, documentVersionId: notionVersionId, sectionId: notionSectionId }
        : null
    );
    prisma.projectNotionResource.findMany.mockResolvedValueOnce([
      {
        id: "29292929-2929-4292-8292-292929292929",
        projectId: PROJECT_ID,
        documentVersionId: notionVersionId,
        connector: { projectId: PROJECT_ID, status: "connected" },
        selected: true,
        selectedResourceLabel: "Launch workspace",
        indexStatus: "ready",
        lastIndexedAt: new Date("2026-05-14T08:45:00.000Z"),
        updatedAt: new Date("2026-05-14T08:45:00.000Z")
      }
    ]);
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([
      {
        id: teamsChunkId,
        projectId: PROJECT_ID,
        provider: "microsoft_teams",
        messageId: teamsMessageId,
        threadId: teamsThreadId,
        connectorId: "34343434-3434-4343-8343-343434343434",
        content:
          "Microsoft Teams approval: client approved manager approval launch only if the Notion launch checklist keeps QA owner and rollback steps visible.",
        lexicalContent: "microsoft teams approval client approved manager approval launch notion launch checklist qa owner rollback",
        message: {
          provider: "microsoft_teams",
          senderLabel: "Priya Product",
          sentAt: new Date("2026-05-14T09:00:00.000Z"),
          providerPermalink: "https://teams.example/thread/launch-review",
          isDeletedByProvider: false
        },
        thread: { subject: "Teams Launch Review", rawMetadataJson: { channelName: "Launch Review" } },
        connector: { provider: "microsoft_teams", accountLabel: "Orchestra Teams", configJson: { tenantName: "Orchestra" } },
        createdAt: new Date("2026-05-14T09:00:00.000Z")
      }
    ]);
    prisma.communicationThread.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === teamsThreadId ? { id: teamsThreadId, projectId: PROJECT_ID, subject: "Teams Launch Review" } : null
    );
    prisma.communicationMessage.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === teamsMessageId ? { id: teamsMessageId, projectId: PROJECT_ID, threadId: teamsThreadId } : null
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question:
        "Compare the selected Notion launch checklist with the Microsoft Teams approval thread. What is agreed and what still needs truth-gated review?",
      selectedSources: ["documents", "communications"],
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.answer_md).toMatch(/Teams remains communication evidence/i);
    expect(result.citations).toContainEqual(expect.objectContaining({
      sourceType: "document",
      refId: notionChunkId,
      label: expect.stringContaining("Notion")
    }));
    expect(result.citations).toContainEqual(expect.objectContaining({
      sourceType: "communication_message",
      refId: teamsMessageId,
      label: expect.stringContaining("Microsoft Teams")
    }));
    expect(result.open_targets.map((target) => target.targetType)).toEqual(
      expect.arrayContaining(["document_section", "message"])
    );
  });

  it("preserves multiple explicit responsibilities for ownership questions", async () => {
    const { service, prisma, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini"
      },
      {
        answer_md: "Ownership is split across backend reliability, offline UX, and pilot go/no-go readiness.",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );
    prisma.projectResponsibility.findMany.mockResolvedValueOnce([
      {
        id: "19191919-1919-4191-8191-191919191919",
        projectId: PROJECT_ID,
        title: "MOCK QA Owner: API fallback and JSON repair",
        description: "Own itinerary API fallback and malformed AI JSON repair.",
        area: "backend",
        status: "in_progress",
        assigneeName: "Aditi Engineer",
        member: null,
        createdAt: new Date("2026-05-31T01:00:00.000Z"),
        updatedAt: new Date("2026-05-31T01:00:00.000Z")
      },
      {
        id: "20202020-2020-4202-8202-202020202020",
        projectId: PROJECT_ID,
        title: "MOCK QA Owner: Offline trip UX and saved itinerary",
        description: "Validate offline saved trip view and mobile states.",
        area: "frontend",
        status: "open",
        assigneeName: "Mannan QA",
        member: null,
        createdAt: new Date("2026-05-31T02:00:00.000Z"),
        updatedAt: new Date("2026-05-31T02:00:00.000Z")
      },
      {
        id: "21212121-2121-4212-8212-212121212121",
        projectId: PROJECT_ID,
        title: "MOCK QA Owner: Pilot go/no-go and evidence quality",
        description: "Own readiness checklist across PRD, GitHub, communication risks, and calendar review.",
        area: "product",
        status: "open",
        assigneeName: "Karthik PM",
        member: null,
        createdAt: new Date("2026-05-31T03:00:00.000Z"),
        updatedAt: new Date("2026-05-31T03:00:00.000Z")
      }
    ]);

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Who owns the main work areas?",
      mode: "ownership",
      selectedSources: ["team"],
      maxEvidence: 6,
      includeArtifacts: true,
      includeHistory: false
    });

    const prompt = String((generationProvider.generateObject as any).mock.calls[0][0].prompt);
    expect(prompt).toContain("MOCK QA Owner: API fallback and JSON repair");
    expect(prompt).toContain("MOCK QA Owner: Offline trip UX and saved itinerary");
    expect(prompt).toContain("MOCK QA Owner: Pilot go/no-go and evidence quality");
  });

  it("balances low evidence windows across requested integration sources", async () => {
    const { service, prisma, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini",
        SOCRATES_MAX_EVIDENCE_ITEMS: 6
      },
      {
        answer_md: "Readiness uses PRD, GitHub, communication, calendar, ownership, and subscription evidence.",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );
    prisma.projectEvent.findMany.mockResolvedValueOnce([
      {
        id: "23232323-2323-4232-8232-232323232323",
        title: "MOCK QA Google Calendar: launch readiness review",
        description: "Review PRD, GitHub, communication risks, and go/no-go criteria.",
        eventType: "review",
        source: "imported",
        ...boundCalendarEvent,
        startsAt: new Date("2026-06-01T10:00:00.000Z"),
        createdAt: new Date("2026-05-31T10:00:00.000Z"),
        creator: { id: USER_ID, displayName: "Karthik", email: "k@example.com", workspaceRoleDefault: "manager" }
      }
    ]);
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValueOnce([
      {
        id: "24242424-2424-4242-8242-242424242424",
        projectId: PROJECT_ID,
        evidenceType: "github_commit",
        evidenceStatus: "active",
        title: "fix: harden API route",
        summary: "Updated API fallback behavior.",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "BackpackerAI",
        branch: "main",
        sha: "abc1234",
        occurredAt: new Date("2026-05-30T09:00:00.000Z"),
        createdAt: new Date("2026-05-30T09:00:00.000Z"),
        mappedUser: null,
        actorGithubLogin: "karthik"
      }
    ]);

    await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Using the PRD, GitHub evidence, communication layer, calendar, team ownership, and subscriptions, summarize readiness.",
      selectedSources: ["documents", "slack", "timeline", "activity", "live_doc", "team", "subscriptions", "github", "vscode"],
      maxEvidence: 30,
      includeArtifacts: true,
      includeHistory: false
    });

    const prompt = String((generationProvider.generateObject as any).mock.calls[0][0].prompt);
    expect(prompt).toContain("Backend Contract");
    expect(prompt).toContain("fix: harden API route");
    expect(prompt).toContain("Slack discussion says the API map should cite real routes");
    expect(prompt).toContain("MOCK QA Google Calendar: launch readiness review");
    expect(prompt).toContain("Own auth module");
    expect(prompt).toContain("Supabase");
  });

  it("returns response-level GitHub evidence citations and targets without persisting unsupported enum values", async () => {
    const { service, prisma, tx } = makeService();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValueOnce([
      {
        id: "14141414-1414-4141-8141-141414141414",
        projectId: PROJECT_ID,
        evidenceType: "commit",
        evidenceStatus: "active",
        title: "Implement Socrates v1",
        summary: "Backend Socrates v1 endpoint was added.",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "orchestrav2",
        sha: "abc1234",
        occurredAt: new Date("2026-05-30T04:00:00.000Z"),
        createdAt: new Date("2026-05-30T04:00:00.000Z"),
        mappedUser: { displayName: "Karthik" },
        actorGithubLogin: "karthik"
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What GitHub evidence exists?",
      selectedSources: ["github"],
      includeArtifacts: true
    });

    expect(result.citations).toContainEqual(expect.objectContaining({ sourceType: "github_evidence", refId: "14141414-1414-4141-8141-141414141414" }));
    expect(result.open_targets).toContainEqual(expect.objectContaining({
      sourceType: "github_evidence",
      targetType: "github_evidence",
      targetRef: expect.objectContaining({ projectId: PROJECT_ID, evidenceId: "14141414-1414-4141-8141-141414141414" })
    }));
    const githubCitationRows = tx.socratesCitation.createMany.mock.calls.flatMap(([call]: any[]) => call.data);
    const githubTargetRows = tx.socratesOpenTarget.createMany.mock.calls.flatMap(([call]: any[]) => call.data);
    expect(githubCitationRows).not.toContainEqual(expect.objectContaining({ citationType: "github_evidence" }));
    expect(githubTargetRows).not.toContainEqual(expect.objectContaining({ targetType: "github_evidence" }));
  });

  it("does not cite prior Socrates history unless the user explicitly asks for it", async () => {
    const { service, prisma } = makeService();
    prisma.socratesMessage.findMany.mockResolvedValueOnce([
      {
        id: "15151515-1515-4151-8151-151515151515",
        role: "user",
        content: "Using the PRD and GitHub evidence, summarize what the repo shows.",
        createdAt: new Date("2026-05-30T11:00:00.000Z"),
        session: { user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" } }
      },
      {
        id: "16161616-1616-4161-8161-161616161616",
        role: "assistant",
        content: "Prior answer about the PRD and GitHub evidence.",
        createdAt: new Date("2026-05-30T10:59:00.000Z"),
        session: { user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" } }
      }
    ]);
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValueOnce([
      {
        id: "17171717-1717-4171-8171-171717171717",
        projectId: PROJECT_ID,
        evidenceType: "github_commit",
        evidenceStatus: "active",
        title: "fix: replace Groq SDK with native fetch for Vercel compatibility",
        summary: "Updated app/api/turn/route.ts to use native fetch for streaming.",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "BackpackerAI",
        branch: "main",
        sha: "abc1234",
        occurredAt: new Date("2026-05-30T09:00:00.000Z"),
        createdAt: new Date("2026-05-30T09:00:00.000Z"),
        mappedUser: null,
        actorGithubLogin: "karthik"
      },
      {
        id: "18181818-1818-4181-8181-181818181818",
        projectId: PROJECT_ID,
        evidenceType: "github_branch",
        evidenceStatus: "active",
        title: "Branch main",
        summary: "Default branch main points at abc1234.",
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "BackpackerAI",
        branch: "main",
        sha: "abc1234",
        occurredAt: new Date("2026-05-30T09:05:00.000Z"),
        createdAt: new Date("2026-05-30T09:05:00.000Z"),
        mappedUser: null,
        actorGithubLogin: "karthik"
      }
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Using the PRD and GitHub repo evidence, summarize BackpackerAI.",
      selectedSources: ["all"],
      maxEvidence: 20,
      includeArtifacts: false
    });

    expect(result.citations.map((citation) => citation.sourceType)).toEqual(expect.arrayContaining(["document", "github_evidence"]));
    expect(result.citations.filter((citation) => citation.sourceType === "socrates_message")).toHaveLength(0);
    expect(result.retrievalSummary.sourceCounts.github).toBe(2);
  });

  it("includes a reloadable prior-conversation target only for an explicit history question", async () => {
    const { service, prisma } = makeService();
    prisma.socratesMessage.findMany.mockResolvedValueOnce([{
      id: "15151515-1515-4151-8151-151515151515",
      role: "user",
      content: "What did we decide about the auth rollout?",
      createdAt: new Date("2026-05-30T11:00:00.000Z"),
      session: { id: SESSION_ID, user: { id: USER_ID, displayName: "Karthik", email: "k@example.com" } }
    }]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What did you say previously about the auth rollout?",
      includeArtifacts: false
    });

    expect(result.citations).toContainEqual(expect.objectContaining({ sourceType: "socrates_message" }));
    expect(prisma.socratesMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { session: { projectId: PROJECT_ID, userId: USER_ID }, role: "user" }
    }));
    expect(result.open_targets).toContainEqual(expect.objectContaining({
      targetType: "socrates_message",
      targetRef: expect.objectContaining({ sessionId: SESSION_ID, messageId: "15151515-1515-4151-8151-151515151515" })
    }));
  });

  it("scopes a broad communication summary to the provider the user named", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack", "clickup"] as any
    });
    const communicationRow = (provider: "slack" | "clickup", suffix: string) => ({
      id: `${suffix}${suffix}${suffix}${suffix}${suffix}${suffix}${suffix}${suffix}-${suffix}${suffix}${suffix}${suffix}-4${suffix}${suffix}${suffix}-${suffix}${suffix}${suffix}${suffix}-${suffix.repeat(12)}`,
      provider,
      messageId: provider === "clickup" ? "19191919-1919-4191-8191-191919191919" : "20202020-2020-4202-8202-202020202020",
      threadId: provider === "clickup" ? "21212121-2121-4212-8212-212121212121" : "22222222-2222-4222-8222-222222222223",
      connectorId: provider === "clickup" ? "23232323-2323-4232-8232-232323232323" : "24242424-2424-4242-8242-242424242424",
      content: provider === "clickup" ? "ClickUp launch checklist is ready for review." : "Slack contains an unrelated historical discussion.",
      lexicalContent: provider,
      createdAt: new Date("2026-05-30T09:00:00.000Z"),
      message: { provider, senderLabel: "Owner", sentAt: new Date("2026-05-30T09:00:00.000Z"), providerPermalink: null, isDeletedByProvider: false },
      thread: { subject: `${provider} launch`, rawMetadataJson: {} },
      connector: { provider, accountLabel: provider, configJson: {} }
    });
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([
      communicationRow("slack", "2"),
      communicationRow("clickup", "1")
    ]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize ClickUp",
      includeArtifacts: false
    });

    expect(result.citations.map((citation) => citation.label).join(" ")).toMatch(/ClickUp/i);
    expect(result.citations.map((citation) => citation.label).join(" ")).not.toMatch(/Slack/i);
    expect((result.sourceStates as Record<string, { state: string; count: number }>).clickup).toMatchObject({ state: "ready", count: 1 });
  });

  it("does not report Slack as disconnected when another provider matches a broad all-sources question", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack", "fireflies_ai"] as any
    });
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([{
      id: "31313131-3131-4313-8313-313131313131",
      provider: "fireflies_ai",
      messageId: "32323232-3232-4323-8323-323232323232",
      threadId: "33333333-3333-4333-8333-333333333334",
      connectorId: "34343434-3434-4343-8343-343434343435",
      content: "The launch review confirmed the authentication requirement for beta.",
      lexicalContent: "launch review confirmed authentication requirement beta",
      createdAt: new Date("2026-05-30T09:00:00.000Z"),
      message: { provider: "fireflies_ai", senderLabel: "Owner", sentAt: new Date("2026-05-30T09:00:00.000Z"), providerPermalink: null, isDeletedByProvider: false },
      thread: { subject: "Launch review", rawMetadataJson: {} },
      connector: { provider: "fireflies_ai", accountLabel: "Fireflies", configJson: {} }
    }]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Compare the PRD with communication launch requirements.",
      selectedSources: ["all"],
      includeArtifacts: false
    });

    expect(result.citations).toContainEqual(expect.objectContaining({ sourceType: "communication_message" }));
    expect(result.sourceStates.slack).toMatchObject({ state: "ready", count: 0 });
    expect(result.limitations.join(" ")).not.toMatch(/Slack.*(?:not connected|no indexed)/i);
  });

  it("reports no matching Slack evidence without guessing connector status", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack"] as any
    });
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What do Slack messages say about launch requirements?",
      selectedSources: ["slack"],
      includeArtifacts: false
    });

    expect(result.sourceStates.slack).toMatchObject({ state: "empty", count: 0 });
    expect(result.limitations).toContainEqual(expect.stringMatching(/No indexed Slack evidence matched this question/i));
    expect(result.limitations.join(" ")).not.toMatch(/Slack is not connected/i);
  });

  it("reports no matching GitHub evidence without guessing repository connection status", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What GitHub evidence supports the launch requirement?",
      selectedSources: ["github"],
      includeArtifacts: false
    });

    expect(result.sourceStates.github).toMatchObject({ state: "empty", count: 0 });
    expect(result.limitations).toContainEqual(expect.stringMatching(/No indexed GitHub evidence matched this question/i));
    expect(result.limitations.join(" ")).not.toMatch(/GitHub evidence is not connected/i);
  });

  it("abstains with provider-specific guidance instead of substituting another provider", async () => {
    const { service, prisma } = makeService({
      MVP_ENABLED_COMMUNICATION_PROVIDERS: ["slack", "clickup"] as any
    });
    prisma.communicationMessageChunk.findMany.mockResolvedValueOnce([{
      id: "25252525-2525-4252-8252-252525252525",
      provider: "slack",
      messageId: "26262626-2626-4262-8262-262626262626",
      threadId: "27272727-2727-4272-8272-272727272727",
      connectorId: "28282828-2828-4282-8282-282828282828",
      content: "Unrelated Slack evidence.", lexicalContent: "slack", createdAt: new Date(),
      message: { provider: "slack", senderLabel: "Owner", sentAt: new Date(), providerPermalink: null, isDeletedByProvider: false },
      thread: { subject: "Slack", rawMetadataJson: {} }, connector: { provider: "slack", accountLabel: "Slack", configJson: {} }
    }]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize ClickUp",
      includeArtifacts: false
    });

    expect(result.retrievalSummary.evidenceCount).toBe(0);
    expect(result.citations).toEqual([]);
    expect(result.answer_md).toMatch(/No indexed ClickUp evidence/i);
    expect(result.limitations).toContainEqual(expect.stringMatching(/ClickUp/));
    expect(result.limitations.join(" ")).not.toMatch(/Slack|GitHub/i);
    expect((result.sourceStates as Record<string, { state: string; count: number }>).clickup).toMatchObject({ state: "empty", count: 0 });
  });

  it("marks an unavailable normal-chat provider fallback as degraded with an explicit limitation", async () => {
    const { service } = makeService();

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "How do semaphores coordinate software threads?"
    });

    expect(result.modelMetadata).toMatchObject({ provider: "deterministic", degraded: true });
    expect(result.limitations).toContainEqual(expect.stringMatching(/fast chat model is unavailable/i));
  });

  it.each(["object", "streaming"])("preserves source identity, approval provenance and subset limits in the %s prompt path", async (path) => {
    const { service, generationProvider } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: routeAnswer, confidence: "medium", limitations: [], suggested_prompts: [] }
    );
    await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false,
      ...(path === "streaming" ? { onDelta: () => undefined } : {})
    });
    const call = (path === "streaming" ? generationProvider.streamText : generationProvider.generateObject).mock.calls[0]![0];
    for (const prompt of [call.systemPrompt, call.prompt]) {
      expect(prompt).toContain("title, sourceType and truthStatus metadata");
      expect(prompt).toContain("Never equate a user-mentioned absent or archived source with another retrieved source");
      expect(prompt).toContain("If a requested source appears only in the question, with no supplied item or attributed excerpt from that source, explicitly say it was not supplied; never merge it with another item using archived/other shorthand");
      expect(prompt).toContain("Do not claim the contents of an unretrieved source");
      expect(prompt).toContain("does not establish accepted Product Brain truth");
      expect(prompt).toContain("Retrieved evidence is a subset, not an exhaustive inventory");
      expect(prompt).toContain("overridden, superseded or archived unless supplied evidence explicitly establishes that status");
      expect(prompt).toContain('Avoid source-exclusivity phrases such as "the only other supplied document"');
      expect(prompt).toContain('Prefer "The PRD specifies CSV export"');
    }
    expect(call.prompt).toContain("title: Backend Contract - Backend API");
    expect(call.prompt).toContain("sourceType: document");
    expect(call.prompt).toContain("truthStatus: evidence");
    expect(call.prompt).toContain('"acceptedDecisionReferences":[]');
    expect(call.prompt).toContain('"completeProjectInventory":false');
  });

  it.each(["object", "streaming"])("keeps temporal safeguards without demanding irrelevant timestamp prose in the %s prompt path", async (path) => {
    const { service, generationProvider } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: routeAnswer, confidence: "medium", limitations: [], suggested_prompts: [] }
    );
    await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false,
      ...(path === "streaming" ? { onDelta: () => undefined } : {})
    });
    const call = (path === "streaming" ? generationProvider.streamText : generationProvider.generateObject).mock.calls[0]![0];
    for (const prompt of [call.systemPrompt, call.prompt]) {
      expect(prompt).toContain("For ordinary factual questions where timing is immaterial, do not print observation/request timestamps or add a temporal caveat");
      expect(prompt).toContain("A source title containing current does not by itself make the question temporal");
      expect(prompt).toContain("sourceType, truthStatus, observedAt and requestAt are internal reasoning metadata; describe source roles and acceptance status naturally, not as raw keys or enum values. Preserve exact timestamps when needed to explain a material temporal gap");
      expect(prompt).toMatch(/(?:Never invent or approximate|Do not estimate) an elapsed duration/);
    }
    expect(call.prompt).toContain("observedAt: 2026-05-28T10:00:00.000Z");
    expect(call.prompt).toMatch(/requestAt: \d{4}-\d{2}-\d{2}T/);
  });

  it("uses the offline preview for matching passages and decisions before unrequested directory and index entries", () => {
    const { service } = makeService();
    const doc = { evidenceId: "doc", title: "Orchid pilot - Page 1", sourceType: "document", text: "Pilot enrollment begins in March.",
      truthStatus: "evidence", citation: { label: "Orchid pilot" } };
    const team = { evidenceId: "member", title: "Noor", sourceType: "team_member", sourceSubType: "manager",
      truthStatus: "operational", text: "Noor is a manager and can approve truth changes." };
    const overview = { evidenceId: "overview", title: "Published current truth for Product Overview",
      sourceType: "live_doc_marker", sourceSubType: "published_refresh", truthStatus: "evidence",
      text: "Published current truth for Product Overview\nNew: Product Overview: Orchid pilot" };
    const schedule = { ...overview, evidenceId: "dates", title: "Schedule", text: "Enrollment was moved to April." };
    const pending = { evidenceId: "proposal", sourceType: "change_proposal", title: "Proposed exception",
      truthStatus: "pending", text: "The April change still needs review." };
    const evidence = [doc, team, overview, schedule, pending];
    const render = (question: string, rows = evidence) => (service as any).buildSocratesV1Answer({
      question, intent: "general_question", evidence: rows, sourceStates: { github: { state: "ready" } },
      artifact: null, refusedMutation: false
    });
    const answer = render("When does pilot enrollment begin?");
    expect(answer).toContain(doc.text);
    expect(answer).toContain(schedule.text);
    expect(answer).toContain(pending.text);
    expect(answer).toContain("pending");
    expect(answer).not.toContain(team.text);
    expect(answer).not.toContain(overview.text);
    const page = { ...overview, text: "Published current truth for Modules\nNew: - Page 1" };
    const scope = "When does pilot enrollment begin?";
    expect(render(scope, [doc, page])).not.toContain(page.text);
    expect(render(scope, [doc, { ...page, text: page.text + " is disputed" }])).toContain("is disputed");
    expect(render(scope, [doc, { ...page, text: page.text.replace("Page 1", "Page 8") }])).toContain("Page 8");
    expect(render("Who is the pilot manager?")).toContain(team.text);
    expect(render("Compare pilot enrollment and team access.")).toContain(team.text);
    expect(render("When does pilot enrollment begin?", [team, overview])).toContain(overview.text);
    expect(render("When does pilot enrollment begin?", [doc, { ...overview, text: "The pilot is on hold." }])).toContain("on hold");
    expect(evidence).toHaveLength(5);
  });

  it("labels offline excerpts as unconfirmed answers without discarding retrieved evidence", async () => {
    const { service } = makeService();
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false
    });
    expect(result.answer_md).toContain("I cannot confirm this answers your question");
    expect(result.answer_md).toContain("Backend Contract - Backend API");
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.retrievalSummary.evidenceCount).toBeGreaterThan(0);
    expect(result.modelMetadata.provider).toBe("deterministic");
  });

  it.each(["How do teams measure retention?", "What backend API routes are documented?"])(
    "does not replace an interrupted stream with a completed fallback for %s", async question => {
      const { service, generationProvider, tx } = makeService({ OPENAI_API_KEY: "fixture" });
      generationProvider.streamText.mockImplementationOnce(async ({ onDelta }) => {
        await onDelta("Example partial text.");
        throw new Error("fixture interrupted");
      });
      await expect(service.askV1ProjectMemory({
        projectId: PROJECT_ID, actorUserId: USER_ID, question, includeArtifacts: false,
        ...(question.startsWith("What") ? { selectedSources: ["documents" as const] } : {}),
        onDelta: () => undefined
      })).rejects.toThrow("fixture interrupted");
      expect(generationProvider.streamText).toHaveBeenCalledTimes(1);
      expect(tx.socratesMessage.update).not.toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ responseStatus: "completed" })
      }));
    }
  );

  it.each([true, false])("requires one reservation before an embedding (allowed=%s)", async allowed => {
    const checkDailyCosts = vi.fn(async (_inputs: { addCostUsd: number }[]) =>
      ({ allowed, code: "socrates_cost_budget_exceeded" }));
    const { service, embeddingProvider } = makeService({
      OPENAI_API_KEY: "fixture", SOCRATES_EMBEDDING_COST_PER_1M: 1, SOCRATES_MAX_DAILY_COST_PER_PROJECT: 1
    }, undefined, { checkDailyCosts });
    const usage = { embeddingCalls: 0, estimatedUsd: 0 };
    const attempt = (service as any).embedSocratesQuery(PROJECT_ID, USER_ID, "test", usage);
    if (allowed) {
      await expect(attempt).resolves.toHaveLength(1536);
      expect(checkDailyCosts.mock.invocationCallOrder[0]).toBeLessThan(embeddingProvider.embedText.mock.invocationCallOrder[0]);
    } else {
      await expect(attempt).rejects.toMatchObject({ code: "socrates_cost_budget_exceeded" });
    }
    expect(checkDailyCosts).toHaveBeenCalledTimes(1);
    expect(checkDailyCosts.mock.calls[0][0].map(item => item.addCostUsd)).toEqual([0.000001, 0.000001]);
    expect(embeddingProvider.embedText).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(usage).toEqual({ embeddingCalls: allowed ? 1 : 0, estimatedUsd: allowed ? 0.000001 : 0 });
  });

  it("charges the routed fast tier for an interactive high quality request", async () => {
    const { service, generationProvider } = makeService({
      OPENAI_API_KEY: "fixture", SOCRATES_MODEL_STRATEGY: "high_quality",
      SOCRATES_ROUTER_MODEL: "mock", SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: 0
    }, { answer_md: routeAnswer, confidence: "high", limitations: [], suggested_prompts: [] });
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false,
      onDelta: () => undefined
    });
    expect(generationProvider.streamText).toHaveBeenCalledWith(expect.objectContaining({ model: "mock" }));
    expect(result.costEstimate.estimatedUsd).toBeGreaterThan(0);
  });

  it("does not dispatch unpriced hosted generation", async () => {
    const { service, generationProvider } = makeService({
      OPENAI_API_KEY: "fixture",
      SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: 0,
      SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: 0,
      SOCRATES_MAX_DAILY_COST_PER_PROJECT: 1
    });
    await expect(service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false
    })).rejects.toMatchObject({ code: "ai_pricing_unconfigured" });
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
  });

  it.each(["throw", "fallback"])("retains one attempted generation with unknown billing on %s", async mode => {
    const { service, generationProvider } = makeService({ OPENAI_API_KEY: "fixture" });
    generationProvider.generateObject.mockImplementationOnce(async ({ fallback }) => {
      if (mode === "throw") throw new Error("fixture transport failed");
      return fallback();
    });
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false
    });
    expect(generationProvider.generateObject).toHaveBeenCalledTimes(1);
    expect(result.costEstimate).toMatchObject({ estimatedUsd: null, modelCalls: 1 });
    expect(result.modelMetadata.degraded).toBe(true);
  });

  it("uses AI synthesis for Socrates v1 when OpenAI is configured while keeping deterministic citations", async () => {
    const { service, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini",
        SOCRATES_GENERATION_TIMEOUT_MS: 120000,
        SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M: 1,
        SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M: 1
      },
      {
        answer_md: routeAnswer,
        confidence: "high",
        limitations: ["No live pilot analytics were supplied."],
        suggested_prompts: ["What gaps exist between the PRD and implementation?"]
      }
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is this project and what evidence supports it?",
      selectedSources: ["documents"],
      includeArtifacts: true
    });

    expect(generationProvider.generateObject).toHaveBeenCalledWith(expect.objectContaining({
      task: "socrates_v1_answer",
      model: "gpt-5.4-mini",
      timeoutMs: 45000,
      prompt: expect.stringContaining("Backend Contract")
    }));
    const prompt = String(generationProvider.generateObject.mock.calls[0]?.[0]?.prompt);
    expect(prompt).toContain("observedAt: 2026-05-28T10:00:00.000Z");
    expect(prompt).toContain("distinguish historical evidence from verified current state");
    expect(prompt).toMatch(/requestAt: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(prompt).toContain("Do not estimate an elapsed duration");
    expect(result.answer_md).toBe(routeAnswer);
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.costEstimate.modelCalls).toBe(1);
    expect(result.modelMetadata).toMatchObject({
      provider: "openai",
      model: "gpt-5.4-mini",
      degraded: false
    });
  });

  it.each(["object", "streaming"])("preserves all eight explicit citation identities through %s completion and persisted history", async (path) => {
    const answer = "The selected document sources are [E8][E2][E1][E3][E4][E5][E6][E7].";
    const { service, prisma, generationProvider, tx } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MAX_EVIDENCE_ITEMS: 10, SOCRATES_MAX_CITATIONS: 6, SOCRATES_MAX_OPEN_TARGETS: 6 },
      { answer_md: answer, confidence: "medium", limitations: [], suggested_prompts: [] }
    );
    const log = vi.fn();
    Object.assign(service, { logger: { info: log } });
    const base = (await prisma.documentChunk.findMany())[0];
    const id = (prefix: number, index: number) => `${prefix}0000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    prisma.documentChunk.findMany.mockResolvedValue(Array.from({ length: 8 }, (_, index) => ({
      ...base, id: id(1, index), documentVersionId: id(2, index),
      content: `The backend contract source ${index + 1} documents an authenticated API route. ` +
        "Retries are bounded by the client backoff policy and the signed request lifetime. ".repeat(4) +
        "A revoked token always terminates this request.",
      lexicalContent: `backend contract source ${index + 1} authenticated api route`,
      section: { ...base.section, id: id(4, index) },
      documentVersion: { ...base.documentVersion, id: id(2, index),
        document: { ...base.documentVersion.document, id: id(3, index), currentVersionId: id(2, index), title: `Backend Contract ${index + 1}` } }
    })));
    const deltas: string[] = [];
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID, question: "Summarize the backend contract evidence.",
      selectedSources: ["documents"], includeArtifacts: false,
      ...(path === "streaming" ? { onDelta: (delta: string) => { deltas.push(delta); } } : {})
    });
    const call = (path === "streaming" ? generationProvider.streamText : generationProvider.generateObject).mock.calls[0]![0];
    expect(call.prompt).toContain("### Evidence E8");
    const timing = log.mock.calls.find(([, event]) => event === "socrates v1 answer performance")?.[0];
    expect(timing.totalAnswerMs).toBeGreaterThanOrEqual(timing.retrievalMs);
    expect(timing.totalAnswerMs).toBeLessThan(60_000);
    expect(result.answer_md).toBe(answer);
    if (path === "streaming") expect(deltas.join("")).toBe(answer);
    expect(result.citations.map((row) => row.evidenceNumber)).toEqual([8, 2, 1, 3, 4, 5, 6, 7]);
    expect(result.citations.every((row) => row.sourceType === "document")).toBe(true);
    expect(result.open_targets).toHaveLength(8);
    for (const citation of result.citations) {
      expect(citation.refId).toBe(id(1, citation.evidenceNumber! - 1));
      expect(citation.excerpt.length).toBeGreaterThan(220);
      expect(call.prompt).toContain(`excerpt: ${citation.excerpt}`);
      const target = result.open_targets.find((item) => item.id === citation.openTargetId);
      expect(target && "documentId" in target.targetRef ? target.targetRef.documentId : undefined).toBe(id(3, citation.evidenceNumber! - 1));
    }
    const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
    expect(stored.content).toBe(answer);
    expect(stored.answerPayloadJson.citations).toEqual(result.citations);
    expect(stored.answerPayloadJson.open_targets).toEqual(result.open_targets);
    expect((tx.socratesCitation.createMany as any).mock.calls[0][0].data).toHaveLength(8);
    expect((tx.socratesOpenTarget.createMany as any).mock.calls[0][0].data).toHaveLength(8);
    prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, projectId: PROJECT_ID, userId: USER_ID });
    prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
    const history = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
    const { __lineage, ...publicAnswer } = stored.answerPayloadJson;
    expect(__lineage.refs.filter((row: any) => row.kind === "document_chunk")).toHaveLength(8);
    expect(history[0]?.answerPayloadJson).toEqual(publicAnswer);
    expect(history[0]?.answerPayloadJson).not.toHaveProperty("__lineage");
  });

  it("falls back to grounded evidence when the model cites beyond the prompt", async () => {
    const { service, prisma } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MAX_EVIDENCE_ITEMS: 25,
        SOCRATES_MAX_CITATIONS: 25
      },
      {
        answer_md: "This unsupported claim cites evidence that was never shown to the model. [E11]",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValueOnce(
      Array.from({ length: 12 }, (_, index) => ({
        id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        projectId: PROJECT_ID,
        evidenceType: "github_commit",
        evidenceStatus: "active",
        title: `launch evidence ${index + 1}`,
        summary: `Verified launch implementation evidence item ${index + 1}.`,
        repositoryOwner: "KarthikRamesh9149",
        repositoryName: "orchestrav2",
        sha: String(index + 1).padStart(40, "0"),
        occurredAt: new Date(Date.UTC(2026, 7, 23, 12, index)),
        createdAt: new Date(Date.UTC(2026, 7, 23, 12, index)),
        mappedUser: null,
        actorGithubLogin: "karthik"
      }))
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize the GitHub launch evidence.",
      selectedSources: ["github"],
      maxEvidence: 25,
      includeArtifacts: false,
      includeHistory: false
    });

    expect(result.answer_md).not.toContain("[E11]");
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.open_targets.length).toBeGreaterThan(0);
    expect(result.limitations).toContainEqual(expect.stringMatching(/failed evidence-marker validation/i));
    expect(result.modelMetadata.degraded).toBe(true);
  });

  it.each(["100", "0", "9".repeat(400)])("rejects invalid evidence marker E%s even alongside a valid marker", async (marker) => {
    const { service } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: `Supported statement [E1]. Fabricated statement [E${marker}].`, confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "What backend API routes are documented?", selectedSources: ["documents"], includeArtifacts: false
    });
    expect(result.answer_md).not.toContain("Fabricated statement");
    expect(result.answer_md).not.toContain(`[E${marker}]`);
    expect(result.modelMetadata.degraded).toBe(true);
    expect(result.limitations).toContainEqual(expect.stringMatching(/failed evidence-marker validation/i));
  });

  it.each(["object", "streaming"])("keeps grounded quantities in an operational answer with a today deadline (%s)", async path => {
    const answer = "Tell sales that the earlier request for 480 seats was not approved. The recorded approval is for the 180-seat pilot only. [E1]";
    const { service, prisma } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MODEL: "gpt-5.4-mini" },
      { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const [row] = await prisma.documentChunk.findMany();
    prisma.documentChunk.findMany.mockResolvedValue([{ ...row,
      content: "Helix requested 480 seats and was not approved. Sales recorded approval for a 180-seat pilot only.",
      lexicalContent: "Helix sales 480 seats not approved 180 seat pilot approval"
    }]);
    const deltas: string[] = [];
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "A teammate says Helix has approval for 480 production seats. What should I tell sales today?",
      selectedSources: ["documents"],
      ...(path === "streaming" ? { onDelta: (value: string) => { deltas.push(value); } } : {}),
      includeArtifacts: false
    });
    expect(result.answer_md).toBe(answer);
    expect(result.modelMetadata.degraded).toBe(false);
    if (path === "streaming") expect(deltas).toEqual([answer]);
  });

  it.each(["object", "streaming"])("does not use the premise or an unrelated API contract as approval evidence (%s)", async path => {
    const answer = "Tell sales that the earlier request for 480 seats was not approved. The recorded approval is for the 180-seat pilot only. [E1]";
    const { service, tx } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MODEL: "gpt-5.4-mini" },
      { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const deltas: string[] = [];
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID,
      question: "A teammate says Helix has approval for 480 production seats. What should I tell sales today?",
      selectedSources: ["documents"], includeArtifacts: false,
      ...(path === "streaming" ? { onDelta: (value: string) => { deltas.push(value); } } : {})
    });
    expect(result.modelMetadata.degraded).toBe(true);
    expect(result.answer_md).toMatch(/could not verify the generated answer/);
    expect(result.answer_md).not.toMatch(/480|180/);
    expect(result.limitations).toContainEqual(expect.stringMatching(/did not verify/i));
    expect(tx.socratesMessage.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: result.answer_md, responseStatus: "completed" })
    }));
    if (path === "streaming") expect(deltas.join("")).toBe(result.answer_md);
  });

  it.each(["Wrong source [E12].", "The change was approved [E1].", "It shipped today [E1].",
    "BackpackerAI is a travel assistant. The PRD describes product intent [E1], and GitHub evidence shows the current API and frontend implementation.",
    "The first provider tokens arrive before this grounded answer completes [E1].",
    "Proceed with a controlled pilot, with the cited launch gaps tracked explicitly [E1].",
    "Ship a controlled pilot after the cited launch gaps are tracked [E1].",
    "The backend contract documents the API routes. [E1]",
    "The project is a grounded BackpackerAI travel assistant summary synthesized from the PRD and repo evidence [E1].",
    "The audit was 4 hours earlier [E1].", "No citation and a promise to proceed."])(
    "withholds unsafe provider deltas before display and before saving %s", async answer => {
      const { service, tx } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
        { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] });
      const deltas: string[] = [];
      const result = await service.askV1ProjectMemory({
        projectId: PROJECT_ID, actorUserId: USER_ID, selectedSources: ["documents"],
        question: "What is the latest status in the backend contract?", includeArtifacts: false,
        onDelta: value => { deltas.push(value); }
      });
      expect(result.modelMetadata.degraded).toBe(true);
      expect(deltas.join("")).toBe(result.answer_md);
      expect(result.answer_md).not.toContain(answer);
      expect(tx.socratesMessage.update).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ content: result.answer_md, responseStatus: "completed" })
      }));
  });

  it("rejects invented elapsed-time arithmetic in current-state answers", async () => {
    const { service } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MODEL: "gpt-5.4-mini" },
      {
        answer_md: "The audit was earlier than requestAt by 0h07m32.540s. [E1]",
        confidence: "high",
        limitations: [],
        suggested_prompts: []
      }
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "What is the latest current state?",
      selectedSources: ["documents"],
      includeArtifacts: false
    });

    expect(result.answer_md).toContain("## Latest timestamped evidence");
    expect(result.answer_md).toContain("2026-05-28T10:00:00.000Z");
    expect(result.answer_md).toContain("No elapsed duration is inferred");
    expect(result.answer_md).not.toContain("0h07m32.540s");
    expect(result.citations.map((citation) => citation.label)).toEqual(["Backend Contract - Backend API"]);
    expect(result.limitations).toContainEqual(expect.stringMatching(/unverified elapsed duration/i));
    expect(result.modelMetadata.degraded).toBe(true);
  });

  it("[FIX-13] forwards provider token deltas before persisting the completed v1 answer", async () => {
    const answer = "## Evidence\n\n" + routeAnswer + "\n\nThe source says token expiry ends the session [E1].";
    const { service, generationProvider, prisma } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key", SOCRATES_MODEL: "gpt-5.4-mini" },
      { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] }
    );
    const deltas: string[] = [];
    const created = vi.fn();
    const [row] = await prisma.documentChunk.findMany();
    prisma.documentChunk.findMany.mockResolvedValue([{ ...row, content: row.content + " Token expiry ends the session." }]);

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize the backend contract from project evidence.",
      selectedSources: ["documents"],
      includeArtifacts: false,
      onMessageCreated: created,
      onDelta: (delta) => { deltas.push(delta); }
    });

    expect(created).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID,
      userMessageId: USER_MESSAGE_ID,
      assistantMessageId: ASSISTANT_MESSAGE_ID,
      createdAt: expect.any(String)
    }));
    expect(generationProvider.streamText).toHaveBeenCalledTimes(1);
    expect(generationProvider.streamText).toHaveBeenCalledWith(expect.objectContaining({
      model: "mock-router",
      maxOutputTokens: 600,
      timeoutMs: 8000
    }));
    const streamedPrompt = generationProvider.streamText.mock.calls[0]?.[0]?.prompt as string;
    expect(streamedPrompt.length).toBeLessThan(8_000);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe(answer);
    expect(result.answer_md).toBe(answer);
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it("[FIX-36] keeps multi-source readiness chat on the bounded low-latency router", async () => {
    const answer = routeAnswer + " Readiness is not established by these excerpts.";
    const { service, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini",
        SOCRATES_ROUTER_MODEL: "gpt-5.4-nano",
        SOCRATES_GENERATION_TIMEOUT_MS: 30_000,
      },
      { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] }
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Using every source, give me a production-readiness verdict.",
      includeArtifacts: false,
      onDelta: () => undefined,
    });

    expect(generationProvider.streamText).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-5.4-nano",
      maxOutputTokens: 900,
      timeoutMs: 12000,
    }));
    expect(result.answer_md).toBe(answer);
    expect(result.modelMetadata).toMatchObject({ model: "gpt-5.4-nano", degraded: false });
  });

  it("[FIX-36] does not block token streaming on slow partial database saves", async () => {
    const answer = "Slack discussion says the API map should cite real routes and avoid fabricated demo data [E1].";
    const { service, prisma } = makeService(
      { OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: answer, confidence: "high", limitations: [], suggested_prompts: [] }
    );
    let releasePartial!: () => void;
    const slowPartial = new Promise<void>((resolve) => { releasePartial = resolve; });
    prisma.socratesMessage.updateMany.mockImplementationOnce(async () => {
      await slowPartial;
      return { count: 1 };
    });
    let streamBody = "";
    const reply = {
      raw: {
        destroyed: false,
        writableEnded: false,
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => { streamBody += chunk; return true; }),
        end: vi.fn(),
      },
    };

    const request = service.streamV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Using project evidence, should we run a controlled pilot?",
      includeArtifacts: false,
    }, reply as any);

    await vi.waitFor(() => expect(streamBody).toContain("event: done"));
    expect(streamBody).toContain(answer);
    releasePartial();
    await request;
  });

  it.each([
    [new Error("private-fixture-query", { cause: new Error("private-fixture-path") }), "generation_failed", undefined],
    [new AppError(503, "private-fixture-message", "private-fixture-code"), "generation_failed", 503],
    [new AppError(409, "private-fixture-detail", "source_access_changed"), "source_access_changed", 409],
    [Object.assign(new Error("private-fixture-cancel"), { name: "AbortError" }), "generation_cancelled", undefined],
  ] as const)("keeps stream diagnostics private and preserves a safe classification for %s", async (error, code, status) => {
    const { service } = makeService();
    vi.spyOn(service, "askV1ProjectMemory").mockRejectedValueOnce(error);
    const write = vi.fn();
    const end = vi.fn();
    await service.streamV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID, question: "Project status?", includeArtifacts: false
    }, { raw: { writeHead: vi.fn(), write, end } } as any);
    const bytes = write.mock.calls.flat().join("");
    expect(bytes).not.toContain("private-fixture");
    expect(bytes).toContain("event: error");
    const event = JSON.parse(bytes.split("data: ")[1]!);
    expect(event.code).toBe(code);
    expect(event.status).toBe(status);
    expect(end).toHaveBeenCalledOnce();
  });

  it("coalesces and briefly caches prewarmed multi-source evidence without a model call", async () => {
    const { service, prisma, generationProvider, projectService } = makeService();

    const [first, concurrent] = await Promise.all([
      service.prewarmV1ProjectMemory(PROJECT_ID, USER_ID, "manager"),
      service.prewarmV1ProjectMemory(PROJECT_ID, USER_ID, "manager")
    ]);
    const second = await service.prewarmV1ProjectMemory(PROJECT_ID, USER_ID, "manager");

    expect(first.warmed).toBe(true);
    expect(concurrent.warmed).toBe(true);
    expect(second.expiresInMs).toBe(60_000);
    expect(prisma.documentChunk.findMany.mock.calls.filter(([args]: any) => args.include)).toHaveLength(1);
    expect(prisma.documentChunk.findMany.mock.calls.filter(([args]: any) => args.select)).toHaveLength(3);
    expect(prisma.communicationMessageChunk.findMany).not.toHaveBeenCalled();
    expect(prisma.gitHubEngineeringEvidence.findMany).not.toHaveBeenCalled();
    expect(prisma.specChangeProposal.findMany).not.toHaveBeenCalled();
    expect(prisma.liveDocSectionRevision.findMany).not.toHaveBeenCalled();
    expect(generationProvider.streamText).not.toHaveBeenCalled();
    expect(generationProvider.generateObject).not.toHaveBeenCalled();
    expect(projectService.ensureProjectMemberCanUseSocrates).not.toHaveBeenCalled();
  });

  it.each([
    { limitations: ["Orchestra approved Jade deployment for 900 seats."],
      suggested_prompts: ["When did the approved 900-seat Jade rollout start?"] },
    { caveats: ["Jade uses SQLite. [E1]", "No production analytics were supplied.\nJade has launched."],
      followups: ["Which pilot-readiness gaps matter most? Jade was approved.", "Which Jade approval gaps matter most?"] }
  ])("keeps unsupported model metadata out of the response, storage and reload", async auxiliary => {
    const body = routeAnswer;
    const { service, prisma, tx } = makeService({ OPENAI_API_KEY: "sk-test-openai-key" },
      { answer_md: body, confidence: "medium", ...auxiliary });
    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID, actorUserId: USER_ID, question: "What backend API routes are documented?",
      selectedSources: ["documents"], includeArtifacts: false
    });
    expect(result.answer_md).toBe(body);
    expect(result.citations[0].evidenceNumber).toBe(1);
    expect(result.modelMetadata.degraded).toBe(false);
    const stored = (tx.socratesMessage.update as any).mock.calls[0][0].data;
    prisma.socratesSession.findFirst.mockResolvedValue({ id: SESSION_ID, projectId: PROJECT_ID, userId: USER_ID });
    prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...stored }]);
    const history = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
    expect(history[0]?.content).toBe(body);
    for (const value of [result, stored, history]) expect(JSON.stringify(value)).not.toMatch(/Jade|900 seats|SQLite/i);
    const legacy = structuredClone(stored);
    delete legacy.answerPayloadJson.modelMetadata.guidanceVersion;
    legacy.answerPayloadJson.limitations = ["Jade deployment approved."];
    legacy.answerPayloadJson.suggested_prompts = ["Why was Jade approved?"];
    prisma.socratesMessage.findMany.mockResolvedValue([{ id: ASSISTANT_MESSAGE_ID, role: "assistant", ...legacy }]);
    const previous = await service.getHistory(PROJECT_ID, SESSION_ID, USER_ID, true);
    expect(previous[0]?.content).toBe(body);
    expect(previous[0]?.answerPayloadJson).toMatchObject({ limitations: [], suggested_prompts: [] });
    expect(JSON.stringify(previous)).not.toContain("Jade");
  });

  it("accepts common OpenAI JSON key variants without degrading to evidence snippets", async () => {
    const { service, generationProvider } = makeService(
      {
        OPENAI_API_KEY: "sk-test-openai-key",
        SOCRATES_MODEL: "gpt-5.4-mini"
      },
      {
        answer: routeAnswer,
        confidence: 0.92,
        caveats: "No production analytics were supplied.",
        followups: ["Which pilot-readiness gaps matter most?"],
        extra_model_note: "ignored"
      }
    );

    const result = await service.askV1ProjectMemory({
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      question: "Summarize BackpackerAI from PRD and GitHub",
      selectedSources: ["documents"],
      includeArtifacts: true
    });

    expect(generationProvider.generateObject).toHaveBeenCalledWith(expect.objectContaining({
      task: "socrates_v1_answer"
    }));
    expect(result.answer_md).toBe(routeAnswer);
    expect(result.answer_md).not.toMatch(/^Based on the current project evidence/i);
    expect(result.confidence).toBe("high");
    expect(result.limitations).toEqual(["No production analytics were supplied."]);
    expect(result.suggested_prompts).toEqual(["Which pilot-readiness gaps matter most?"]);
    expect(result.modelMetadata.degraded).toBe(false);
  });
});

describe("Socrates communication revisions", () => {
  it.each([null, {sourceBodyHash: "old"}])("uses only the authorized current body when a chunk has a stale pin %j", async metadataJson => {
    const {service, prisma} = makeService();
    const provider = "slack", connectorId = "connector", threadId = "thread";
    const thread = {projectId: PROJECT_ID, provider, connectorId, subject: "Inbox"};
    const connector = {projectId: PROJECT_ID, provider, status: "connected", accountLabel: "Workspace",
      credentialsRef: null, configJson: {desktop: true, channelIds: ["C1"]}};
    const message = {
      id: "revision-message", bodyText: "Marigold replacement", bodyHash: "current", providerMessageId: "C1:1",
      isDeletedByProvider: false, projectId: PROJECT_ID, senderLabel: "Test", sentAt: new Date(),
      provider, threadId, connectorId, connector, thread
    };
    (prisma.communicationMessageChunk.findMany as any).mockResolvedValue([{
      id: "stale-chunk", provider, messageId: message.id, connectorId, threadId, message, thread, connector,
      content: "Marigold withdrawn wording", lexicalContent: "Marigold withdrawn wording", metadataJson
    }]);
    prisma.communicationMessage.findMany.mockResolvedValue([message]);
    const read = () => (service as any).findSocratesV1CommunicationEvidence(PROJECT_ID, "Marigold", new Set([provider]));
    const current = await read();
    expect(current).toHaveLength(1);
    const card = (service as any).socratesV1FromCommunicationChunk(current[0]);
    expect(card).toMatchObject({hash: "current", text: message.bodyText});
    expect(card.openTarget.targetRef).not.toHaveProperty("highlightChunkId");
    expect(JSON.stringify(card)).not.toContain("withdrawn wording");
    connector.configJson.channelIds = [];
    expect(await read()).toEqual([]);
  });
});
