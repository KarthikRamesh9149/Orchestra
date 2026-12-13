import { canReadCommunicationMessage, readableCommunicationSelect, readableCommunicationWhere } from "../../lib/retrieval/source-access.js";
import type { CommunicationMessage, CommunicationThread, Prisma, PrismaClient } from "@prisma/client";
import {
  authorizeProjectLineage, sealProjectLineage, unavailableEvidence, type LineageRef
} from "../../lib/retrieval/lineage.js";
import { stableBodyHash } from "../../lib/communications/idempotency.js";

type CandidateSection = {
  id: string;
  label: string;
  excerpt: string;
};

type CandidateBrainNode = {
  id: string;
  title: string;
  summary: string;
};

// Keep connection state, raw metadata and unfiltered nested rows outside
// classifier contexts, including for callers other than the prompt builder.
function classifierMessage(row: CommunicationMessage) {
  const { id, senderLabel, sentAt, bodyText, bodyHash, connectorId, threadId, provider } = row;
  return { id, senderLabel, sentAt, bodyText, bodyHash, connectorId, threadId, provider };
}

function classifierThread(row: CommunicationThread) {
  const { id, connectorId, provider, subject } = row;
  return { id, connectorId, provider, subject };
}

function tokenize(value: string) {
  return Array.from(
    new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 4)
        .slice(0, 12)
    )
  );
}

function buildContainsFilters(tokens: string[], field: string) {
  return tokens.map((token) => ({
    [field]: {
      contains: token,
      mode: "insensitive" as const
    }
  }));
}

export class ImpactResolverService {
  constructor(private readonly prisma: PrismaClient) {}

  async buildMessageContext(projectId: string, messageId: string) {
    return this.prisma.$transaction(db => this.readMessageContext(db, projectId, messageId), { isolationLevel: "RepeatableRead" });
  }

  private async readMessageContext(db: Prisma.TransactionClient, projectId: string, messageId: string) {
    const message = await db.communicationMessage.findFirstOrThrow({
      where: { ...readableCommunicationWhere(projectId), id: messageId },
      include: {
        connector: readableCommunicationSelect.connector,
        thread: {
          include: {
            messages: {
              where: readableCommunicationWhere(projectId),
              include: { connector: readableCommunicationSelect.connector, thread: readableCommunicationSelect.thread },
              orderBy: { sentAt: "desc" },
              take: 5
            }
          }
        }
      }
    });

    if (!canReadCommunicationMessage(message)) throw unavailableEvidence();
    const threadMessages = message.thread.messages.filter(canReadCommunicationMessage).sort((left, right) => left.sentAt.getTime() - right.sentAt.getTime());
    const threadStateHash = stableBodyHash(
      threadMessages.map((item) => `${item.id}:${item.bodyHash}`).join("|"),
      message.thread.subject ?? null
    );
    const baseText = [message.thread.subject ?? "", ...threadMessages.map((item) => item.bodyText)].join("\n");
    const tokens = tokenize(baseText);
    const related = await this.loadProjectContext(db, projectId, tokens, message.thread.id, [message, ...threadMessages]);

    return {
      target: classifierMessage(message),
      thread: classifierThread(message.thread),
      threadMessages: threadMessages.map(classifierMessage),
      threadStateHash,
      ...related
    };
  }

  async buildThreadContext(projectId: string, threadId: string) {
    return this.prisma.$transaction(db => this.readThreadContext(db, projectId, threadId), { isolationLevel: "RepeatableRead" });
  }

  private async readThreadContext(db: Prisma.TransactionClient, projectId: string, threadId: string) {
    const thread = await db.communicationThread.findFirstOrThrow({
      where: { id: threadId, projectId },
      include: {
        messages: {
          where: readableCommunicationWhere(projectId),
          include: { connector: readableCommunicationSelect.connector, thread: readableCommunicationSelect.thread },
          orderBy: { sentAt: "desc" },
          take: 8
        }
      }
    });

    const orderedMessages = thread.messages.filter(canReadCommunicationMessage).sort((left, right) => left.sentAt.getTime() - right.sentAt.getTime());
    const baseText = [thread.subject ?? "", ...orderedMessages.map((item) => item.bodyText)].join("\n");
    const tokens = tokenize(baseText);
    const related = await this.loadProjectContext(db, projectId, tokens, thread.id, orderedMessages);
    const threadStateHash = stableBodyHash(
      orderedMessages.map((item) => `${item.id}:${item.bodyHash}`).join("|"),
      thread.subject ?? null
    );

    return {
      thread: classifierThread(thread),
      threadMessages: orderedMessages.map(classifierMessage),
      threadStateHash,
      ...related
    };
  }

