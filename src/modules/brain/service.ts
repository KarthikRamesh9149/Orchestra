import { proposalEvidenceText, resolveApprovalWording } from "../changes/approval-wording.js";
import { decisionProjectionIdentity } from "./projection.js";
import { contextIndexInclude, currentContextChunk } from "../../lib/retrieval/context-chunks.js";
import { visibleRows } from "../../lib/retrieval/authorized-rows.js";
import { withoutLineage, authorizeLineage, authorizeProjectLineage, readBrainLineage, readLineage, sealProjectLineage, sealLineage,
  checkSourcePackageSize, primarySourceRows, sealSourcePackageLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest, proposalDigest, selectedDigest } from "../../lib/retrieval/lineage-digest.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";
import { createHash } from "node:crypto";
import type {
  ArtifactType,
  ArtifactVersion,
  JobRun,
  BrainNodeType,
  Prisma,
  PrismaClient,
  ProposalStatus
} from "@prisma/client";
import { AppError } from "../../app/errors.js";
import type { GenerationProvider } from "../../lib/ai/provider.js";
import { enqueueProjectDashboardRefreshByProjectId } from "../../lib/dashboard/refresh.js";
import { isWorkerFacade } from "../../lib/jobs/committed-read.js";
import { workerErrorCode } from "../../lib/jobs/worker-errors.js";
import { isDeepStrictEqual } from "node:util";
import { transactionClient } from "../../lib/jobs/postgres-worker.js";
import { PostgresJobDispatcher } from "../../lib/jobs/postgres.js";
import { lockLiveDocWriter } from "../live-doc/write-authority.js";
import { checkBrainReceipt, issueBrainRefresh, lockBrainRefresh, refreshUnavailable,
  lockRefreshProject, prepareBrainRefresh, retryDesktopBrainRefresh, sourceRefreshRequest, stageBrainRefresh } from "../../lib/jobs/source-refresh.js";
import { jobKeys } from "../../lib/jobs/keys.js";
import { checkDecisionTarget, lockDecisionAttempt, lockDecisionTrigger } from "../../lib/jobs/decision-attempt.js";
import type { ApplyAttempt } from "../../lib/jobs/types.js";
import { JobNames, type JobDispatcher, type JobName, type BrainStage, type BrainRefresh, type ClaimedRefresh } from "../../lib/jobs/types.js";
import { AuditService } from "../audit/service.js";
import { ProjectService } from "../projects/service.js";
import {
  brainGraphSchema,
  clarifiedBriefSchema,
  productBrainSchema,
  sourcePackageSchema
} from "./schemas.js";

type EvidenceRef = {
  documentId?: string;
  documentVersionId?: string;
  sectionId?: string;
  contextId?: string;
  contextChunkId?: string;
  excerpt: string;
};

type AcceptedArtifactResult = {
  artifact: {
    id: string;
    versionNumber: number;
    createdBy: string | null;
    payloadJson: Prisma.JsonValue;
    sourceRefsJson: Prisma.JsonValue | null;
    acceptedAt: Date | null;
    createdAt: Date;
    changeSummary: string | null;
    artifactType: ArtifactType;
    status: string;
  };
  created: boolean;
};

type DerivedStage = "clarified_brief" | "brain_graph";
type RebuildPlan = {
  content: string;
  signature: string;
  request: BrainRefresh;
  ledger: JobRun | null;
  repair?: { stage: DerivedStage; parentId: string; displacedId: string };
};

function derivesFrom(child: ArtifactVersion, parent: ArtifactVersion) {
  return child.changeSummary === parent.id && readLineage(child.payloadJson)?.some(ref =>
    ref.kind === "artifact" && ref.id === parent.id && ref.hash === lineageDigest(parent.payloadJson));
}

function requireParent(child: ArtifactVersion, parent: ArtifactVersion | null) {
  // Independent historical artifacts have no generated parent. Their own
  // evidence still has to pass sealing. Once a dependency is named, a
  // historical pin cannot stand in for the currently accepted parent.
  const refs = readLineage(child.payloadJson);
  if (child.changeSummary == null && refs && !refs.some(ref => ref.kind === "artifact")) return;
  if (!parent || !derivesFrom(child, parent)) throw unavailableEvidence();
}

// Internal project metadata requires a non-client grant in the lineage
// resolver. Even a sessionless service caller must not keep an old role.
// Client projections re-authorize their smaller document-only scope.
function viewerScope(projectId: string, role: string): LineageRef[] {
  return role === "client" ? [] : [{ kind: "project", id: projectId }];
}

function unique(values: string[]) {
  return Array.from(new Set(values.filter(Boolean)));
}

export class BrainService {
  constructor(
    private readonly prisma: PrismaClient,
    generationProvider: GenerationProvider,
    private readonly jobs: JobDispatcher,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService
  ) {
    // Product Brain artifacts are accepted truth projections. A model provider
    // is deliberately not authoritative on this path; it remains injected for
    // constructor compatibility while Socrates handles model-backed analysis.
    void generationProvider;
  }

  async rebuild(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectMemberCanMutate(projectId, actorUserId, "brain_rebuild");
    const plan = await this.rebuildPlan(this.prisma, projectId);
    const { request, ledger, signature } = plan;
    const { project, projectRole } = member;
    if (projectRole === "client") throw unavailableEvidence();
    const authorize = async (tx: Prisma.TransactionClient) => {
      // Re-read the active inputs and grant after waits on the producer or
      // queue. Hold the publication fence and the exact grant through commit.
      const checkExpiry = await lockLiveDocWriter(tx, projectId, actorUserId, { project, projectRole });
      const current = await this.rebuildPlan(tx, projectId);
      if (current.content !== plan.content || !isDeepStrictEqual(request, current.request) ||
          !isDeepStrictEqual(plan.repair, current.repair)) throw refreshUnavailable();
      checkExpiry();
      return checkExpiry;
    };
    if (this.jobs instanceof PostgresJobDispatcher && ledger?.status === "failed") {
      const queued = await retryDesktopBrainRefresh(this.prisma, request, ledger, authorize);
      return { queued, signature };
    }
    const dispatch = await this.prisma.$transaction(async tx => {
      // INSERT ... DO NOTHING never takes a write lock on another worker's
      // existing receipt. A newly inserted row stays private until commit.
      // Concurrent issuers can wait for that insert without holding a project
      // lock needed by the winner. ReadCommitted sees its row on the next read.
      const { name, idempotencyKey, payload } = request;
      await tx.jobRun.createMany({ data: [{ jobType: name, idempotencyKey, status: "pending", payloadJson: payload }],
        skipDuplicates: true });
      let jobs = this.jobs;
      if (jobs instanceof PostgresJobDispatcher) {
        // A worker holds the queue row before its producer receipt.
        await tx.$queryRaw`SELECT id FROM desktop_jobs WHERE name = ${request.name}
          AND idempotency_key = ${request.idempotencyKey} FOR UPDATE`;
        jobs = new PostgresJobDispatcher(transactionClient(tx));
      }
      // Match the publisher's project-before-receipt order even for a
      // running worker that is still capturing its input pages.
      await lockRefreshProject(tx, projectId);
      await tx.$queryRaw`SELECT id FROM job_runs WHERE idempotency_key = ${idempotencyKey} FOR NO KEY UPDATE`;
      const reserved = await tx.jobRun.findUnique({ where: { idempotencyKey } });
      if (!reserved) throw refreshUnavailable();
      checkBrainReceipt(reserved, request);
      if ((ledger && reserved.id !== ledger.id) || (reserved.status === "failed" &&
          (ledger?.status !== "failed" || ledger.attemptCount !== reserved.attemptCount))) {
        throw refreshUnavailable();
      }
      if (plan.repair) {
        // Prior releases could supersede a completed child with an older
        // generation. Keep the original receipt immutable. A signed repair
        // publishes a new child and reserves only its new successor.
        if (reserved.status !== "completed" || !ledger || reserved.attemptCount !== ledger.attemptCount) {
          throw refreshUnavailable();
        }
        const checkExpiry = await authorize(tx);
        const { stage, parentId } = plan.repair;
        const parent = await this.getLatestAcceptedArtifact(projectId,
          stage === "clarified_brief" ? "source_package" : "clarified_brief", tx);
        if (!parent || parent.id !== parentId) throw refreshUnavailable();
        const artifact = await this.publishDerived(tx, projectId, stage, parent, actorUserId);
        const next = await this.nextDerivedStage(tx, projectId, stage, artifact.id);
        const pending = await stageBrainRefresh(tx, next);
        const send = await prepareBrainRefresh(tx, jobs, next, pending, false);
        checkExpiry();
        return send;
      }
      const send = await prepareBrainRefresh(tx, jobs, request, reserved, true);
      const checkExpiry = await authorize(tx);
      checkExpiry();
      return send;
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 120_000 });
    return { queued: await dispatch(this.prisma), signature };
  }

