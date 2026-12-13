import type { PrismaClient } from "@prisma/client";
import { deliverShare } from "./client-share-read.js";
import { clientBrain, clientChanges, permittedInputs, visibleClientArtifact } from "./client-share-evidence.js";
import { brainGraphSchema } from "../brain/schemas.js";
import { withoutLineage } from "../../lib/retrieval/lineage.js";
import { AppError } from "../../app/errors.js";
import { AuditService } from "../audit/service.js";
import { BrainService } from "../brain/service.js";
import type { ClientSharesService, ResolvedShare } from "./client-shares.service.js";
import type { ClientShareConfig } from "./client-view.schemas.js";
import {
  buildClientProjectSummary,
  projectBrainForClient,
  projectDocumentListForClient,
  projectGraphForClient,
  projectSectionForClient
} from "./client-view.projections.js";

type NavItem = { key: string; label: string };

export class ClientViewService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly brainService: BrainService,
    private readonly clientSharesService: ClientSharesService,
    private readonly auditService: AuditService
  ) {}

  // ─── Token resolution helper ────────────────────────────────────────────────

  private async resolveToken(rawToken: string) {
    return this.clientSharesService.resolveShareByToken(rawToken);
  }

  // ─── Bootstrap ──────────────────────────────────────────────────────────────

  async getBootstrap(rawToken: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      const navigation: NavItem[] = [{ key: "overview", label: "Overview" }];
      if (config.showPreview && project.previewUrl) navigation.push({ key: "preview", label: "Preview" });
      if (config.showBrain) navigation.push({ key: "brain", label: "Project Map" });
      if (config.showDocuments) navigation.push({ key: "documents", label: "Shared Docs" });

      return {
        share: {
          id: share.id,
          name: share.name,
          expiresAt: share.expiresAt?.toISOString() ?? null,
          config: {
            showPreview: config.showPreview,
            showBrain: config.showBrain,
            showGraph: config.showGraph,
            showDocuments: config.showDocuments,
            enableSocrates: false
          }
        },
        project: {
          id: project.id,
          name: project.name,
          description: project.description,
          previewUrl: config.showPreview ? project.previewUrl : null,
          status: project.status
        },
        capabilities: {
          preview: Boolean(config.showPreview && project.previewUrl),
          brain: config.showBrain,
          graph: config.showGraph,
          documents: config.showDocuments,
          socrates: false
        },
        ...(share.limitations ? { limitations: share.limitations } : {}),
        navigation
      };
    });
  }

  // ─── Project summary ────────────────────────────────────────────────────────

  async getProjectSummary(rawToken: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      const [brainArtifact, recentChanges, shared] = await Promise.all([
        clientBrain(this.prisma, share), clientChanges(this.prisma, share),
        config.showDocuments ? this.getSharedDocuments(share) : Promise.resolve([])
      ]);

      return buildClientProjectSummary({
        project: {
          id: project.id,
          name: project.name,
          description: project.description,
          previewUrl: config.showPreview ? project.previewUrl : null
        },
        brain: brainArtifact,
        recentChanges,
        sharedDocumentCount: shared.length,
        config
      });
    }, ({ updatedAt: _clock, ...summary }) => summary);
  }

  // ─── Brain ──────────────────────────────────────────────────────────────────

  async getBrain(rawToken: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share }) => {
      const config = share.config;

      if (!config.showBrain) {
        throw new AppError(403, "Brain not enabled for this share", "client_share_feature_disabled");
      }

      const brainArtifact = await clientBrain(this.prisma, share);
      if (!brainArtifact) throw new AppError(404, "Product Brain not available yet", "brain_not_ready");
      const recentChanges = await clientChanges(this.prisma, share);

      return projectBrainForClient(brainArtifact, recentChanges, config);
    });
  }

  // ─── Brain graph ─────────────────────────────────────────────────────────────

  async getGraph(rawToken: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      if (!config.showGraph) {
        throw new AppError(403, "Graph not enabled for this share", "client_share_feature_disabled");
      }

      const graphArtifact = await this.prisma.artifactVersion.findFirst({
        where: { projectId: project.id, artifactType: "brain_graph", status: "accepted" },
        orderBy: { versionNumber: "desc" }
      });

      if (!graphArtifact) {
        throw new AppError(404, "Brain graph not available yet", "graph_not_ready");
      }

      const graph = brainGraphSchema.safeParse(withoutLineage(graphArtifact.payloadJson));
      if (!graph.success || !await visibleClientArtifact(this.prisma, share, graphArtifact)) {
        return projectGraphForClient(graphArtifact, [], [], new Set());
      }
      const [nodes, edges] = await Promise.all([
        this.prisma.brainNode.findMany({
          where: { projectId: project.id, artifactVersionId: graphArtifact.id },
          orderBy: { createdAt: "asc" }
        }),
        this.prisma.brainEdge.findMany({
          where: { projectId: project.id, artifactVersionId: graphArtifact.id }
        })
      ]);

      const links = await this.clientNodeLinks(share, graphArtifact.id);
      const published = new Map(graph.data.nodes.map(node => [node.nodeKey, node]));
      const visible = nodes.filter(node => {
        const original = published.get(node.nodeKey), actual = links.get(node.id);
        return node.nodeType !== "source_cluster" && original && original.title === node.title &&
          original.summary === node.summary && original.nodeType === node.nodeType && original.status === node.status &&
          actual?.size && original.linkedSectionIds.length === actual.size && original.linkedSectionIds.every(id => actual.has(id));
      });
      const keyById = new Map(visible.map(node => [node.id, node.nodeKey]));
      const allowedEdges = edges.filter(row => graph.data.edges.some(edge => edge.edgeType === row.edgeType &&
        edge.fromNodeKey === keyById.get(row.fromNodeId) && edge.toNodeKey === keyById.get(row.toNodeId)));
      return projectGraphForClient(graphArtifact, visible, allowedEdges, new Set(keyById.keys()));
    });
  }

  // ─── Documents ──────────────────────────────────────────────────────────────

  async listDocuments(rawToken: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share }) => {
      const config = share.config;

      if (!config.showDocuments) {
        throw new AppError(403, "Documents not enabled for this share", "client_share_feature_disabled");
      }

      const documents = await this.getSharedDocuments(share);
      return projectDocumentListForClient(documents);
    });
  }

  async getDocumentView(rawToken: string, documentId: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      if (!config.showDocuments) {
        throw new AppError(403, "Documents not enabled for this share", "client_share_feature_disabled");
      }

      const document = await this.assertDocumentIsShared(documentId, project.id, config);
      const currentVersion = await this.resolveClientCurrentDocumentVersion(document, share);

      const sections = await this.prisma.documentSection.findMany({
        where: { projectId: project.id, documentVersionId: currentVersion.id, parseRevision: currentVersion.parseRevision },
        orderBy: { orderIndex: "asc" }
      });

      const changes = await clientChanges(this.prisma, share, sections.map(section => section.id));
      const bySection = new Map<string, string[]>();
      for (const change of changes) for (const id of new Set(change.sectionIds)) {
        const summaries = bySection.get(id) ?? [];
        if (summaries.length < 5) summaries.push(change.summary);
        bySection.set(id, summaries);
      }
      const clientSections = sections.map(section => projectSectionForClient(section, bySection.get(section.id) ?? []));

      return {
        document: {
          id: document.id,
          title: document.title,
          kind: document.kind,
          currentVersionId: document.currentVersionId,
          updatedAt: document.updatedAt.toISOString()
        },
        sections: clientSections
      };
    });
  }

  async getAnchor(rawToken: string, documentId: string, anchorId: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      if (!config.showDocuments) {
        throw new AppError(403, "Documents not enabled for this share", "client_share_feature_disabled");
      }

      const document = await this.assertDocumentIsShared(documentId, project.id, config);
      const currentVersion = await this.resolveClientCurrentDocumentVersion(document, share);

      const section = await this.prisma.documentSection.findFirst({
        where: {
          anchorId,
          projectId: project.id,
          documentVersionId: currentVersion.id,
          parseRevision: currentVersion.parseRevision
        }
      });

      if (!section) {
        throw new AppError(404, "Anchor not found", "anchor_not_found");
      }

      const changeSummaries = (await clientChanges(this.prisma, share, [section.id])).slice(0, 5).map(row => row.summary);

      return projectSectionForClient(section, changeSummaries);
    });
  }

  async searchDocument(rawToken: string, documentId: string, q: string, limit = 20) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      if (!config.showDocuments) {
        throw new AppError(403, "Documents not enabled for this share", "client_share_feature_disabled");
      }

      const document = await this.assertDocumentIsShared(documentId, project.id, config);
      const currentVersion = await this.resolveClientCurrentDocumentVersion(document, share);

      const normalizedQ = q.toLowerCase();
      const sections = await this.prisma.documentSection.findMany({
        where: {
          projectId: project.id,
          documentVersionId: currentVersion.id,
          parseRevision: currentVersion.parseRevision,
          normalizedText: { contains: normalizedQ }
        },
        orderBy: { orderIndex: "asc" },
        take: Math.min(limit, 50)
      });

      return sections.map((section) => ({
        sectionId: section.id,
        anchorId: section.anchorId,
        pageNumber: section.pageNumber,
        headingPath: section.headingPath,
        excerpt: section.normalizedText.slice(0, 300),
        openTarget: {
          targetType: "document_section" as const,
          targetRef: {
            documentId: document.id,
            documentVersionId: currentVersion.id,
            anchorId: section.anchorId,
            ...(section.pageNumber ? { pageNumber: section.pageNumber } : {})
          }
        }
      }));
    });
  }

  async getProvenance(rawToken: string, documentId: string, anchorId: string) {
    return deliverShare(this.prisma, await this.resolveToken(rawToken), async ({ share, project }) => {
      const config = share.config;

      if (!config.showDocuments) {
        throw new AppError(403, "Documents not enabled for this share", "client_share_feature_disabled");
      }

      const document = await this.assertDocumentIsShared(documentId, project.id, config);
      const currentVersion = await this.resolveClientCurrentDocumentVersion(document, share);

      const section = await this.prisma.documentSection.findFirst({
        where: {
          anchorId,
          projectId: project.id,
          documentVersionId: currentVersion.id,
          parseRevision: currentVersion.parseRevision
        }
      });
      if (!section) throw new AppError(404, "Section not found", "anchor_not_found");

      // Adjacent sections (±2) from same document version
      const adjacent = await this.prisma.documentSection.findMany({
        where: {
          projectId: project.id,
          documentVersionId: section.documentVersionId,
          parseRevision: section.parseRevision,
          orderIndex: { gte: section.orderIndex - 2, lte: section.orderIndex + 2 },
          id: { not: section.id }
        },
        orderBy: { orderIndex: "asc" }
      });

      const changeSummaries = (await clientChanges(this.prisma, share, [section.id])).slice(0, 5).map(row => row.summary);

      return {
        sectionId: section.id,
        anchorId: section.anchorId,
        headingPath: section.headingPath,
        text: section.normalizedText,
        acceptedChangeSummaries: projectSectionForClient(section, changeSummaries).acceptedChangeSummaries,
        // No internal refs exposed in adjacentSections
        adjacentSections: adjacent.map((s) => ({
          sectionId: s.id,
          anchorId: s.anchorId,
          headingPath: s.headingPath,
          text: s.normalizedText
        }))
      };
    });
  }

  // ─── Socrates ────────────────────────────────────────────────────────────────

  requireSocratesEnabled(_config: ClientShareConfig): never {
    throw new AppError(403, "Socrates requires signed-in project access.", "client_socrates_disabled");
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private async getSharedDocuments(share: ResolvedShare) {
    const { projectId, config } = share;
    const documents = await this.prisma.document.findMany({
      where: { projectId, visibility: "shared_with_client", archivedAt: null,
        ...(config.allowedDocumentIds.length ? { id: { in: config.allowedDocumentIds } } : {}) },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }]
    });
    const visible: typeof documents = [];
    for (let index = 0; index < documents.length; index += 256) {
      const page = documents.slice(index, index + 256);
      const versions = await this.prisma.documentVersion.findMany({
        where: { projectId, id: { in: page.flatMap(row => row.currentVersionId ? [row.currentVersionId] : []) },
          status: { in: ["ready", "partial"] } },
        select: { id: true, documentId: true, parseRevision: true }
      });
      const grants = await permittedInputs(this.prisma, share, versions.map(version => [{
        kind: "document_version", id: version.id, revision: version.parseRevision
      }]));
      const owners = new Map(versions.filter((_, i) => grants[i]).map(row => [row.id, row.documentId]));
      visible.push(...page.filter(row => row.currentVersionId && owners.get(row.currentVersionId) === row.id));
    }
    return visible;
  }

  private async assertDocumentIsShared(
    documentId: string,
    projectId: string,
    config: ClientShareConfig
  ) {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, projectId, archivedAt: null, visibility: "shared_with_client" }
    });

    if (!document) {
      // Do not reveal whether the document exists at all
      throw new AppError(404, "Document not found", "client_document_not_shared");
    }

    if (config.allowedDocumentIds.length > 0 && !config.allowedDocumentIds.includes(documentId)) {
      throw new AppError(404, "Document not found", "client_document_not_shared");
    }

    return document;
  }

  private async resolveClientCurrentDocumentVersion(
    document: { id: string; currentVersionId: string | null },
    share: ResolvedShare
  ) {
    const { projectId } = share;
    if (!document.currentVersionId) {
      throw new AppError(404, "Document version not available", "document_version_not_found");
    }

    const currentVersion = await this.prisma.documentVersion.findUnique({
      where: { id: document.currentVersionId }
    });

    if (
      !currentVersion ||
      currentVersion.documentId !== document.id ||
      currentVersion.projectId !== projectId
    ) {
      throw new AppError(404, "Document version not available", "document_version_not_found");
    }

    if (currentVersion.status !== "ready" && currentVersion.status !== "partial") {
      throw new AppError(
        409,
        "Current document version is not ready for parsed viewing yet",
        "document_version_not_viewable"
      );
    }

    if (!(await permittedInputs(this.prisma, share, [[{
      kind: "document_version", id: currentVersion.id, revision: currentVersion.parseRevision,
      hash: currentVersion.checksumSha256
    }]]))[0]) throw new AppError(404, "Document not found", "client_document_not_shared");
    return currentVersion;
  }

  private async clientNodeLinks(share: ResolvedShare, artifactVersionId: string) {
    const documents = await this.getSharedDocuments(share);
    const versions = await this.prisma.documentVersion.findMany({
      where: { projectId: share.projectId, id: { in: documents.flatMap(d => d.currentVersionId ? [d.currentVersionId] : []) },
        status: { in: ["ready", "partial"] } },
      select: { id: true, parseRevision: true }
    });
    const links = await this.prisma.brainSectionLink.findMany({
      where: { projectId: share.projectId, artifactVersionId },
      select: { brainNodeId: true, documentSectionId: true }
    });
    const sections = versions.length && links.length ? await this.prisma.documentSection.findMany({
      where: { projectId: share.projectId, id: { in: [...new Set(links.map(link => link.documentSectionId))] },
        OR: versions.map(row => ({ documentVersionId: row.id, parseRevision: row.parseRevision })) },
      select: { id: true }
    }) : [];
    const allowed = new Set(sections.map(row => row.id));
    const denied = new Set<string>();
    const byNode = new Map<string, Set<string>>();
    for (const { brainNodeId, documentSectionId } of links) {
      if (!allowed.has(documentSectionId)) denied.add(brainNodeId);
      const ids = byNode.get(brainNodeId) ?? new Set<string>();
      ids.add(documentSectionId);
      byNode.set(brainNodeId, ids);
    }
    for (const id of denied) byNode.delete(id);
    return byNode;
  }
}