  private async loadProjectContext(db: Prisma.TransactionClient, projectId: string, tokens: string[], threadId: string,
    messages: { id: string; bodyHash: string; threadId: string }[]) {
    if (!messages.length || messages.some(row => row.threadId !== threadId)) throw unavailableEvidence();
    const acceptedProductBrain = await db.artifactVersion.findFirst({
      where: {
        projectId,
        artifactType: "product_brain",
        status: "accepted"
      },
      orderBy: [{ acceptedAt: "desc" }, { createdAt: "desc" }]
    });

    const [candidateSections, candidateBrainNodes, acceptedChanges, acceptedDecisions, unresolvedProposals] =
      await Promise.all([
        this.loadCandidateSections(db, projectId, tokens),
        this.loadCandidateBrainNodes(db, projectId, tokens),
        db.specChangeProposal.findMany({
          where: {
            projectId,
            status: "accepted", acceptedAt: { not: null }, acceptedBy: { not: null },
            ...(tokens.length > 0
              ? {
                  OR: [
                    ...buildContainsFilters(tokens, "title"),
                    ...buildContainsFilters(tokens, "summary")
                  ]
                }
              : {})
          },
          orderBy: { acceptedAt: "desc" },
          take: 5,
          select: { id: true, title: true, summary: true }
        }),
        db.decisionRecord.findMany({
          where: {
            projectId,
            status: "accepted", acceptedAt: { not: null }, acceptedBy: { not: null },
            ...(tokens.length > 0
              ? {
                  OR: [
                    ...buildContainsFilters(tokens, "title"),
                    ...buildContainsFilters(tokens, "statement")
                  ]
                }
              : {})
          },
          orderBy: { acceptedAt: "desc" },
          take: 5,
          select: { id: true, title: true, statement: true }
        }),
        db.specChangeProposal.findMany({
          where: {
            projectId,
            status: "needs_review",
            ...(tokens.length > 0
              ? {
                  OR: [
                    ...buildContainsFilters(tokens, "title"),
                    ...buildContainsFilters(tokens, "summary")
                  ]
                }
              : {})
          },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { id: true, title: true, summary: true }
        })
      ]);

    // Classifications are shared. Filter private or withdrawn context before
    // constructing the prompt and seal every input, including uncited rows.
    const refs: LineageRef[] = [
      { kind: "thread_subject", id: threadId },
      ...messages.map(row => ({ kind: "message", id: row.id, hash: row.bodyHash }))
    ];
    async function permitted<T extends { id: string }>(kind: string, rows: T[]) {
      const groups = rows.map(({ id }) => [{ kind, id }]);
      const grants = await authorizeProjectLineage(db, projectId, groups);
      const visible = rows.filter((_, i) => grants[i]);
      refs.push(...visible.map(({ id }) => ({ kind, id })));
      return visible;
    }
    const [[brain], sections, nodes, changes, decisions, pending] = await Promise.all([
      permitted("artifact", acceptedProductBrain ? [acceptedProductBrain] : []),
      permitted("document_section", candidateSections),
      permitted("brain_node", candidateBrainNodes),
      permitted("change_proposal", acceptedChanges),
      permitted("decision_record", acceptedDecisions),
      permitted("change_proposal", unresolvedProposals)
    ]);
    return {
      lineage: await sealProjectLineage(db, projectId, refs),
      acceptedProductBrainSummary: this.summarizeProductBrain(brain?.payloadJson ?? null),
      candidateSections: sections,
      candidateBrainNodes: nodes,
      acceptedChanges: changes,
      acceptedDecisions: decisions,
      unresolvedProposals: pending
    };
  }

  private async loadCandidateSections(db: Prisma.TransactionClient, projectId: string, tokens: string[]): Promise<CandidateSection[]> {
    const sections = await db.documentSection.findMany({
      where: {
        projectId,
        ...(tokens.length > 0
          ? {
              OR: buildContainsFilters(tokens, "normalizedText")
            }
          : {})
      },
      include: {
        documentVersion: {
          select: {
            parseRevision: true,
            document: { select: { title: true } }
          }
        }
      },
      orderBy: { createdAt: "desc" },
      take: 8
    });

    return sections
      .filter((section) => section.parseRevision === section.documentVersion.parseRevision)
      .map((section) => ({
        id: section.id,
        label: `${section.documentVersion.document.title} / ${section.anchorId}`,
        excerpt: section.normalizedText.slice(0, 320)
      }));
  }

  private async loadCandidateBrainNodes(db: Prisma.TransactionClient, projectId: string, tokens: string[]): Promise<CandidateBrainNode[]> {
    const nodes = await db.brainNode.findMany({
      where: {
        projectId,
        artifactVersion: {
          artifactType: "brain_graph",
          status: "accepted"
        },
        ...(tokens.length > 0
          ? {
              OR: [
                ...buildContainsFilters(tokens, "title"),
                ...buildContainsFilters(tokens, "summary")
              ]
            }
          : {})
      },
      orderBy: { createdAt: "desc" },
      take: 8
    });

    return nodes.map((node) => ({
      id: node.id,
      title: node.title,
      summary: node.summary
    }));
  }

  private summarizeProductBrain(payload: unknown) {
    if (!payload || typeof payload !== "object") {
      return "No current Product Brain summary is available.";
    }

    const value = payload as Record<string, unknown>;
    return JSON.stringify(
      {
        whatTheProductIs: value.whatTheProductIs ?? null,
        mainFlows: value.mainFlows ?? [],
        modules: value.modules ?? [],
        constraints: value.constraints ?? [],
        unresolvedAreas: value.unresolvedAreas ?? []
      },
      null,
      2
    );
  }
}