  private async rebuildPlan(db: Prisma.TransactionClient, projectId: string): Promise<RebuildPlan> {
    const { signature: content, documents } = await this.sourceSelection(db, projectId);
    const [current, prior] = await Promise.all([
      this.getLatestAcceptedArtifact(projectId, "source_package", db),
      db.jobRun.findUnique({ where: { idempotencyKey: jobKeys.generateSourcePackage(projectId, content) } })
    ]);
    if (prior) checkBrainReceipt(prior, sourceRefreshRequest(projectId, content));
    // Returning to A after A+B is a different publication. Use the immutable
    // predecessor as a cycle boundary, so concurrent rebuilds still converge.
    const signature = prior?.status === "completed" && current?.changeSummary !== content
      ? this.computeHash({ content, predecessor: current?.id ?? null }) : content;
    if (current?.changeSummary === content) {
      const stage = await this.currentStage(db, projectId, current);
      if (stage) return { ...stage, signature, content };
    }
    const request = sourceRefreshRequest(projectId, signature);
    const ledger = signature === content ? prior
      : await db.jobRun.findUnique({ where: { idempotencyKey: request.idempotencyKey } });
    if (ledger) checkBrainReceipt(ledger, request);
    if (!ledger && current?.changeSummary !== content && documents.length) {
      // Uploads use the ordered document digest. Match only the exact set
      // still eligible for publication, excluding archived or replaced input.
      const upload = sourceRefreshRequest(projectId, this.computeHash(documents));
      const issued = await db.jobRun.findUnique({ where: { idempotencyKey: upload.idempotencyKey } });
      if (issued && issued.status !== "completed") {
        checkBrainReceipt(issued, upload);
        return { request: upload, ledger: issued, content, signature: this.computeHash(documents) };
      }
    }
    return { request, ledger, signature, content };
  }

  private async currentStage(db: Prisma.TransactionClient, projectId: string, source: ArtifactVersion):
    Promise<Omit<RebuildPlan, "signature" | "content"> | null> {
    // Never restart a failed child of a superseded parent or manufacture a
    // fresh key to bypass a terminal receipt. Only the active chain may resume.
    const stage = async (name: BrainStage["name"], idempotencyKey: string,
      payload: BrainStage["payload"] = { projectId }) => {
      const row = await db.jobRun.findUnique({ where: { idempotencyKey } });
      if (!row) return null;
      checkBrainReceipt(row, { name, idempotencyKey, payload });
      return { request: { name, idempotencyKey, payload }, ledger: row };
    };
    const repair = async (type: DerivedStage, job: Awaited<ReturnType<typeof stage>>,
      child: ArtifactVersion, parent: ArtifactVersion) => {
      // Prove the displaced row really came from an older, superseded
      // parent on this project. Do not "repair" unrelated imported history,
      // a malformed seal or a missing/failed producer as a fresh attempt.
      const prior = child.changeSummary;
      if (!job || job.ledger.status !== "completed" || job.ledger.attemptCount < 1) return null;
      if (prior == null) {
        requireParent(child, null);
        return null;
      }
      if (prior === parent.id || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(prior)) {
        throw unavailableEvidence();
      }
      const historical = await db.artifactVersion.findFirst({
        where: { projectId, id: prior, artifactType: parent.artifactType, status: "superseded",
          acceptedAt: { not: null }, versionNumber: { lt: parent.versionNumber } }
      });
      if (!historical || !derivesFrom(child, historical)) throw unavailableEvidence();
      return { ...job, repair: { stage: type, parentId: parent.id, displacedId: child.id } };
    };
    const briefJob = await stage(JobNames.generateClarifiedBrief, jobKeys.generateClarifiedBrief(projectId, source.id));
    if (briefJob && briefJob.ledger.status !== "completed") return briefJob;
    const brief = await this.getLatestAcceptedArtifact(projectId, "clarified_brief", db);
    if (!brief) return null;
    if (!derivesFrom(brief, source)) return repair("clarified_brief", briefJob, brief, source);
    const graphJob = await stage(JobNames.generateBrainGraph, jobKeys.generateBrainGraph(projectId, brief.id));
    if (graphJob && graphJob.ledger.status !== "completed") return graphJob;
    const graph = await this.getLatestAcceptedArtifact(projectId, "brain_graph", db);
    if (!graph) return null;
    if (!derivesFrom(graph, brief)) return repair("brain_graph", graphJob, graph, brief);
    const productKey = jobKeys.generateProductBrain(projectId, await this.buildProductBrainSignature(projectId, undefined, db));
    const productJob = await stage(JobNames.generateProductBrain, productKey);
    if (productJob && productJob.ledger.status !== "completed") return productJob;
    const product = await this.getLatestAcceptedArtifact(projectId, "product_brain", db);
    if (!product || !readLineage(product.payloadJson)?.some(pin => pin.kind === "artifact" && pin.id === graph.id)) return null;
    const live = await stage(JobNames.generateLiveDoc, jobKeys.generateLiveDoc(projectId, product.id + ":product_brain_accepted"),
      { projectId, actorUserId: product.createdBy, reason: "product_brain_accepted" });
    return live?.ledger.status === "completed" ? null : live;
  }

  async getCurrentBrain(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);

    const [brain, source, brief, decisions, changes] = await Promise.all([
      this.getLatestAcceptedArtifact(projectId, "product_brain"),
      this.getLatestAcceptedArtifact(projectId, "source_package"),
      this.getLatestAcceptedArtifact(projectId, "clarified_brief"),
      this.prisma.decisionRecord.findMany({
        where: { projectId, status: "accepted" },
        orderBy: { acceptedAt: "desc" }
      }),
      this.prisma.specChangeProposal.findMany({
        where: { projectId, status: "accepted" },
        include: { links: { orderBy: { id: "asc" },
          select: { linkType: true, linkRefId: true, relationship: true, projectId: true } } },
        orderBy: [{ acceptedAt: "desc" }, { id: "asc" }],
        take: 10
      })
    ]);

    const isClientRole = member.projectRole === "client";
    // Missing source permission may hide a proposal without hiding an
    // approved decision. Missing viewer permission must hide both.
    const [viewer, showBrain, showSource, showBrief, ...showChanges] = await authorizeLineage(this.prisma, projectId, actorUserId, [
      viewerScope(projectId, member.projectRole), brain && readBrainLineage(brain.payloadJson),
      ...[source, brief].map(row => row && readLineage(row.payloadJson)),
      ...changes.map(row => [{ kind: "change_proposal", id: row.id, hash: proposalDigest(row, row.links) }])
    ]);
    if (!viewer) throw unavailableEvidence();
    const projectBrain = showBrain || isClientRole ? brain : null;
    const sourcePackage = showSource ? source : null, clarifiedBrief = showBrief ? brief : null;
    const acceptedDecisions = decisions.filter(hasRecordedApproval).map(({ sourceSummary: _sources, ...decision }) => decision);
    const recentAcceptedChanges = changes.flatMap((row, i) => {
      if (!showChanges[i] || !hasRecordedApproval(row)) return [];
      const summary = proposalEvidenceText(row);
      return summary === null ? [] : [{ proposalId: row.id, title: row.title, summary,
        acceptedAt: row.acceptedAt, decisionRecordId: row.decisionRecordId }];
    });
    const currentPayload = projectBrain?.payloadJson ? productBrainSchema.parse(withoutLineage(projectBrain.payloadJson)) : null;
    // Rebuild client text only from freshly authorized document passages. A
    // mixed summary can itself disclose restricted text after citations vanish.
    const clientSafeSourceRefs = isClientRole && currentPayload
      ? await this.filterEvidenceRefsForClient(projectId, actorUserId, currentPayload.evidenceRefs) : [];
    const clientSafePayload = clientSafeSourceRefs.length ? {
      whatTheProductIs: clientSafeSourceRefs[0].excerpt ?? "", whoItIsFor: [], mainFlows: [], modules: [],
      constraints: [], integrations: [], unresolvedAreas: [], acceptedDecisions: [], recentAcceptedChanges: [],
      evidenceRefs: clientSafeSourceRefs
    } : null;

    return {
      currentBrain:
        projectBrain && (isClientRole ? clientSafePayload : currentPayload)
          ? {
              artifactId: projectBrain.id,
              versionNumber: projectBrain.versionNumber,
              acceptedAt: projectBrain.acceptedAt,
              createdAt: projectBrain.createdAt,
              payload: isClientRole ? clientSafePayload : currentPayload,
              sourceRefs: isClientRole ? clientSafeSourceRefs : projectBrain.sourceRefsJson
            }
          : null,
      sourcePackage:
        isClientRole
          ? null
          :
        sourcePackage && sourcePackage.payloadJson
          ? {
              artifactId: sourcePackage.id,
              versionNumber: sourcePackage.versionNumber,
              payload: sourcePackageSchema.parse(withoutLineage(sourcePackage.payloadJson))
            }
          : null,
      clarifiedBrief:
        isClientRole
          ? null
          :
        clarifiedBrief && clarifiedBrief.payloadJson
          ? {
              artifactId: clarifiedBrief.id,
              versionNumber: clarifiedBrief.versionNumber,
              payload: clarifiedBriefSchema.parse(withoutLineage(clarifiedBrief.payloadJson))
            }
          : null,
      acceptedDecisions: isClientRole ? [] : acceptedDecisions,
      unresolvedAreas: (isClientRole ? clientSafePayload : currentPayload)?.unresolvedAreas ?? [],
      recentAcceptedChanges: isClientRole ? [] : recentAcceptedChanges,
      freshness: {
        generatedAt: projectBrain?.acceptedAt ?? projectBrain?.createdAt ?? null,
        sourcePackageGeneratedAt: sourcePackage?.acceptedAt ?? sourcePackage?.createdAt ?? null,
        clarifiedBriefGeneratedAt: clarifiedBrief?.acceptedAt ?? clarifiedBrief?.createdAt ?? null
      }
    };
  }

  async getBrainVersions(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const versions = await this.prisma.artifactVersion.findMany({
      where: { projectId, artifactType: "product_brain" },
      orderBy: { versionNumber: "desc" }
    });

    const readable = await visibleRows(this.prisma, projectId, versions, row => readBrainLineage(row.payloadJson), actorUserId);
    const [viewer] = await authorizeLineage(this.prisma, projectId, actorUserId, [viewerScope(projectId, member.projectRole)]);
    if (!viewer) throw unavailableEvidence();
    if (member.projectRole !== "client") {
      return readable.map(row => ({ ...row, payloadJson: withoutLineage(row.payloadJson) }));
    }

    return readable.map((version) => ({
      id: version.id,
      artifactType: version.artifactType,
      versionNumber: version.versionNumber,
      status: version.status,
      createdAt: version.createdAt,
      acceptedAt: version.acceptedAt
    }));
  }

  async getCurrentGraph(projectId: string, actorUserId: string) {
    const member = await this.projectService.ensureProjectAccess(projectId, actorUserId);
    const graphArtifact = await this.getLatestAcceptedArtifact(projectId, "brain_graph");
    if (!graphArtifact) {
      throw new AppError(404, "Brain graph not found", "brain_graph_not_found");
    }

    const [nodes, edges, sectionLinks] = await Promise.all([
      this.prisma.brainNode.findMany({
        where: { projectId, artifactVersionId: graphArtifact.id },
        orderBy: { createdAt: "asc" }
      }),
      this.prisma.brainEdge.findMany({
        where: { projectId, artifactVersionId: graphArtifact.id }
      }),
      this.prisma.brainSectionLink.findMany({
        where: { projectId, artifactVersionId: graphArtifact.id }
      })
    ]);

    const clientSafeNodeIds = member.projectRole === "client"
      ? await this.getClientSafeNodeIds(projectId, graphArtifact.id, actorUserId) : null;
    const [viewer, current] = await authorizeLineage(this.prisma, projectId, actorUserId, [
      viewerScope(projectId, member.projectRole),
      [{ kind: "artifact", id: graphArtifact.id, hash: lineageDigest(graphArtifact.payloadJson) }]
    ]);
    if (!viewer) throw unavailableEvidence();
    if (!current) throw new AppError(404, "Brain graph not found", "brain_graph_not_found");
    if (clientSafeNodeIds) {
      const filteredNodes = nodes.filter((node) => clientSafeNodeIds.has(node.id));
      const filteredEdges = edges.filter(
        (edge) => clientSafeNodeIds.has(edge.fromNodeId) && clientSafeNodeIds.has(edge.toNodeId)
      );
      const filteredSectionLinks = sectionLinks.filter((link) => clientSafeNodeIds.has(link.brainNodeId));
      const graph = brainGraphSchema.parse(withoutLineage(graphArtifact.payloadJson));
      const allowedNodeKeys = new Set(filteredNodes.map((node) => node.nodeKey));

      return {
        artifact: { id: graphArtifact.id, versionNumber: graphArtifact.versionNumber },
        graph: {
          criticalPaths: graph.criticalPaths.filter(key => allowedNodeKeys.has(key)),
          riskyAreas: [],
          unresolvedAreas: [],
          nodes: graph.nodes.filter((node) => allowedNodeKeys.has(node.nodeKey)),
          edges: graph.edges.filter(
            (edge) => allowedNodeKeys.has(edge.fromNodeKey) && allowedNodeKeys.has(edge.toNodeKey)
          )
        },
        nodes: filteredNodes,
        edges: filteredEdges,
        sectionLinks: filteredSectionLinks
      };
    }

    return {
      artifact: { ...graphArtifact, payloadJson: withoutLineage(graphArtifact.payloadJson) },
      graph: brainGraphSchema.parse(withoutLineage(graphArtifact.payloadJson)),
      nodes,
      edges,
      sectionLinks
    };
  }

  async generateSourcePackage(projectId: string, actorUserId?: string | null, issued?: ClaimedRefresh) {
    if (issued && (actorUserId || issued.name !== JobNames.generateSourcePackage || issued.payload.projectId !== projectId ||
        sourceRefreshRequest(projectId, issued.idempotencyKey.slice(-16)).idempotencyKey !== issued.idempotencyKey)) {
      throw new AppError(409, "Source refresh identity mismatch", "source_refresh_mismatch");
    }
    let directKey: string | undefined;
    try {
      const created = await this.prisma.$transaction(async tx => {
        // Take the same project fence as Product Brain before the first
        // document page or context read. A publisher waiting for an earlier
        // commit must capture every eligible input, including new parents
        // that a check of only its own original pins would have missed.
        const [project] = await tx.$queryRaw<Array<{ orgId: string }>>`
          SELECT org_id AS "orgId" FROM projects
          WHERE id = ${projectId}::uuid AND status = 'active' FOR NO KEY UPDATE`;
        if (!project) throw unavailableEvidence();
        const { sourceVersions, manualContextChunks, signature } = await this.sourceSelection(tx, projectId);
        // A shared worker already claimed the exact producer row. The
        // current content digest belongs on the artifact, not a second job.
        if (!issued && !isWorkerFacade(this.prisma)) {
          directKey = jobKeys.generateSourcePackage(projectId, signature);
          await this.startJob(JobNames.generateSourcePackage, directKey, { projectId }, tx);
        }
        if (sourceVersions.length === 0 && manualContextChunks.length === 0) {
          throw new AppError(400, "No current parsed documents or indexed manual context found", "no_current_source_evidence");
        }

        checkSourcePackageSize(sourceVersions.length + new Set(manualContextChunks.map(row => row.contextEntryId)).size);
        const sections = await this.getCurrentSectionsForVersions(
          tx, projectId, sourceVersions.map((version) => ({
            documentVersionId: version.id,
            parseRevision: version.parseRevision
          }))
        );

        const byVersion = new Map<string, typeof sections>();
        for (const section of sections) {
          const existing = byVersion.get(section.documentVersionId);
          if (existing) existing.push(section);
          else byVersion.set(section.documentVersionId, [section]);
        }
        const fallback = this.buildSourcePackageFallback(
          sourceVersions.map((version) => ({
            document: { id: version.document.id, title: version.document.title, kind: version.document.kind },
            id: version.id,
            sections: byVersion.get(version.id) ?? []
          })),
          manualContextChunks
        );

        const result = sourcePackageSchema.parse(fallback);

        const created = await this.createAcceptedArtifact(
          projectId,
          "source_package",
          result,
          result.evidenceRefs,
          actorUserId,
          signature,
          [
            ...sourceVersions.map(v => ({ kind: "document_version", id: v.id, revision: v.parseRevision, hash: v.checksumSha256 })),
            ...manualContextChunks.map(c => ({ kind: "project_context", id: c.contextEntryId, hash: c.contextEntry.bodyHash }))
          ],
          tx, issued
        );

        if (created.created) {
          await this.auditService.recordWithClient(tx, {
            orgId: project.orgId,
            projectId,
            actorUserId: actorUserId ?? null,
            eventType: "source_package_generated",
            entityType: "artifact_version",
            entityId: created.artifact.id,
            payload: { artifactType: "source_package", versionNumber: created.artifact.versionNumber }
          });
        }
        return created;
      }, { maxWait: 10_000, timeout: 120_000 });

      await this.enqueue(
        JobNames.generateClarifiedBrief,
        { projectId },
        jobKeys.generateClarifiedBrief(projectId, created.artifact.id), issued
      );
      if (directKey) await this.finishJob(JobNames.generateSourcePackage, directKey);
      return created.artifact;
    } catch (error) {
      if (directKey) await this.failJob(JobNames.generateSourcePackage, directKey, error);
      throw error;
    }
  }

  generateClarifiedBrief(projectId: string, actorUserId?: string | null): Promise<AcceptedArtifactResult["artifact"]>;
  generateClarifiedBrief(projectId: string, actorUserId: string | null | undefined,
    issued: ClaimedRefresh): Promise<AcceptedArtifactResult["artifact"] | null>;
  async generateClarifiedBrief(projectId: string, actorUserId?: string | null, issued?: ClaimedRefresh) {
    return this.generateDerived(projectId, "clarified_brief", actorUserId, issued);
  }

  async generateBrainGraph(projectId: string, actorUserId?: string | null, issued?: ClaimedRefresh,
    purpose?: "approval", decision?: ApplyAttempt) {
    return this.generateDerived(projectId, "brain_graph", actorUserId, issued, purpose, decision);
  }

  private async generateDerived(projectId: string, stage: DerivedStage, actorUserId?: string | null,
    issued?: ClaimedRefresh, purpose?: "approval", decision?: ApplyAttempt) {
    if (decision) {
      if (actorUserId || issued || !purpose || stage !== "brain_graph") throw unavailableEvidence();
      checkDecisionTarget(decision, projectId, decision.payload.proposalId);
    }
    const direct = !purpose && !issued && !isWorkerFacade(this.prisma);
    const brief = stage === "clarified_brief";
    const name = brief ? JobNames.generateClarifiedBrief : JobNames.generateBrainGraph;
    if (issued && (issued.name !== name || actorUserId || purpose || issued.payload.projectId !== projectId)) {
      throw new AppError(409, "Source refresh identity mismatch", "source_refresh_mismatch");
    }
    let directKey: string | undefined;
    try {
      const prepared = await this.prisma.$transaction(async tx => {
        // Match source and Product Brain publication. ReadCommitted sees
        // the winner after waiting. Local Serializable jobs retain both
        // locks until their outer transaction acknowledges the delivery.
        if (decision) await lockDecisionTrigger(tx, decision);
        await lockRefreshProject(tx, projectId);
        if (decision) await lockDecisionAttempt(tx, decision);
        await lockBrainRefresh(tx, issued);
        const parent = await this.getLatestAcceptedArtifact(projectId, brief ? "source_package" : "clarified_brief", tx);
        if (!parent) throw brief
          ? new AppError(400, "Source package missing", "source_package_missing")
          : new AppError(400, "Clarified brief missing", "clarified_brief_missing");
        const key = brief ? jobKeys.generateClarifiedBrief(projectId, parent.id)
          : jobKeys.generateBrainGraph(projectId, parent.id);
        // A delayed delivery belongs to its original parent. Settle only
        // that receipt. The newer generation has its own distinct producer.
        if (issued && issued.idempotencyKey !== key) return null;
        if (direct) {
          directKey = key;
          await this.startJob(name, key, { projectId }, tx);
        }
        const artifact = await this.publishDerived(tx, projectId, stage, parent, actorUserId);
        // Approvals project synchronously and own a separate outbox.
        const next = purpose ? null : await this.nextDerivedStage(tx, projectId, stage, artifact.id);
        return { artifact, next };
      }, { maxWait: 10_000, timeout: 120_000 });
      if (!prepared) return null;
      if (directKey) await this.finishJob(name, directKey);
      const { artifact, next } = prepared;
      if (next) await this.enqueue(next.name, next.payload, next.idempotencyKey, issued);
      return artifact;
    } catch (error) {
      if (directKey) await this.failJob(name, directKey, error);
      throw error;
    }
  }

  private async publishDerived(tx: Prisma.TransactionClient, projectId: string, stage: DerivedStage,
    parent: ArtifactVersion, actorUserId?: string | null) {
    const pins = [{ kind: "artifact", id: parent.id, hash: lineageDigest(parent.payloadJson) }];
    if (stage === "clarified_brief") {
      const source = sourcePackageSchema.parse(withoutLineage(parent.payloadJson));
      const result = clarifiedBriefSchema.parse(this.buildClarifiedBriefFallback(source));
      const created = await this.createAcceptedArtifact(projectId, stage, result, result.evidenceRefs,
        actorUserId, parent.id, pins, tx);
      return created.artifact;
    }
    requireParent(parent, await this.getLatestAcceptedArtifact(projectId, "source_package", tx));
    const brief = clarifiedBriefSchema.parse(withoutLineage(parent.payloadJson));
    const result = brainGraphSchema.parse(this.buildBrainGraphFallback(brief));
    const created = await this.createAcceptedArtifact(projectId, stage, result, brief.evidenceRefs,
      actorUserId, parent.id, pins, tx);
    await this.materializeGraph(tx, projectId, created.artifact.id, result);
    return created.artifact;
  }

  private async nextDerivedStage(tx: Prisma.TransactionClient, projectId: string, stage: DerivedStage,
    artifactId: string): Promise<BrainStage> {
    if (stage === "clarified_brief") return {
      name: JobNames.generateBrainGraph, payload: { projectId }, idempotencyKey: jobKeys.generateBrainGraph(projectId, artifactId)
    };
    return {
      name: JobNames.generateProductBrain, payload: { projectId },
      idempotencyKey: jobKeys.generateProductBrain(projectId, await this.buildProductBrainSignature(projectId, undefined, tx))
    };
  }

  generateProductBrain(projectId: string, actorUserId?: string | null, requiredProposalId?: string,
    issued?: undefined, decision?: ApplyAttempt): Promise<AcceptedArtifactResult["artifact"]>;
  generateProductBrain(projectId: string, actorUserId: string | null | undefined, requiredProposalId: undefined,
    issued: ClaimedRefresh): Promise<AcceptedArtifactResult["artifact"] | null>;
  async generateProductBrain(projectId: string, actorUserId?: string | null, requiredProposalId?: string,
    issued?: ClaimedRefresh, decision?: ApplyAttempt) {
    if (issued && (actorUserId || requiredProposalId || issued.name !== JobNames.generateProductBrain ||
        issued.payload.projectId !== projectId)) {
      throw new AppError(409, "Source refresh identity mismatch", "source_refresh_mismatch");
    }
    if (decision) {
      if (actorUserId || issued) throw unavailableEvidence();
      checkDecisionTarget(decision, projectId, requiredProposalId);
    }
    const direct = !requiredProposalId && !issued && !isWorkerFacade(this.prisma);
    let jobKey: string | undefined;
    try {
      const created = await this.prisma.$transaction(async tx => {
        // Local jobs retain these locks through the pointer write in their
        // outer Serializable transaction. Take the trigger first, in the same
        // order as a simultaneous duplicate approval, to avoid a lock cycle.
        if (requiredProposalId) {
          const [trigger] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM spec_change_proposals
            WHERE id = ${requiredProposalId}::uuid AND project_id = ${projectId}::uuid
              AND status = 'accepted' AND accepted_by IS NOT NULL AND accepted_at IS NOT NULL
            FOR NO KEY UPDATE`;
          if (!trigger) throw unavailableEvidence();
        }
        // Approval holds FOR SHARE on this project until commit. At Read
        // Committed the shared worker sees the lock winner in the following
        // reads. Checking only previously selected pins misses new approvals.
        const [project] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM projects WHERE id = ${projectId}::uuid AND status = 'active'
          FOR NO KEY UPDATE`;
        if (!project) throw unavailableEvidence();
        if (decision) await lockDecisionAttempt(tx, decision);
        const [sourcePackage, clarifiedBrief, graph, changes, decisions] = await Promise.all([
          this.getLatestAcceptedArtifact(projectId, "source_package", tx),
          this.getLatestAcceptedArtifact(projectId, "clarified_brief", tx),
          this.getLatestAcceptedArtifact(projectId, "brain_graph", tx),
          tx.specChangeProposal.findMany({
            where: { projectId, status: "accepted" },
            include: { links: { orderBy: { id: "asc" },
              select: { linkType: true, linkRefId: true, relationship: true, projectId: true } } },
            orderBy: [{ acceptedAt: "desc" }, { id: "asc" }]
          }),
          tx.decisionRecord.findMany({
            where: { projectId, status: "accepted" },
            orderBy: [{ acceptedAt: "desc" }, { id: "asc" }]
          })
        ]);
        if (!sourcePackage || !clarifiedBrief || !graph) {
          throw new AppError(400, "Missing prerequisite artifacts", "brain_prerequisites_missing");
        }

        const parents = { sourcePackageId: sourcePackage.id, clarifiedBriefId: clarifiedBrief.id, graphId: graph.id };
        if (issued) {
          // The graph producer signs all accepted rows. The artifact below
          // seals only authorized wording, so its digest can legitimately
          // differ even if the producer's snapshot has not changed.
          const generation = await this.buildProductBrainSignature(projectId, {
            ...parents, acceptedChanges: changes, acceptedDecisions: decisions
          });
          if (issued.idempotencyKey !== jobKeys.generateProductBrain(projectId, generation)) {
            await lockBrainRefresh(tx, issued);
            return null;
          }
        }
        requireParent(clarifiedBrief, sourcePackage);
        requireParent(graph, clarifiedBrief);

        // Pin the exact text used in the body, including same-timestamp changes.
        const proposalRefs = changes.map(row => ({
          kind: "change_proposal", id: row.id, hash: proposalDigest(row, row.links)
        }));
        const allowed = await authorizeProjectLineage(tx, projectId, proposalRefs.map(ref => [ref]));
        const acceptedDecisions = decisions.filter(hasRecordedApproval);
        const decisionIds = new Set(acceptedDecisions.map(row => row.id));
        const acceptedChanges = changes.filter((row, i) => allowed[i] && hasRecordedApproval(row) &&
          (proposalEvidenceText(row) !== null || (row.proposalType === "decision_change" && row.decisionRecordId &&
            decisionIds.has(row.decisionRecordId) && !resolveApprovalWording(row).ambiguous)));
        const acceptedIds = new Set(acceptedChanges.map(row => row.id));
        if (requiredProposalId && !acceptedIds.has(requiredProposalId)) throw unavailableEvidence();
        const signature = await this.buildProductBrainSignature(projectId, { ...parents, acceptedChanges, acceptedDecisions });
        jobKey = jobKeys.generateProductBrain(projectId, signature);
        if (direct) await this.startJob(JobNames.generateProductBrain, jobKey, { projectId }, tx);

        const result = productBrainSchema.parse(this.buildProductBrainFallback({
          sourcePackage: sourcePackageSchema.parse(withoutLineage(sourcePackage.payloadJson)),
          clarifiedBrief: clarifiedBriefSchema.parse(withoutLineage(clarifiedBrief.payloadJson)),
          acceptedChanges, acceptedDecisions
        }));
        return this.createAcceptedArtifact(projectId, "product_brain", result, result.evidenceRefs,
          actorUserId, signature, [
            ...[sourcePackage, clarifiedBrief, graph].map(row => ({ kind: "artifact", id: row.id, hash: lineageDigest(row.payloadJson) })),
            ...proposalRefs.filter(ref => acceptedIds.has(ref.id)),
            ...acceptedDecisions.map(row => ({ kind: "decision_record", id: row.id,
              hash: selectedDigest(row, decisionProjectionIdentity) }))
          ], tx, issued);
      });
      if (!created) return null;
      if (!jobKey) throw unavailableEvidence();
      if (direct) await this.finishJob(JobNames.generateProductBrain, jobKey);
      // Accepted changes have a distinct Live Doc outbox, staged together
      // with their proposal link. Never reset an independent source receipt.
      if (!requiredProposalId) await this.enqueue(
        JobNames.generateLiveDoc,
        {
          projectId,
          // Retries by a different reviewer still describe the same artifact.
          actorUserId: created.artifact.createdBy ?? null,
          reason: "product_brain_accepted"
        },
        jobKeys.generateLiveDoc(projectId, `${created.artifact.id}:product_brain_accepted`), issued
      );
      await enqueueProjectDashboardRefreshByProjectId(this.prisma, this.jobs, projectId, "product_brain_accepted", { decision });
      return created.artifact;
    } catch (error) {
      if (direct && jobKey) await this.failJob(JobNames.generateProductBrain, jobKey, error);
      throw error;
    }
  }

  private buildSourcePackageFallback(
    readyVersions: Array<{
      document: { id: string; title: string; kind: string };
      id: string;
      sections: Array<{ id: string; anchorText: string | null; normalizedText: string }>;
    }>,
    manualContextChunks: Array<{
      id: string;
      contextEntryId: string;
      contextualText: string;
      contextEntry: {
        id: string;
        title: string;
        type: string;
      };
    }> = []
  ) {
    const allSections = readyVersions.flatMap((version) =>
      version.sections.map((section) => ({
        documentId: version.document.id,
        documentVersionId: version.id,
        sectionId: section.id,
        title: section.anchorText ?? version.document.title,
        text: section.normalizedText,
        kind: version.document.kind
      }))
    );
    const manualContextSections = manualContextChunks.map((chunk) => ({
      contextId: chunk.contextEntryId,
      contextChunkId: chunk.id,
      title: chunk.contextEntry.title,
      text: chunk.contextualText,
      kind: chunk.contextEntry.type
    }));
    const allEvidence = [...allSections, ...manualContextSections];

    const features = allSections
      .concat(manualContextSections as any)
      .filter((section) => /feature|module|scope|requirement|workflow/i.test(section.title + " " + section.text))
      .map((section) => section.title);
    const constraints = allEvidence
      .filter((section) => /constraint|must|should|limit|cannot|only/i.test(section.text))
      .slice(0, 12)
      .map((section) => section.text.slice(0, 180));
    const integrations = allEvidence
      .filter((section) => /integration|api|slack|gmail|whatsapp|s3|postgres|redis/i.test(section.text))
      .map((section) => section.title);
    const contradictions = allEvidence
      .filter((section) => /however|but|conflict|contradict/i.test(section.text))
      .map((section) => section.title);
    const unknowns = allEvidence
      .filter((section) => /\?/.test(section.text) || /unknown|tbd|unclear|unresolved|later/i.test(section.text))
      .map((section) => section.title);
    const actors = allEvidence
      .filter((section) => /actor|user|client|manager|dev/i.test(section.text))
      .map((section) => section.title);

    const documentEvidenceRefs: EvidenceRef[] = allSections.slice(0, 16).map((section) => ({
      documentId: section.documentId,
      documentVersionId: section.documentVersionId,
      sectionId: section.sectionId,
      excerpt: section.text.slice(0, 220)
    }));
    const contextEvidenceRefs: EvidenceRef[] = manualContextSections.slice(0, 8).map((section) => ({
      contextId: section.contextId,
      contextChunkId: section.contextChunkId,
      excerpt: section.text.slice(0, 220)
    }));
    const evidenceRefs = [...documentEvidenceRefs, ...contextEvidenceRefs].slice(0, 20);

    return {
      projectSummary: unique([
        ...readyVersions.map((version) => version.document.title),
        ...manualContextSections.map((section) => section.title)
      ]).join(", "),
      actors: unique(actors),
      features: unique(features),
      constraints: unique(constraints),
      integrations: unique(integrations),
      contradictions: unique(contradictions),
      unknowns: unique(unknowns),
      risks: unique([...unknowns, ...contradictions]).slice(0, 8),
      sourceConfidence: Math.min(1, 0.35 + readyVersions.length * 0.15 + manualContextSections.length * 0.05),
      evidenceRefs
    };
  }

  private buildClarifiedBriefFallback(sourcePackage: ReturnType<typeof sourcePackageSchema.parse>) {
    return {
      summary: sourcePackage.projectSummary,
      targetUsers: sourcePackage.actors,
      flows: sourcePackage.features.slice(0, 10),
      scope: sourcePackage.features,
      constraints: sourcePackage.constraints,
      integrations: sourcePackage.integrations,
      unresolvedDecisions: sourcePackage.unknowns,
      assumptions:
        sourcePackage.contradictions.length > 0
          ? sourcePackage.contradictions
          : ["No assumption was accepted beyond what the source package could support."],
      risks: sourcePackage.risks,
      evidenceRefs: sourcePackage.evidenceRefs
    };
  }

  private buildBrainGraphFallback(clarifiedBrief: ReturnType<typeof clarifiedBriefSchema.parse>) {
    const sharedSectionIds = clarifiedBrief.evidenceRefs
      .map((ref) => ref.sectionId)
      .filter((value): value is string => Boolean(value));

    const moduleNodes = clarifiedBrief.scope.map((item, index) => ({
      nodeKey: `module-${index + 1}`,
      nodeType: "module" as const,
      title: item,
      summary: item,
      status: "active" as const,
      priority: "medium" as const,
      linkedSectionIds: sharedSectionIds
    }));
    const flowNodes = clarifiedBrief.flows.map((item, index) => ({
      nodeKey: `flow-${index + 1}`,
      nodeType: "flow" as const,
      title: item,
      summary: item,
      status: "active" as const,
      priority: "high" as const,
      linkedSectionIds: sharedSectionIds
    }));
    const constraintNodes = clarifiedBrief.constraints.map((item, index) => ({
      nodeKey: `constraint-${index + 1}`,
      nodeType: "constraint" as const,
      title: item.slice(0, 80),
      summary: item,
      status: "active" as const,
      priority: "high" as const,
      linkedSectionIds: sharedSectionIds
    }));
    const unresolvedNodes = clarifiedBrief.unresolvedDecisions.map((item, index) => ({
      nodeKey: `unknown-${index + 1}`,
      nodeType: "unknown" as const,
      title: item,
      summary: item,
      status: "unresolved" as const,
      linkedSectionIds: sharedSectionIds
    }));
    const integrationNodes = clarifiedBrief.integrations.map((item, index) => ({
      nodeKey: `integration-${index + 1}`,
      nodeType: "integration" as const,
      title: item,
      summary: item,
      status: "active" as const,
      priority: "medium" as const,
      linkedSectionIds: sharedSectionIds
    }));

    return {
      nodes: [...moduleNodes, ...flowNodes, ...constraintNodes, ...integrationNodes, ...unresolvedNodes],
      edges: [
        ...flowNodes.flatMap((flowNode) =>
          moduleNodes.slice(0, 3).map((moduleNode) => ({
            fromNodeKey: flowNode.nodeKey,
            toNodeKey: moduleNode.nodeKey,
            edgeType: "depends_on" as const
          }))
        ),
        ...constraintNodes.flatMap((constraintNode) =>
          moduleNodes.slice(0, 3).map((moduleNode) => ({
            fromNodeKey: constraintNode.nodeKey,
            toNodeKey: moduleNode.nodeKey,
            edgeType: "supported_by" as const
          }))
        ),
        ...integrationNodes.flatMap((integrationNode) =>
          moduleNodes.slice(0, 2).map((moduleNode) => ({
            fromNodeKey: integrationNode.nodeKey,
            toNodeKey: moduleNode.nodeKey,
            edgeType: "relates_to" as const
          }))
        )
      ],
      criticalPaths: flowNodes.map((node) => node.nodeKey),
      riskyAreas: clarifiedBrief.risks,
      unresolvedAreas: clarifiedBrief.unresolvedDecisions
    };
  }

  private buildProductBrainFallback(input: {
    sourcePackage: ReturnType<typeof sourcePackageSchema.parse>;
    clarifiedBrief: ReturnType<typeof clarifiedBriefSchema.parse>;
    acceptedChanges: Array<{ id: string; title: string } & Parameters<typeof proposalEvidenceText>[0]>;
    acceptedDecisions: Array<{ id: string; title: string; statement: string }>;
  }) {
    return {
      whatTheProductIs: input.clarifiedBrief.summary,
      whoItIsFor: input.clarifiedBrief.targetUsers,
      mainFlows: input.clarifiedBrief.flows,
      modules: input.sourcePackage.features,
      constraints: input.clarifiedBrief.constraints,
      integrations: input.clarifiedBrief.integrations,
      unresolvedAreas: input.clarifiedBrief.unresolvedDecisions,
      acceptedDecisions: input.acceptedDecisions.map((decision) => ({
        decisionId: decision.id,
        title: decision.title,
        statement: decision.statement
      })),
      recentAcceptedChanges: input.acceptedChanges.flatMap(proposal => {
        const summary = proposalEvidenceText(proposal);
        return summary === null ? [] : [{ proposalId: proposal.id, title: proposal.title, summary }];
      }),
      evidenceRefs: input.clarifiedBrief.evidenceRefs
    };
  }

  private async materializeGraph(
    tx: Prisma.TransactionClient,
    projectId: string,
    artifactVersionId: string,
    graph: ReturnType<typeof brainGraphSchema.parse>
  ) {
    if (await tx.brainNode.count({ where: { artifactVersionId } })) return;
    const nodeIdByKey = new Map<string, string>();
    const validSectionIds = new Set(
      (
        await tx.documentSection.findMany({
          where: {
            projectId,
            id: {
              in: unique(graph.nodes.flatMap((node) => node.linkedSectionIds))
            }
          },
          select: { id: true }
        })
      ).map((section) => section.id)
    );

    for (const node of graph.nodes) {
      const created = await tx.brainNode.create({
        data: {
          artifactVersionId,
          projectId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType as BrainNodeType,
          title: node.title,
          summary: node.summary,
          status: node.status,
          priority: node.priority,
          metadataJson: { linkedSectionIds: node.linkedSectionIds }
        }
      });
      nodeIdByKey.set(node.nodeKey, created.id);

      for (const sectionId of node.linkedSectionIds) {
        if (!validSectionIds.has(sectionId)) {
          continue;
        }

        await tx.brainSectionLink.create({
          data: {
            projectId,
            artifactVersionId,
            brainNodeId: created.id,
            documentSectionId: sectionId,
            relationship: node.status === "unresolved" ? "clarifies" : "supports"
          }
        });
      }
    }

    for (const edge of graph.edges) {
      const fromNodeId = nodeIdByKey.get(edge.fromNodeKey);
      const toNodeId = nodeIdByKey.get(edge.toNodeKey);
      if (!fromNodeId || !toNodeId) {
        continue;
      }

      await tx.brainEdge.create({
        data: {
          artifactVersionId,
          projectId,
          fromNodeId,
          toNodeId,
          edgeType: edge.edgeType
        }
      });
    }
  }

  private async createAcceptedArtifact(
    projectId: string,
    artifactType: ArtifactType,
    payload: unknown,
    evidenceRefs: EvidenceRef[],
    createdBy: string | null | undefined,
    signature: string,
    inputs: LineageRef[],
    tx: Prisma.TransactionClient,
    issued?: ClaimedRefresh
  ): Promise<AcceptedArtifactResult> {
    await lockBrainRefresh(tx, issued);
    const __lineage = artifactType === "source_package"
      ? await sealSourcePackageLineage(tx, projectId, createdBy ?? null, inputs)
      : createdBy ? await sealLineage(tx, projectId, createdBy, inputs)
        : await sealProjectLineage(tx, projectId, inputs);
    const latestAccepted = await tx.artifactVersion.findFirst({
      where: { projectId, artifactType, status: "accepted" },
      orderBy: { versionNumber: "desc" }
    });

    if (latestAccepted?.changeSummary === signature &&
        lineageDigest(readLineage(latestAccepted.payloadJson)) === lineageDigest(__lineage.refs) &&
        lineageDigest(withoutLineage(latestAccepted.payloadJson)) === lineageDigest(payload)) {
      return { artifact: latestAccepted, created: false };
    }

    const latestAny = await tx.artifactVersion.findFirst({
      where: { projectId, artifactType },
      orderBy: { versionNumber: "desc" },
      select: { id: true, versionNumber: true }
    });

    if (latestAccepted && __lineage.refs.some(ref => ref.kind === "artifact" && ref.id === latestAccepted.id)) {
      throw unavailableEvidence();
    }
    await tx.artifactVersion.updateMany({
      where: { projectId, artifactType, status: "accepted" },
      data: { status: "superseded" }
    });

    const artifact = await tx.artifactVersion.create({
      data: {
        projectId,
        artifactType,
        versionNumber: (latestAny?.versionNumber ?? 0) + 1,
        parentVersionId: latestAny?.id ?? null,
        status: "accepted",
        payloadJson: { ...(payload as object), __lineage },
        sourceRefsJson: evidenceRefs as object,
        changeSummary: signature,
        createdBy: createdBy ?? null,
        acceptedAt: new Date()
      }
    });

    await tx.socratesSuggestion.deleteMany({
      where: {
        session: {
          projectId
        }
      }
    });

    return { artifact, created: true };
  }

  private async enqueue(name: BrainStage["name"], payload: BrainStage["payload"], idempotencyKey: string, issued?: ClaimedRefresh) {
    await issueBrainRefresh(this.prisma, this.jobs, { name, payload, idempotencyKey },
      issued?.claim ? { parent: { prisma: this.prisma, issued } } : {});
  }

  private async startJob(jobType: JobName, idempotencyKey: string, payload: unknown, db: Prisma.TransactionClient = this.prisma) {
    await db.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "running",
        payloadJson: payload as object,
        startedAt: new Date(),
        finishedAt: null,
        lastError: null,
        attemptCount: {
          increment: 1
        }
      },
      create: {
        jobType,
        status: "running",
        idempotencyKey,
        payloadJson: payload as object,
        startedAt: new Date(),
        attemptCount: 1
      }
    });
  }

  private async finishJob(jobType: JobName, idempotencyKey: string) {
    await this.prisma.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "completed",
        finishedAt: new Date(),
        lastError: null
      },
      create: {
        jobType,
        status: "completed",
        idempotencyKey,
        finishedAt: new Date()
      }
    });
  }

  private async failJob(jobType: JobName, idempotencyKey: string, error: unknown) {
    await this.prisma.jobRun.upsert({
      where: { idempotencyKey },
      update: {
        jobType,
        status: "failed",
        finishedAt: new Date(),
        lastError: workerErrorCode(error)
      },
      create: {
        jobType,
        status: "failed",
        idempotencyKey,
        finishedAt: new Date(),
        lastError: workerErrorCode(error)
      }
    });
  }

  private async getLatestAcceptedArtifact(projectId: string, artifactType: ArtifactType, db: Prisma.TransactionClient = this.prisma) {
    return db.artifactVersion.findFirst({
      where: { projectId, artifactType, status: "accepted" },
      orderBy: { versionNumber: "desc" }
    });
  }

  private computeHash(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  }

  private async sourceSelection(db: Prisma.TransactionClient, projectId: string) {
    const [sourceVersions, manualContextChunks] = await Promise.all([
      this.getCurrentSourceDocumentVersions(db, projectId),
      this.getActiveManualContextChunks(db, projectId)
    ]);
    const documents = sourceVersions.map((version) => ({
      id: version.id,
      checksumSha256: version.checksumSha256,
      parseRevision: version.parseRevision,
      processedAt: version.processedAt?.toISOString() ?? null
    }));
    const signature = this.computeHash(
      {
        documents,
        manualContext: manualContextChunks.map((chunk) => ({
          id: chunk.id,
          contextEntryId: chunk.contextEntryId,
          updatedAt: chunk.updatedAt.toISOString(),
          bodyHash: chunk.contextEntry.bodyHash
        }))
      }
    );
    return { sourceVersions, manualContextChunks, signature, documents };
  }

  private async getActiveManualContextChunks(db: Prisma.TransactionClient, projectId: string) {
    if (!("projectContextChunk" in db)) {
      return [];
    }
    // Form the quota from authorized, reproducible chunks. A page of stale
    // or private excerpts must not starve the project of valid context.
    const readPage = (skip: number) => db.projectContextChunk.findMany({
      where: {
        projectId,
        contextEntry: { projectId, status: "active", deletedAt: null }
      },
      include: { contextEntry: { include: contextIndexInclude } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 60, skip
    });
    const visible: Awaited<ReturnType<typeof readPage>> = [];
    const seen = new Set<string>();
    for (let skip = 0; visible.length < 60; skip += 60) {
      const chunks = await readPage(skip);
      const unseen = chunks.filter(row => !seen.has(row.id));
      if (!unseen.length) break;
      for (const row of unseen) seen.add(row.id);
      visible.push(...await primarySourceRows(db, projectId, unseen.filter(currentContextChunk), row =>
        ({ kind: "project_context", id: row.contextEntryId, hash: row.contextEntry.bodyHash })));
      if (chunks.length < 60) break;
    }
    return visible.slice(0, 60);
  }

  private async getCurrentSourceDocumentVersions(db: Prisma.TransactionClient, projectId: string) {
    // Avoid materializing the full Prisma result and parameter list while
    // members are reading the project. Keep the document order across pages.
    const pageSize = 512;
    const result: Awaited<ReturnType<BrainService["sourcePage"]>>["rows"] = [];
    let cursor: string | undefined;
    do {
      const page = await this.sourcePage(db, projectId, pageSize, cursor);
      result.push(...page.rows);
      checkSourcePackageSize(result.length);
      if (page.next && page.next === cursor) throw unavailableEvidence();
      cursor = page.next;
    } while (cursor);
    return result;
  }

  private async sourcePage(db: Prisma.TransactionClient, projectId: string, take: number, after?: string) {
    const documents = await db.document.findMany({
      where: {
        projectId,
        archivedAt: null,
        currentVersionId: { not: null }
      },
      select: {
        id: true,
        title: true,
        kind: true,
        currentVersionId: true
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take, ...(after ? { cursor: { id: after }, skip: 1 } : {})
    });
    const next = documents.length === take ? documents.at(-1)?.id : undefined;
    const currentVersionIds = unique(documents.map((document) => document.currentVersionId ?? ""));
    if (currentVersionIds.length === 0) return { rows: [], next };

    const versions = await db.documentVersion.findMany({
      where: {
        projectId,
        id: { in: currentVersionIds },
        status: { in: ["ready", "partial"] }
      },
      select: { id: true, documentId: true, checksumSha256: true, parseRevision: true, processedAt: true },
      orderBy: { createdAt: "asc" }
    });
    const eligible = await primarySourceRows(db, projectId, versions, v =>
      ({ kind: "document_version", id: v.id, revision: v.parseRevision, hash: v.checksumSha256 }));
    const versionById = new Map(eligible.map((version) => [version.id, version]));

    const rows = documents.flatMap((document) => {
      const version = document.currentVersionId ? versionById.get(document.currentVersionId) : null;
      if (!version || version.documentId !== document.id) return [];
      return [
        {
          ...version,
          document: {
            id: document.id,
            title: document.title,
            kind: document.kind
          }
        }
      ];
    });
    return { rows, next };
  }

  private async buildProductBrainSignature(
    projectId: string,
    input?: {
      sourcePackageId: string;
      clarifiedBriefId: string;
      graphId: string;
      acceptedChanges: Array<{ id: string; updatedAt: Date; acceptedAt: Date | null }>;
      acceptedDecisions: Array<{ id: string; updatedAt: Date; acceptedAt: Date | null }>;
    },
    db: Prisma.TransactionClient = this.prisma
  ) {
    const resolved =
      input ??
      (async () => {
        // The signature uses artifact identities only. Publishing still reads
        // and seals each complete payload in the authority transaction.
        const latestId = (artifactType: ArtifactType) => db.artifactVersion.findFirst({
          where: { projectId, artifactType, status: "accepted" },
          orderBy: { versionNumber: "desc" },
          select: { id: true }
        });
        const [sourcePackage, clarifiedBrief, graph, acceptedChanges, acceptedDecisions] = await Promise.all([
          latestId("source_package"),
          latestId("clarified_brief"),
          latestId("brain_graph"),
          db.specChangeProposal.findMany({
            where: { projectId, status: "accepted" as ProposalStatus },
            select: { id: true, updatedAt: true, acceptedAt: true }
          }),
          db.decisionRecord.findMany({
            where: { projectId, status: "accepted" },
            select: { id: true, updatedAt: true, acceptedAt: true }
          })
        ]);

        if (!sourcePackage || !clarifiedBrief || !graph) {
          throw new AppError(400, "Missing prerequisite artifacts", "brain_prerequisites_missing");
        }

        return {
          sourcePackageId: sourcePackage.id,
          clarifiedBriefId: clarifiedBrief.id,
          graphId: graph.id,
          acceptedChanges,
          acceptedDecisions
        };
      })();

    const state = await resolved;
    return this.computeHash({
      sourcePackageId: state.sourcePackageId,
      clarifiedBriefId: state.clarifiedBriefId,
      graphId: state.graphId,
      acceptedChanges: state.acceptedChanges.slice().sort((a, b) => a.id.localeCompare(b.id)).map((proposal) => ({
        id: proposal.id,
        updatedAt: proposal.updatedAt.toISOString(),
        acceptedAt: proposal.acceptedAt?.toISOString() ?? null
      })),
      acceptedDecisions: state.acceptedDecisions.slice().sort((a, b) => a.id.localeCompare(b.id)).map((decision) => ({
        id: decision.id,
        updatedAt: decision.updatedAt.toISOString(),
        acceptedAt: decision.acceptedAt?.toISOString() ?? null
      }))
    });
  }

  private async getCurrentSectionsForVersions(
    db: Prisma.TransactionClient, projectId: string, versions: Array<{ documentVersionId: string; parseRevision: number }>
  ) {
    if (!versions.length) return [];
    const byRevision = new Map<number, string[]>();
    for (const { documentVersionId, parseRevision } of versions) {
      const ids = byRevision.get(parseRevision);
      if (ids) ids.push(documentVersionId);
      else byRevision.set(parseRevision, [documentVersionId]);
    }
    const sections = await db.documentSection.findMany({
      where: { projectId, OR: [...byRevision].map(([parseRevision, ids]) => ({
        parseRevision, documentVersionId: { in: ids }
      })) },
      select: { id: true, documentVersionId: true, parseRevision: true, anchorText: true, normalizedText: true },
      orderBy: {
        orderIndex: "asc"
      }
    });

    const parseRevisionByVersion = new Map(versions.map((item) => [item.documentVersionId, item.parseRevision]));
    return sections.filter(
      (section) => parseRevisionByVersion.get(section.documentVersionId) === section.parseRevision
    );
  }

  private async filterEvidenceRefsForClient(projectId: string, actorUserId: string, evidenceRefs: EvidenceRef[]) {
    const documentIds = unique(evidenceRefs.flatMap(ref => ref.documentId && !ref.contextId ? [ref.documentId] : []));
    if (!documentIds.length) return [];
    const rows = await this.prisma.document.findMany({
      where: { projectId, archivedAt: null, visibility: "shared_with_client", id: { in: documentIds } },
      select: { id: true, currentVersionId: true }
    });
    const versions = rows.flatMap(row => row.currentVersionId ? [row.currentVersionId] : []);
    if (!versions.length) return [];
    const sections = await this.prisma.documentSection.findMany({
      where: { projectId, documentVersionId: { in: versions } },
      select: { id: true, documentVersionId: true, normalizedText: true }, orderBy: { orderIndex: "asc" }
    });
    const visible = await authorizeLineage(this.prisma, projectId, actorUserId,
      sections.map(row => [{ kind: "document_section", id: row.id }]));
    return evidenceRefs.flatMap(ref => {
      const doc = rows.find(row => row.id === ref.documentId);
      const section = doc && sections.find((row, i) => visible[i] && row.documentVersionId === doc.currentVersionId &&
        (!ref.sectionId || row.id === ref.sectionId) && (!ref.documentVersionId || row.documentVersionId === ref.documentVersionId) &&
        ref.excerpt && row.normalizedText.includes(ref.excerpt));
      if (!doc || !section || ref.contextId || ref.contextChunkId) return [];
      const start = section.normalizedText.indexOf(ref.excerpt);
      return [{ documentId: doc.id,
        ...(ref.documentVersionId ? { documentVersionId: section.documentVersionId } : {}),
        ...(ref.sectionId ? { sectionId: section.id } : {}),
        excerpt: section.normalizedText.slice(start, start + ref.excerpt.length) }];
    });
  }

  private async getClientSafeNodeIds(projectId: string, artifactVersionId: string, actor: string) {
    const links = await this.prisma.brainSectionLink.findMany({
      where: { projectId, artifactVersionId },
      include: {
        documentSection: {
          include: {
            documentVersion: {
              include: {
                document: true
              }
            }
          }
        }
      }
    });

    const visible = await authorizeLineage(this.prisma, projectId, actor, links.map(link => [{
      kind: "document_section", id: link.documentSectionId, hash: link.documentSection.documentVersionId,
      revision: link.documentSection.parseRevision
    }]));
    const visibilityByNodeId = new Map<string, Set<string>>();
    for (const [index, link] of links.entries()) {
      const visibilities = visibilityByNodeId.get(link.brainNodeId) ?? new Set<string>();
      visibilities.add(visible[index] ? link.documentSection.documentVersion.document.visibility : "internal");
      visibilityByNodeId.set(link.brainNodeId, visibilities);
    }

    const safeNodeIds = new Set<string>();
    for (const [nodeId, visibilities] of visibilityByNodeId.entries()) {
      if (visibilities.size > 0 && Array.from(visibilities).every((value) => value === "shared_with_client")) {
        safeNodeIds.add(nodeId);
      }
    }

    return safeNodeIds;
  }
}
