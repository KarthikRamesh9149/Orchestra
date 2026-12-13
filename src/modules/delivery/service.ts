import { manualReplacement, revisionIdentity, revisionRef } from "../../lib/retrieval/revision-identity.js";
import { proposalReviewDigest } from "../changes/decision-snapshot.js";
import { implementationLink, linkProof, linkProviders, providerSelect, verifyDeliveryWrite, type LinkedProvider } from "../fde-readiness/link-proof.js";
import { decisionLinkRef, authorizeRunHistory, authorizeDeliveryHistory, authorizeLineage, authorizeProjectLineage, readLineage, sealLineage, sealProjectLineage, unavailableEvidence, withoutLineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest, runIdentity, selectedDigest } from "../../lib/retrieval/lineage-digest.js";
import { projectionProposalSelect, requireProjectedChange } from "../brain/projection.js";
import { provenRunApprovals } from "../agent-context/run-approval.js";
import { projectEventRef } from "../project-ops/event-access.js";
import type { ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { hasRecordedApproval } from "../../lib/retrieval/source-access.js";
import { createHash } from "node:crypto";
import type { AgentRun, DecisionReceipt, FdeDecisionEngineeringLink, Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../app/errors.js";
import { ambiguousWording, resolveApprovalWording } from "../changes/approval-wording.js";
import { isBlockingSeverity, isPassingEvidence, isSuccessfulDeployment, sameRevision, runMatchesEvidence, isImplementationEvidence, isTestEvidence, isDeploymentEvidence } from "./evidence-policy.js";
import type { AuditService } from "../audit/service.js";
import type { AgentContextPackService } from "../agent-context/service.js";
import type { AgentQualityDriftService } from "../agent-context/quality-drift.service.js";
import type { AgentRunMemoryService } from "../agent-context/agent-runs.service.js";
import type { IntegrationManagementService } from "../integrations/integrations.service.js";
import type { ProjectService } from "../projects/service.js";
import type { AgentPreflightInput } from "./schemas.js";
import type {
  AgentPreflight,
  BriefItem,
  ContextHealth,
  ContextHealthComponent,
  DecisionDeliveryTrace,
  DecisionReceiptContent,
  DecisionReceiptDto,
  DeliveryEvidence,
  DeliveryOverview,
  DeliveryTraceStep,
  HealthState,
  ReleaseTruth,
  ReleaseTruthItem,
  WeeklyBriefContent,
  WeeklyBriefDto
} from "./types.js";

type Actor = { userId: string; orgId: string };
type IntegrationStatus = Awaited<ReturnType<IntegrationManagementService["getProjectIntegrationStatus"]>>;

const RELEASE_OBSERVATION_LIMIT = 25;
const RELEASE_CANDIDATE_EVIDENCE_LIMIT = 100;
const RELEASE_CANDIDATE_MAX_AGE_MS = 30 * 86_400_000;
const REQUIRED_RECEIPT_STEPS = new Set<DeliveryTraceStep["key"]>([
  "evidence_received",
  "change_proposed",
  "human_approved",
  "product_brain_updated",
  "implementation_recorded",
  "tests_passed",
  "deployment_observed",
  "implementation_verified"
]);

// A normal publication can supersede an acknowledgement. Verify both
// publications independently. Only the current one can earn delivery credit.
async function projectedBrain(db: Prisma.TransactionClient, projectId: string, actor: Actor,
  proposal: Parameters<typeof requireProjectedChange>[1] & { acceptedBrainVersionId: string | null }) {
  const id = proposal.acceptedBrainVersionId;
  if (!id || !hasRecordedApproval(proposal)) return null;
  const wording = resolveApprovalWording(proposal);
  if (wording.ambiguous) return null;
  const select = { id: true, artifactType: true, status: true, acceptedAt: true, payloadJson: true } as const;
  const original = await db.artifactVersion.findFirst({ where: { id, projectId }, select });
  if (!original || original.id !== id || original.artifactType !== "product_brain" ||
      !original.acceptedAt || !["accepted", "superseded"].includes(original.status)) return null;
  const current = original.status === "accepted" ? original : await db.artifactVersion.findFirst({
    where: { projectId, artifactType: "product_brain", status: "accepted" }, orderBy: { versionNumber: "desc" }, select
  });
  if (current?.artifactType !== "product_brain" || current.status !== "accepted" || !current.acceptedAt) return null;
  try {
    requireProjectedChange(original.payloadJson, proposal);
    if (current !== original) requireProjectedChange(current.payloadJson, proposal);
  } catch (error) {
    if (error instanceof AppError && error.code === "proposal_projection_mismatch") return null;
    throw error;
  }
  if (current !== original && !await authorizeDeliveryHistory(db, projectId, actor.userId, proposal.id, original)) return null;
  const ref = { kind: "artifact", id: current.id, hash: lineageDigest(current.payloadJson) };
  const [readable, shared] = await Promise.all([
    authorizeLineage(db, projectId, actor.userId, [[ref]]), authorizeProjectLineage(db, projectId, [[ref]])
  ]);
  if (!readable[0] || !shared[0]) return null;
  return { ref, original, acceptedAt: current.acceptedAt, replacement: wording.explicit ?? undefined };
}

type BrainProjection = NonNullable<Awaited<ReturnType<typeof projectedBrain>>>;
type TraceInputs = { sources: LineageRef[]; brain?: BrainProjection };

export class DeliveryIntelligenceService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projectService: ProjectService,
    private readonly auditService: AuditService,
    private readonly integrationManagementService: IntegrationManagementService,
    private readonly agentContextPackService: AgentContextPackService,
    private readonly agentRunMemoryService: AgentRunMemoryService,
    private readonly agentQualityDriftService: AgentQualityDriftService
  ) {}

  async getOverview(projectId: string, actor: Actor, _refresh = false): Promise<DeliveryOverview> {
    await this.ensureInternalAccess(projectId, actor);
    // Mixed provider, private and derived sources can change independently.
    // Never reuse an authorization result from another request or session.
    return this.buildOverview(projectId, actor);
  }

  private async visible<T>(db: Prisma.TransactionClient, projectId: string, actor: Actor, rows: T[], refs: (row:T) => LineageRef[], shared = false) {
    const groups = rows.map(refs);
    const [allowed, project] = await Promise.all([
      authorizeLineage(db, projectId, actor.userId, groups),
      shared ? authorizeProjectLineage(db, projectId, groups) : null
    ]);
    return rows.filter((_, i) => allowed[i] && (!project || project[i]));
  }

  private async observedRuns(db: Prisma.TransactionClient, projectId: string, actor: Actor, rows: AgentRun[]) {
    const allowed = await authorizeRunHistory(db, projectId, actor.userId, rows.map(deliveryRunRef));
    return rows.filter((_, index) => allowed[index]);
  }

  async getTrace(projectId: string, itemId: string, actor: Actor): Promise<DecisionDeliveryTrace> {
    await this.ensureInternalAccess(projectId, actor);
    return this.buildTrace(projectId, itemId, actor, { sources: [] });
  }

  private async buildTrace(projectId: string, itemId: string, actor: Actor, inputs: TraceInputs, db: Prisma.TransactionClient = this.prisma): Promise<DecisionDeliveryTrace> {
    const { sources } = inputs;
    const proposalId = proposalIdFromItem(itemId);
    if (!proposalId) return reviewOnlyTrace(projectId, itemId);
    const proposal = await db.specChangeProposal.findFirst({
      where: { id: proposalId, projectId },
      include: {
        links: true,
        decisionRecord: true,
        accepter: { select: { displayName: true } },
        decisionReceipt: true
      }
    });
    if (!proposal) throw new AppError(404, "Decision-to-delivery trace proposal not found", "delivery_trace_proposal_not_found");

    const proposalRef = {kind:"change_proposal",id:proposal.id};
    const decision = proposal.decisionRecord;
    const independent = decision && decision.projectId === projectId && decision.id === proposal.decisionRecordId && hasRecordedApproval(decision);
    const [current, session] = await authorizeLineage(db, projectId, actor.userId, [
      [proposalRef], [{kind:"project",id:projectId}]
    ]);
    if (!session || !current && !hasRecordedApproval(proposal) && !independent) throw unavailableEvidence();
    if (!current) {
      const wording = resolveApprovalWording(proposal);
      const approvedText = hasRecordedApproval(proposal) && !wording.ambiguous ? wording.explicit : null;
      const showDecision = independent && !approvedText;
      const history = showDecision ? decision.statement : approvedText ?? "Approved wording is unavailable.";
      const issued = proposal.decisionReceipt;
      if (issued && (issued.orgId !== actor.orgId || issued.projectId !== projectId || issued.proposalId !== proposal.id))
        throw unavailableEvidence();
      return {
        id: "trace:"+proposal.id, projectId, proposalId:proposal.id, decisionRecordId:independent ? decision.id : null,
        evidenceRestricted:true,
        title:showDecision ? decision.title : proposal.title, status:"in_delivery", completedSteps:1,applicableSteps:1,
        receiptEligible:false,receiptBlockers:["Supporting evidence is unavailable."], receipt:null,
        ...(issued ? {restrictedReceipt: restrictedReceipt(issued)} : {}),
        steps:[step("human_approved","Historical approval","complete",history,[],null,
          (showDecision ? decision.acceptedAt : proposal.acceptedAt)?.toISOString() ?? null)],
        generatedAt:new Date().toISOString(),limitations:["Only the independently approved wording remains available."]
      };
    }
    sources.push(proposalRef);
    if (independent) sources.push({kind:"decision_record", id:decision.id});
    const brain = await projectedBrain(db, projectId, actor, proposal);
    if (brain) {
      inputs.brain = brain;
      sources.push(brain.ref);
    }
    const referenceFilters: Prisma.AgentContextPackSourceWhereInput[] = [
      { sourceRefType: "change_proposal", sourceRefId: proposal.id },
      ...(independent ? [{ sourceRefType: "decision_record", sourceRefId: decision.id }] : [])
    ];
    const [state, rawRevisions, rawPacks, rawLinks, rawRuns] = await Promise.all([
      db.truthInboxItemState.findUnique({
        where: { projectId_sourceType_sourceId: { projectId, sourceType: "proposal", sourceId: proposal.id } },
        select: { assignedUserId:true, sourceFingerprint:true, updatedAt:true }
      }),
      db.liveDocSectionRevision.findMany({
        where: { projectId, proposalId: proposal.id, eventType: "proposal_accepted" },
        select: revisionIdentity,
        orderBy: { createdAt: "desc" },
        take: 25
      }),
      db.agentContextPackSource.findMany({
        where: { projectId, OR: referenceFilters, pack: { is: { status: "active", deletedAt: null } } },
        select: { pack: { select: { id: true, title: true, generatedAt: true, status: true } } },
        orderBy: { createdAt: "desc" },
        take: 25
      }),
      independent ? db.fdeDecisionEngineeringLink.findMany({
        where: { orgId: actor.orgId, projectId, decisionId: decision.id, archivedAt: null,
          relationshipType: "implements_decision", confidence: "exact_link" },
        orderBy: { updatedAt: "desc" },
        take: 101
      }) : Promise.resolve([]),
      db.agentRun.findMany({
        where: { projectId, status: { notIn: ["archived", "deleted"] } },
        orderBy: { updatedAt: "desc" },
        take: 50
      })
    ]);

    const [revisions, packSources, recentRuns, links] = await Promise.all([
      this.visible(db, projectId, actor, rawRevisions.filter(row => row.eventType === "proposal_accepted" &&
        row.proposalId === proposal.id && row.projectId === projectId), row => [revisionRef(row)]),
      this.visible(db,projectId, actor, rawPacks, row => [{kind:"agent_pack",id:row.pack.id}]),
      this.observedRuns(db, projectId, actor, rawRuns),
      this.visible(db,projectId,actor,rawLinks.filter(row => implementationLink(row) &&
        row.orgId===actor.orgId && row.projectId===projectId && row.decisionId===proposal.decisionRecordId),
        row=>[decisionLinkRef(row)],true)
    ]);
    const packIds = new Set(packSources.map((source) => source.pack.id));
    const linkedRuns = recentRuns.filter((run) => run.contextPackId && packIds.has(run.contextPackId));
    const acceptedRuns = await provenRunApprovals(db, actor.orgId, projectId, linkedRuns);
    const verified = await qualifyingEvidence(db,projectId,actor.orgId,links,acceptedRuns);
    const authoritativeEvidence = verified.evidence;
    // Historical observations may accompany a verified run in this pack.
    // Only the independently reviewed, provider-matched rows can be sealed.
    const supportingRuns = acceptedRuns.filter(run => authoritativeEvidence.some(item => runMatchesEvidence(run,item)));
    sources.push(
      ...packSources.map(row => ({kind:"agent_pack",id:row.pack.id})),
      ...supportingRuns.map(deliveryRunRef),
      ...verified.links.map(decisionLinkRef)
    );
    const implementationEvidence = authoritativeEvidence.filter(isImplementationEvidence);
    const testEvidence = authoritativeEvidence.filter(isTestEvidence);
    const passingTests = testEvidence.filter(isPassingEvidence);
    const deploymentEvidence = authoritativeEvidence.filter(isDeploymentEvidence);
    const successfulDeployments = deploymentEvidence.filter((item) => isSuccessfulDeployment(item));
    // Opaque external strings have no current permission or integrity witness.
    const externalEvidence: DeliveryEvidence[] = proposal.links.filter(link => link.linkType === "document_section").map(link => ({
      id: "source:document_section:" + link.linkRefId, label:"Document section",detail:"Verified source section",
      status:"linked",occurredAt:link.createdAt.toISOString(),openTarget:{targetType:"document_section",targetRef:{documentSectionId:link.linkRefId}}
    }));
    const linkedSourceEvidence: DeliveryEvidence[] = proposal.links.filter((link) => link.linkType === "message" || link.linkType === "thread").map((link) => ({
      id: `source:${link.linkType}:${link.linkRefId}`,
      label: `${humanize(String(link.linkType))} evidence`,
      detail: "Persisted source reference",
      status: "linked",
      occurredAt: link.createdAt.toISOString(),
      openTarget: { targetType: String(link.linkType), targetRef: { [`${String(link.linkType)}Id`]: link.linkRefId } }
    } satisfies DeliveryEvidence));
    const sourceEvidence = [...linkedSourceEvidence, ...externalEvidence];
    const owner = state?.assignedUserId && state.sourceFingerprint === proposalReviewDigest(proposal)
      ? await db.projectMember.findFirst({
      where: {projectId, userId:state.assignedUserId, isActive:true, user:{isActive:true,
        organizationMemberships:{some:{organizationId:actor.orgId,isActive:true}}}},
      select: {id:true,user:{select:{displayName:true}}}
    }) : null;
    if (owner) sources.push({kind:"member",id:owner.id});
    const ownerEvidence: DeliveryEvidence[] = state && owner ? [{
      id: `owner:${state.assignedUserId}`,
      label: owner.user.displayName,
      detail: null,
      status: "assigned",
      occurredAt: state.updatedAt.toISOString(),
      openTarget: null
    }] : [];
    const contextEvidence: DeliveryEvidence[] = packSources.map((source) => ({
      id: `context-pack:${source.pack.id}`,
      label: source.pack.title,
      detail: "Evidence-backed agent context pack",
      status: source.pack.status,
      occurredAt: source.pack.generatedAt.toISOString(),
      openTarget: { targetType: "agent_context_pack", targetRef: { contextPackId: source.pack.id } }
    }));
    const runEvidence: DeliveryEvidence[] = linkedRuns.map((run) => ({
      id: `agent-run:${run.id}`,
      label: run.taskTitle,
      detail: run.prUrl ?? run.commitSha ?? run.outputSummary,
      status: (run.status === "accepted" || run.humanReviewResult === "accepted") && !acceptedRuns.includes(run)
        ? "unverified_review" : `${run.status}:${run.humanReviewResult}`,
      occurredAt: run.updatedAt.toISOString(),
      openTarget: { targetType: "agent_run", targetRef: { agentRunId: run.id } }
    }));
    const revisionEvidence: DeliveryEvidence[] = revisions.map((revision) => ({
      id: `live-doc-revision:${revision.id}`,
      label: revision.changeSummary ?? humanize(revision.sectionKey),
      detail: humanize(String(revision.eventType)),
      status: "recorded",
      occurredAt: revision.createdAt.toISOString(),
      openTarget: { targetType: "live_doc_section", targetRef: { sectionKey: revision.sectionKey, revisionId: revision.id } }
    }));
    const approved = hasRecordedApproval(proposal) && (!proposal.decisionRecordId || !!independent);
    const passingAcceptedRuns = acceptedRuns.filter((run) => ["passed", "success", "succeeded"].includes(run.testStatus ?? "") &&
      passingTests.some(check => runMatchesEvidence(run,check)));
    const passingRunEvidence = passingAcceptedRuns.map((run) => ({
      id: `agent-run:${run.id}`,
      label: run.taskTitle,
      detail: run.prUrl ?? run.commitSha ?? run.outputSummary,
      status: `${run.status}:${run.humanReviewResult}:${run.testStatus ?? "unknown"}`,
      occurredAt: run.updatedAt.toISOString(),
      openTarget: { targetType: "agent_run", targetRef: { agentRunId: run.id } }
    } satisfies DeliveryEvidence));
    const hasPassingTests = passingTests.length > 0;
    const verifiedRuns = acceptedRuns.filter(run => successfulDeployments.some((deployment) =>
      passingTests.some((check) => sameRevision(check, deployment))
      && implementationEvidence.some((implementation) => sameRevision(implementation, deployment))
      && runMatchesEvidence(run, deployment)
    ));
    const hasVerifiedImplementation = verifiedRuns.length > 0;
    const steps: DeliveryTraceStep[] = [
      step("evidence_received", "Evidence received", sourceEvidence.length > 0 ? "complete" : "blocked", sourceEvidence.length ? `${sourceEvidence.length} source record(s) are linked.` : "No source evidence is linked.", sourceEvidence, sourceEvidence.length > 0 ? null : "Link source evidence before review.", sourceEvidence[0]?.occurredAt ?? proposal.createdAt.toISOString()),
      step("change_proposed", "Change proposed", "complete", proposal.summary, [{ id: `proposal:${proposal.id}`, label: proposal.title, detail: proposal.summary, status: proposal.status, occurredAt: proposal.createdAt.toISOString(), openTarget: { targetType: "change_proposal", targetRef: { proposalId: proposal.id } } }], null, proposal.createdAt.toISOString()),
      step("human_approved", "Human approved", approved ? "complete" : proposal.status === "rejected" ? "blocked" : "pending", approved ? `Approved by ${proposal.accepter?.displayName ?? "an authorized truth approver"}.` : proposal.status === "rejected" ? "The proposed change was rejected." : "An authorized truth decision is still required.", [], approved || proposal.status === "rejected" ? null : "Accept or reject the proposal through the Truth Inbox.", proposal.acceptedAt?.toISOString() ?? null, proposal.accepter?.displayName ?? null),
      step("product_brain_updated", "Product Brain updated", brain ? "complete" : approved ? "blocked" : "pending",
        brain ? "The accepted Product Brain includes this approved change." : "The approved change could not be verified in the Product Brain.",
        brain ? [{ id: `brain:${brain.ref.id}`, label: "Accepted Product Brain version", detail: null, status: "accepted",
          occurredAt: brain.acceptedAt.toISOString(), openTarget: { targetType: "product_brain", targetRef: { artifactVersionId: brain.ref.id } } }] : [],
        brain ? null : "Update accepted truth through the authorized proposal workflow.", brain?.acceptedAt.toISOString() ?? null),
      step("live_doc_updated", "Live Doc updated", revisionEvidence.length ? "complete" : "not_applicable", revisionEvidence.length ? `${revisionEvidence.length} linked Live Doc revision(s) are recorded.` : "No Live Doc section is recorded as affected.", revisionEvidence, null, revisionEvidence[0]?.occurredAt ?? null),
      step("owner_assigned", "Owner assigned", ownerEvidence.length ? "complete" : "pending", ownerEvidence.length ? "A delivery owner is assigned." : "No delivery owner is assigned.", ownerEvidence, ownerEvidence.length ? null : "Assign an owner in the Truth Inbox.", ownerEvidence[0]?.occurredAt ?? null, owner?.user.displayName ?? null),
      step("context_generated", "Agent or human context generated", contextEvidence.length ? "complete" : "pending", contextEvidence.length ? `${contextEvidence.length} context pack(s) are linked.` : "No context pack is linked to this change.", contextEvidence, contextEvidence.length ? null : "Run Agent Preflight before implementation.", contextEvidence[0]?.occurredAt ?? null),
      step("implementation_recorded", "Implementation recorded", implementationEvidence.length ? "complete" : approved ? "blocked" : "pending", implementationEvidence.length ? "Implementation evidence is linked to the approved decision." : "No verified implementation link matches the accepted decision.", [...implementationEvidence, ...runEvidence], implementationEvidence.length ? null : "Link the implementation to this decision with an exact target and supporting GitHub evidence.", latestDate(implementationEvidence)),
      step("tests_passed", "Tests passed", hasPassingTests ? "complete" : approved ? "blocked" : "pending", hasPassingTests ? "Passing test or check evidence is recorded." : "Current test outcomes do not establish a pass.", [...passingTests, ...passingRunEvidence], hasPassingTests ? null : "Record the tests and authoritative passing result.", latestDate([...passingTests, ...passingRunEvidence])),
      step("deployment_observed", "Deployment observed", successfulDeployments.length ? "complete" : approved ? "blocked" : "pending", successfulDeployments.length ? "A successful deployment is evidenced." : "The current production outcome is unverified.", successfulDeployments, successfulDeployments.length ? null : "Link provider-backed deployment evidence.", latestDate(successfulDeployments)),
      step("implementation_verified", "Implementation verified", hasVerifiedImplementation ? "complete" : approved ? "blocked" : "pending", hasVerifiedImplementation ? "Human review, passing tests, and deployment evidence are all recorded." : "Implementation is not yet verified by the complete evidence chain.", runEvidence.filter(item => verifiedRuns.some(run => item.id === "agent-run:" + run.id)), hasVerifiedImplementation ? null : unique([acceptedRuns.length ? "" : "Complete Agent Postflight and human review.", hasPassingTests ? "" : "Record passing test evidence.", successfulDeployments.length ? "" : "Record successful deployment evidence.", "Link implementation, passing checks, production deployment and human review to the same repository and full commit SHA."]).join(" "), verifiedRuns[0]?.reviewedAt?.toISOString() ?? null)
    ];
    const receiptBlockers = steps.filter((candidate) => REQUIRED_RECEIPT_STEPS.has(candidate.key) && candidate.status !== "complete").map((candidate) => `${candidate.label}: ${candidate.remainingGap ?? candidate.detail}`);
    const applicable = steps.filter((candidate) => candidate.status !== "not_applicable");
    const completed = applicable.filter((candidate) => candidate.status === "complete");
    const receipt = await this.receiptView(db,projectId,actor,proposal.id,proposal.decisionReceipt,brain);
    if (receipt.restrictedReceipt) receiptBlockers.push("The existing receipt is retained but its original evidence is unavailable.");
    const status: DecisionDeliveryTrace["status"] = !approved
      ? proposal.status === "rejected" ? "blocked" : "awaiting_decision"
      : receiptBlockers.length ? "in_delivery" : "delivered";
    return {
      id: `trace:${proposal.id}`,
      projectId,
      evidenceRestricted: false,
      proposalId: proposal.id,
      decisionRecordId: proposal.decisionRecordId,
      title: proposal.title,
      status,
      completedSteps: completed.length,
      applicableSteps: applicable.length,
      receiptEligible: receiptBlockers.length === 0,
      receiptBlockers,
      ...receipt,
      steps,
      generatedAt: new Date().toISOString(),
      limitations: [
        ...(proposal.decisionReceipt && receiptBlockers.length ? ["The historical receipt is retained for audit only. Its delivery claim cannot currently be verified; see the receipt blockers."] : []),
        "A complete step means a persisted record exists; it is not inferred from similar text.",
        "Agent output and engineering evidence remain implementation evidence until human review.",
        "The trace never updates accepted truth by itself."
      ]
    };
  }

  private async receiptView(db: Prisma.TransactionClient, projectId: string, actor: Actor, proposalId: string,
    stored: DecisionReceipt | null, brain: BrainProjection | null): Promise<Pick<DecisionDeliveryTrace,"receipt"|"restrictedReceipt">> {
    if (!stored) return {receipt:null};
    if (stored.projectId !== projectId || stored.orgId !== actor.orgId || stored.proposalId !== proposalId)
      throw unavailableEvidence();
    const refs = readLineage(stored.receiptJson);
    const content = withoutLineage(stored.receiptJson) as unknown as DecisionReceiptContent;
    const withheld = {receipt:null,restrictedReceipt:restrictedReceipt(stored)};
    if (!brain || !refs?.length || !content || content.projectId !== projectId || content.proposalId !== proposalId ||
        content.decisionRecordId !== stored.decisionRecordId || content.issuedAt !== stored.issuedAt.toISOString() ||
        (brain.replacement !== undefined && content.acceptedWording !== brain.replacement) ||
        sha256(stableStringify(content)) !== stored.contentHash ||
        !refs.some(ref=>ref.kind==="change_proposal" && ref.id===proposalId && ref.hash)) return withheld;
    const required = new Set(refs.map(ref => ref.kind + ":" + ref.id));
    if (stored.decisionRecordId && !required.has("decision_record:"+stored.decisionRecordId)) return withheld;
    if (!Array.isArray(content.responsibleOwners) || content.responsibleOwners.length && !refs.some(r=>r.kind==="member" && r.hash)) return withheld;
    for (const items of [content.supportingEvidence,content.implementationEvidence,content.testEvidence,content.deploymentEvidence]) {
      if (!Array.isArray(items) || items.some(item => {
        const ref = item && typeof item.id === "string" && evidenceReference(item.id);
        return !ref || !required.has(ref.kind+":"+ref.id);
      })) return withheld;
    }
    if (!await authorizeDeliveryHistory(db, projectId, actor.userId, proposalId, brain.original, refs)) return withheld;
    // The original signed review, not a later matching run in this project,
    // must back the receipt's actual repository and deployed commit.
    const runIds = content.implementationEvidence.flatMap(item => {
      const ref = evidenceReference(item.id);
      return ref?.kind === "agent_run" && item.status === "accepted:accepted" ? [ref.id] : [];
    });
    if (!runIds.length || runIds.length > 50) return withheld;
    const runs = await db.agentRun.findMany({
      where: { id: { in: runIds }, projectId, orgId: actor.orgId, archivedAt: null, deletedAt: null, visibility: "internal" }
    });
    const proven = await provenRunApprovals(db, actor.orgId, projectId, runs);
    if (!runIds.every(id => proven.some(run => run.id === id && refs.some(pin => pin.kind === "agent_run" &&
          pin.id === id && pin.hash === deliveryRunRef(run).hash))) ||
        !proven.some(run => runIds.includes(run.id) && content.deploymentEvidence.some(item =>
          isSuccessfulDeployment(item) && runMatchesEvidence(run, item)))) return withheld;
    const linkPins = refs.filter(pin => pin.kind === "fde_link");
    if (!linkPins.length || linkPins.length > 100 || !stored.decisionRecordId) return withheld;
    const links = await db.fdeDecisionEngineeringLink.findMany({where:{projectId, orgId:actor.orgId,
      id:{in:linkPins.map(pin=>pin.id)},decisionId:stored.decisionRecordId,archivedAt:null}});
    const matching = links.filter(link => link.decisionId===stored.decisionRecordId &&
      linkPins.some(pin=>pin.id===link.id && pin.hash===decisionLinkRef(link).hash));
    const verified = await qualifyingEvidence(db,projectId,actor.orgId,matching,proven);
    if (verified.links.length !== linkPins.length || !runIds.every(id => proven.some(run =>
        run.id === id && verified.evidence.some(item => runMatchesEvidence(run,item))))) return withheld;
    const claims = [...content.implementationEvidence,...content.testEvidence,...content.deploymentEvidence]
      .filter(item => evidenceReference(item.id)?.kind!=="agent_run");
    if (!claims.length || !claims.every(item=>verified.evidence.some(source=>item.id===source.id &&
        lineageDigest(source)===lineageDigest(item)))) return withheld;
    if (!content.deploymentEvidence.some(deployment=>isSuccessfulDeployment(deployment) &&
        content.implementationEvidence.some(item=>isImplementationEvidence(item) && sameRevision(item,deployment)) &&
        content.testEvidence.some(item=>isTestEvidence(item) && isPassingEvidence(item) && sameRevision(item,deployment)) &&
        proven.some(run=>runMatchesEvidence(run,deployment)))) return withheld;
    return {receipt:receiptDto(stored)};
  }

  async issueReceipt(projectId: string, itemId: string, actor: Actor,
    initialGrant?: ActiveProjectAuthorization): Promise<DecisionReceiptDto> {
    const { member } = await this.projectService.ensureProjectTruthApprover(projectId, actor.userId);
    const base = initialGrant ?? member;
    if (!base.isActive || base.projectId !== projectId || base.userId !== actor.userId ||
        base.id !== member.id || base.projectRole !== member.projectRole ||
        base.canApproveTruthChanges !== member.canApproveTruthChanges) throw unavailableEvidence();
    const grant: ActiveProjectAuthorization = { id: base.id, projectId, userId: actor.userId,
      projectRole: base.projectRole, canApproveTruthChanges: base.canApproveTruthChanges, isActive: true };
    const proposalId = proposalIdFromItem(itemId);
    if (!proposalId) throw new AppError(409, "A Decision Receipt requires a persisted proposal", "decision_receipt_proposal_required");
    return this.prisma.$transaction(async tx => {
      // Serialize issuers on the actual proposal. Subsequent statements
      // see a winner that committed during the wait. Do not pin the signed
      // session yet. A logout during a slow audit must still take effect.
      await tx.$queryRaw`SELECT id FROM spec_change_proposals WHERE id=${proposalId}::uuid AND project_id=${projectId}::uuid FOR UPDATE`;
      const [viewer] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM project_members
        WHERE project_id=${projectId}::uuid AND user_id=${actor.userId}::uuid AND id=${grant.id}::uuid
          AND is_active AND (project_role='manager' OR (project_role='dev' AND can_approve_truth_changes))`;
      if (viewer?.id !== grant.id) throw new AppError(403, "Receipt approval access changed", "project_access_denied");
      const existing = await tx.decisionReceipt.findUnique({ where: { proposalId } });
      const issuedAt = (existing?.issuedAt ?? new Date()).toISOString();
      let saved = existing;
      if (!saved) {
        const { proposal, inputs, immutableContent, contentHash } =
          await this.receiptInputs(tx, projectId, actor, itemId, issuedAt);
        if (!inputs.brain) throw unavailableEvidence();
        const __lineage = await sealLineage(tx, projectId, actor.userId, inputs.sources);
        await sealProjectLineage(tx, projectId, __lineage.refs);
        // Preserve the original acknowledgement as a historical witness,
        // separately from the current operational inputs sealed above.
        const { original, ref } = inputs.brain;
        if (original.id !== ref.id) {
          __lineage.refs.push({ kind: "artifact", id: original.id, hash: lineageDigest(original.payloadJson) });
          if (!readLineage({ __lineage }) ||
              !await authorizeDeliveryHistory(tx, projectId, actor.userId, proposalId, original, __lineage.refs)) throw unavailableEvidence();
        }
        saved = await tx.decisionReceipt.upsert({
          where: { proposalId: proposal.id },
          create: {
            orgId: actor.orgId,
            projectId,
            proposalId: proposal.id,
            decisionRecordId: proposal.decisionRecordId,
            issuedByUserId: actor.userId,
            contentHash,
            receiptJson: { ...immutableContent,__lineage } as unknown as Prisma.InputJsonValue,
            issuedAt: new Date(issuedAt)
          },
          update: {}
        });
        await this.auditService.recordWithClient(tx,{
          orgId: actor.orgId,
          projectId,
          actorUserId: actor.userId,
          eventType: "decision_receipt_issued",
          entityType: "decision_receipt",
          entityId: saved.id,
          payload: { proposalId: proposal.id, decisionRecordId: proposal.decisionRecordId, contentHash }
        });
      }
      const receipt = saved;
      const refs = readLineage(receipt.receiptJson);
      if (!refs?.length) throw unavailableEvidence();
      // Read again after the last write and every potentially blocking
      // lock. Keep the full receipt private until its live source graph,
      // projected wording, providers, approvals and caller all agree.
      return verifyDeliveryWrite(tx, actor.orgId, grant, refs, true, async () => {
        const current = await this.receiptInputs(tx, projectId, actor, itemId, issuedAt, !existing);
        if (!existing && current.contentHash !== receipt.contentHash) throw unavailableEvidence();
        const view = await this.receiptView(tx, projectId, actor, proposalId, receipt, current.inputs.brain ?? null);
        if (!view.receipt) throw unavailableEvidence();
        return view.receipt;
      });
    }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
  }

  private async receiptInputs(tx: Prisma.TransactionClient, projectId: string, actor: Actor,
    itemId: string, issuedAt: string, validatingCreation = false) {
    const inputs: TraceInputs = { sources: [] };
    const trace = await this.buildTrace(projectId, itemId, actor, inputs, tx);
    if (!trace.proposalId) throw new AppError(409, "A Decision Receipt requires a persisted proposal", "decision_receipt_proposal_required");
    if (validatingCreation && !trace.receiptEligible) throw unavailableEvidence();
    if (!trace.receiptEligible) throw new AppError(409, `Decision Receipt is blocked: ${trace.receiptBlockers.join(" ")}`, "decision_receipt_incomplete");
    const proposal = await tx.specChangeProposal.findUniqueOrThrow({
      where: { id: trace.proposalId, projectId },
      include: { links: true, decisionRecord: true, accepter: { select: { displayName: true } } }
    });
    if (!hasRecordedApproval(proposal) || proposal.decisionRecordId && (!hasRecordedApproval(proposal.decisionRecord ?? undefined) ||
        proposal.decisionRecord?.projectId !== projectId || proposal.decisionRecord.id !== proposal.decisionRecordId)) throw unavailableEvidence();
    const step = (key: DeliveryTraceStep["key"]) => trace.steps.find((candidate) => candidate.key === key)!;
    const sealedRuns = new Set(inputs.sources.filter(ref => ref.kind === "agent_run").map(ref => "agent-run:" + ref.id));
    const receiptEvidence = (key: "implementation_recorded" | "tests_passed") =>
      step(key).evidence.filter(item => !item.id.startsWith("agent-run:") || sealedRuns.has(item.id));
    const content: DecisionReceiptContent = {
      version: 1,
      projectId,
      proposalId: proposal.id,
      decisionRecordId: proposal.decisionRecordId,
      originalRequest: proposal.summary,
      supportingEvidence: step("evidence_received").evidence,
      approvedBy: proposal.accepter?.displayName ?? null,
      approvedAt: proposal.acceptedAt?.toISOString() ?? null,
      acceptedWording: deliveryWording(proposal),
      affectedScope: summarizeJson(proposal.impactSummaryJson),
      responsibleOwners: step("owner_assigned").evidence.map((item) => item.label),
      implementationEvidence: receiptEvidence("implementation_recorded"),
      testEvidence: receiptEvidence("tests_passed"),
      deploymentEvidence: step("deployment_observed").evidence,
      knownLimitations: trace.limitations,
      remainingFollowUp: trace.steps.filter((candidate) => candidate.status === "pending" || candidate.status === "blocked").map((candidate) => candidate.remainingGap ?? candidate.detail),
      issuedAt
    };
    // Hash the immutable, JSON-serializable public content. The private
    // provenance is never included in the DTO or substituted for the digest.
    const immutableContent = JSON.parse(JSON.stringify(content)) as DecisionReceiptContent;
    const contentHash = sha256(stableStringify(immutableContent));
    return { proposal, inputs, immutableContent, contentHash };
  }

  async generateWeeklyBrief(projectId: string, actor: Actor): Promise<WeeklyBriefDto> {
    await this.ensureInternalAccess(projectId, actor);
    const saved = await this.prisma.$transaction(db => this.writeWeeklyBrief(db,projectId,actor), {isolationLevel:"RepeatableRead"});
    const visible = await this.readWeeklyBrief(this.prisma,projectId,actor,saved);
    if (!visible) throw unavailableEvidence();
    return visible;
  }

  private async writeWeeklyBrief(db: Prisma.TransactionClient, projectId: string, actor: Actor) {
    const overview = await this.buildOverview(projectId,actor,db,false);
    const { start, end } = currentUtcWeek();
    const [rawChanges, rawEvents] = await Promise.all([
      db.specChangeProposal.findMany({
        where: { projectId, updatedAt: { gte: start, lt: end } },
        include: { links: true, decisionRecord: true },
        orderBy: { updatedAt: "desc" },
        take: 50
      }),
      db.projectEvent.findMany({
        where: { projectId, startsAt: { gte: start, lt: end } },
        orderBy: { startsAt: "desc" },
        take: 50
      })
    ]);
    const [changedProposals,events] = await Promise.all([
      this.visible(db,projectId,actor,rawChanges,row=>[{kind:"change_proposal",id:row.id}],true),
      this.visible(db,projectId,actor,rawEvents,row=>[projectEventRef(row)],true)
    ]);
    const proposalItem = (proposal: typeof changedProposals[number]): BriefItem => ({
      id: `proposal:${proposal.id}`,
      statement: hasRecordedApproval(proposal) ? deliveryWording(proposal) : proposal.summary,
      sourceLabel: proposal.title,
      occurredAt: proposal.updatedAt.toISOString(),
      openTarget: { targetType: "change_proposal", targetRef: { proposalId: proposal.id } }
    });
    const releaseItem = (item: ReleaseTruthItem): BriefItem => ({ id: item.id, statement: item.detail, sourceLabel: item.label, occurredAt: item.occurredAt, openTarget: item.openTarget });
    const content: WeeklyBriefContent = {
      title: "Weekly executive brief",
      weekStart: dateOnly(start),
      weekEnd: dateOnly(new Date(end.getTime() - 86_400_000)),
      whatChanged: [
        ...changedProposals.map(proposalItem),
        ...events.map((event) => ({ id: `timeline:${event.id}`, statement: event.description ?? event.title, sourceLabel: event.title, occurredAt: event.startsAt.toISOString(), openTarget: { targetType: "timeline_event", targetRef: { eventId: event.id } } }))
      ].slice(0, 20),
      approved: changedProposals.filter(hasRecordedApproval).map(proposalItem),
      rejected: changedProposals.filter((proposal) => proposal.status === "rejected").map(proposalItem),
      implemented: overview.releaseTruth.implementationEvidence.map(releaseItem),
      blocked: overview.releaseTruth.unsafeAreas.map(releaseItem),
      needsDecision: overview.releaseTruth.unresolvedDecisions.map(releaseItem),
      possibleDrift: overview.releaseTruth.unsafeAreas.map(releaseItem),
      missingEvidence: overview.releaseTruth.missingTests.map(releaseItem),
      limitations: [
        "Every statement is projected from a persisted project record and opens to its source when a target exists.",
        "The brief is a point-in-time summary, not accepted Product Brain truth."
      ]
    };
    const byEvent = new Map(events.map(row=>[row.id,projectEventRef(row)]));
    const refs = briefRefs(content);
    if (!refs) throw unavailableEvidence();
    const __lineage = await sealLineage(db,projectId,actor.userId,[
      {kind:"project",id:projectId}, ...refs.map(ref => ref.kind === "project_event" ? byEvent.get(ref.id) ?? ref : ref)
    ]);
    await sealProjectLineage(db,projectId,__lineage.refs);
    const contentJson = JSON.parse(JSON.stringify({...content,__lineage})) as Prisma.InputJsonValue;
    const sourceFingerprint = sha256(stableStringify(contentJson));
    const saved = await db.weeklyExecutiveBrief.upsert({
      where: { projectId_weekStart: { projectId, weekStart: start } },
      create: { orgId: actor.orgId, projectId, generatedByUserId: actor.userId, weekStart: start, weekEnd: new Date(end.getTime() - 86_400_000), sourceFingerprint, contentJson },
      update: { generatedByUserId: actor.userId, weekEnd: new Date(end.getTime() - 86_400_000), sourceFingerprint, contentJson, generatedAt: new Date() }
    });
    await this.auditService.recordWithClient(db,{ orgId: actor.orgId, projectId, actorUserId: actor.userId, eventType: "weekly_executive_brief_generated", entityType: "weekly_executive_brief", entityId: saved.id, payload: { weekStart: content.weekStart, sourceFingerprint } });
    return saved;
  }

  private async readWeeklyBrief(db: Prisma.TransactionClient, projectId:string, actor:Actor, row:Parameters<typeof weeklyBriefDto>[0] | null) {
    if (!row || sha256(stableStringify(row.contentJson)) !== row.sourceFingerprint) return null;
    const refs = readLineage(row.contentJson);
    const expected = briefRefs(withoutLineage(row.contentJson) as WeeklyBriefContent);
    if (!refs?.some(ref => ref.kind === "project" && ref.id === projectId && ref.hash) ||
        !expected || expected.some(item=>!refs.some(ref=>ref.kind===item.kind && ref.id===item.id && ref.hash))) return null;
    if (!(await authorizeLineage(db,projectId,actor.userId,[refs]))[0] ||
        !(await authorizeProjectLineage(db,projectId,[refs]))[0]) return null;
    return weeklyBriefDto(row);
  }

  async generatePreflight(projectId: string, actor: Actor, input: AgentPreflightInput): Promise<AgentPreflight> {
    await this.ensureInternalAccess(projectId, actor);
    const [changes, decisions, rawConflicts, rawFindings, rawRequirements, rawResponsibilities, projectContradictionCount, contradictionRow, persistedBlockingFindingCount, findingRow] = await Promise.all([
      this.prisma.specChangeProposal.findMany({
        where: { projectId, status: "accepted" },
        select: { id: true, status: true, acceptedBy: true, acceptedAt: true, title: true, summary: true, decisionRecordId: true,
          newUnderstandingJson: true, impactSummaryJson: true, links: { select: { linkType: true, linkRefId: true } } },
        orderBy: { acceptedAt: "desc" },
        take: 40
      }),
      this.prisma.decisionRecord.findMany({
        where: { projectId, status: "accepted" },
        select: { status: true, acceptedBy: true, acceptedAt: true, id: true, title: true, statement: true },
        orderBy: { acceptedAt: "desc" },
        take: 40
      }),
      this.prisma.specChangeProposal.findMany({
        where: { projectId, status: { in: ["detected", "needs_review"] }, ...(input.proposalId ? { id: input.proposalId } : {}) },
        select: { id: true, title: true, summary: true, proposalType: true },
        orderBy: { updatedAt: "desc" },
        take: 20
      }),
      this.prisma.fdeReadinessFinding.findMany({
        where: { projectId, archivedAt: null, dismissedAt: null },
        select: { id: true, findingType: true, severity: true, summary: true, suggestedAction: true, targetKind: true },
        orderBy: { updatedAt: "desc" },
        take: 40
      }),
      this.prisma.projectCodingRequirements.findMany({
        where: { projectId, artifactVersion: { projectId, status: "accepted" } },
        select: { id:true, artifactVersion: { select: { payloadJson: true, status: true, versionNumber: true } } },
        orderBy: { createdAt: "desc" },
        take: 2
      }),
      this.prisma.projectResponsibility.findMany({
        where: { projectId, status: { in: ["open", "in_progress"] } },
        select: { id:true, title: true, description: true, area: true, assigneeName: true, member: { select: { user: { select: { displayName: true } } } } },
        take: 30
      }),
      this.prisma.specChangeProposal.count({
        where: { projectId, status: { in: ["detected", "needs_review"] }, proposalType: "contradiction_resolution" }
      }),
      this.prisma.specChangeProposal.findFirst({
        where: { projectId, status: { in: ["detected", "needs_review"] }, proposalType: "contradiction_resolution" },
        select: { id:true, title: true, summary: true },
        orderBy: { updatedAt: "desc" }
      }),
      this.prisma.fdeReadinessFinding.count({
        where: { projectId, archivedAt: null, dismissedAt: null, severity: { in: ["blocking", "high", "critical"] } }
      }),
      this.prisma.fdeReadinessFinding.findFirst({
        where: { projectId, archivedAt: null, dismissedAt: null, severity: { in: ["blocking", "high", "critical"] } },
        select: { id: true, findingType: true, severity: true, summary: true, suggestedAction: true, targetKind: true },
        orderBy: { updatedAt: "desc" }
      })
    ]);
    const [conflicts,fdeFindings,codingRequirements,responsibilities,[projectContradictionExample],[persistedBlockingFindingExample]] = await Promise.all([
      this.visible(this.prisma,projectId,actor,rawConflicts,row=>[{kind:"change_proposal",id:row.id}]),
      this.visible(this.prisma,projectId,actor,rawFindings,row=>[{kind:"fde_finding",id:row.id}]),
      this.visible(this.prisma,projectId,actor,rawRequirements,row=>[{kind:"coding_requirement",id:row.id}]),
      this.visible(this.prisma,projectId,actor,rawResponsibilities,row=>[{kind:"responsibility",id:row.id}]),
      this.visible(this.prisma,projectId,actor,contradictionRow?[contradictionRow]:[],row=>[{kind:"change_proposal",id:row.id}]),
      this.visible(this.prisma,projectId,actor,findingRow?[findingRow]:[],row=>[{kind:"fde_finding",id:row.id}])
    ]);
    if (input.proposalId && !(await authorizeLineage(this.prisma,projectId,actor.userId,[[{kind:"change_proposal",id:input.proposalId}]]))[0]) throw unavailableEvidence();
    const acceptedChanges = await this.visible(this.prisma, projectId, actor,
      changes.filter(row => hasRecordedApproval(row) && !resolveApprovalWording(row).ambiguous),
      row => [{ kind: "change_proposal", id: row.id }], true);
    const acceptedDecisions = decisions.filter(hasRecordedApproval);
    const criticalConflicts = conflicts.filter((conflict) => conflict.proposalType === "contradiction_resolution");
    const unsafe = fdeFindings.filter((finding) => isBlockingSeverity(finding.severity));
    const blockingFindingCount = Math.max(persistedBlockingFindingCount, rawFindings.filter(row=>isBlockingSeverity(row.severity)).length);
    const contradictionCount = Math.max(projectContradictionCount, rawConflicts.filter(row=>row.proposalType==="contradiction_resolution").length);
    const contradictionExample = projectContradictionExample?.title ?? criticalConflicts[0]?.title;
    const blockingFindingExample = persistedBlockingFindingExample?.summary ?? unsafe[0]?.summary;
    const decisionBlockers = unique([
      ...(contradictionCount ? [`${contradictionCount} unresolved project-wide contradiction(s)${contradictionExample ? ` (example: ${contradictionExample})` : ""}.`] : []),
      ...(blockingFindingCount ? [`Blocking finding: ${blockingFindingExample ?? `${blockingFindingCount} active scoped finding(s)`}`] : [])
    ]);
    const prerequisites = await sealLineage(this.prisma,projectId,actor.userId,[
      ...acceptedDecisions.map(row=>({kind:"decision_record",id:row.id})),
      ...acceptedChanges.map(row=>({kind:"change_proposal",id:row.id})),
      ...conflicts.map(row=>({kind:"change_proposal",id:row.id})),
      ...fdeFindings.map(row=>({kind:"fde_finding",id:row.id})),
      ...codingRequirements.map(row=>({kind:"coding_requirement",id:row.id})),
      ...responsibilities.map(row=>({kind:"responsibility",id:row.id})),
      ...(input.proposalId ? [{kind:"change_proposal",id:input.proposalId}] : []),
      ...(projectContradictionExample ? [{kind:"change_proposal",id:projectContradictionExample.id}] : []),
      ...(persistedBlockingFindingExample ? [{kind:"fde_finding",id:persistedBlockingFindingExample.id}] : [])
    ]);
    const pack = await this.agentContextPackService.createPack(projectId, actor.userId, {
      title: `Agent Preflight · ${input.taskPrompt.slice(0, 80)}`,
      taskPrompt: input.taskPrompt,
      taskType: "implementation",
      sourceMode: input.proposalId ? "other" : "task_prompt",
      ...(input.proposalId ? {
        seedReference: {
          type: "change_proposal",
          id: input.proposalId,
          label: conflicts.find((conflict) => conflict.id === input.proposalId)?.title ?? "Proposed change"
        }
      } : {}),
      targetAgent: { kind: input.targetAgent },
      budgetPreset: input.budgetPreset,
      visibility: "internal"
    });
    await sealLineage(this.prisma,projectId,actor.userId,[...prerequisites.refs,{kind:"agent_pack",id:pack.id}]);
    const packRecord = pack as unknown as Record<string, unknown>;
    const packSources = Array.isArray(packRecord.sources) ? packRecord.sources as Array<Record<string, unknown>> : [];
    const recorded = new Map(acceptedDecisions.map(decision => [decision.id, decision.statement]));
    const acceptedTruth = unique([
      ...acceptedDecisions.map((decision) => `${decision.title}: ${decision.statement}`),
      ...acceptedChanges.flatMap(change => {
        const { explicit } = resolveApprovalWording(change);
        const prior = change.decisionRecordId && recorded.get(change.decisionRecordId);
        return prior && (!explicit || explicit === prior) ? [] : [`${change.title}: ${explicit ?? change.summary}`];
      })
    ]);
    // Graph nodes and generated artifact status do not establish human approval.
    // Keep that material in the pack's source evidence, not in accepted truth.
    const constraints = acceptedTruth.filter((statement) => /\b(must|must not|cannot|required|constraint|shall)\b/i.test(statement));
    const requiredTests = unique([
      ...codingRequirements.filter(row => row.artifactVersion.status === "accepted").flatMap((requirement) => summarizeJson(withoutLineage(requirement.artifactVersion.payloadJson)).filter((line) => /test|check|acceptance|verify/i.test(line))),
      ...fdeFindings.filter((finding) => /test/i.test(`${finding.findingType} ${finding.summary}`)).map((finding) => finding.suggestedAction ?? finding.summary)
    ]).slice(0, 20);
    const packEvidenceCount = Number(packRecord.evidenceCount ?? 0);
    const readinessBlockers = unique([
      ...decisionBlockers,
      ...(acceptedTruth.length === 0 ? ["No accepted Product Brain truth is available for this project."] : []),
      ...(packEvidenceCount === 0 && packSources.length === 0 ? ["No supporting project evidence is available for this task."] : []),
      ...(requiredTests.length === 0 ? ["No project testing or acceptance requirements are recorded for this task."] : [])
    ]);
    const hardBlocked = blockingFindingCount > 0 || acceptedTruth.length === 0 || (packEvidenceCount === 0 && packSources.length === 0) || requiredTests.length === 0
      || readinessBlockers.some((blocker) => /unsafe|blocked/i.test(blocker));
    return {
      ready: readinessBlockers.length === 0,
      readinessLabel: hardBlocked ? "blocked" : readinessBlockers.length ? "needs_decision" : "ready",
      blockers: readinessBlockers,
      currentAcceptedTruth: acceptedTruth.slice(0, 15),
      relevantEvidence: packSources.slice(0, 20).map((source) => String(source.title ?? source.label ?? source.sourceRefType ?? "Project evidence")),
      technicalConstraints: constraints.slice(0, 20),
      knownConflicts: uniqueByNormalizedText(conflicts.map((conflict) => formatConflict(conflict.title, conflict.summary))),
      safeToTouch: fdeFindings.filter((finding) => /safe.to.touch/i.test(finding.findingType)).map((finding) => finding.summary),
      affectedAreas: unique(responsibilities.map((responsibility) => `${humanize(String(responsibility.area))}: ${responsibility.title}`)),
      requiredTests,
      openQuestions: unique(strings(packRecord.warnings).filter((warning) => !readinessBlockers.includes(warning))),
      implementationBoundaries: unique([
        "Do not convert agent output into accepted Product Brain truth.",
        "Stay within the evidence and affected areas included in this context pack.",
        "Record files, tests, assumptions, and limitations in Agent Postflight.",
        ...responsibilities.filter((responsibility) => !responsibility.assigneeName && !responsibility.member).map((responsibility) => `${responsibility.title} has no recorded owner.`)
      ]),
      contextPack: {
        id: String(packRecord.id),
        title: String(packRecord.title),
        bodyMarkdown: String(packRecord.bodyMarkdown ?? ""),
        sourceCount: Number(packRecord.sourceCount ?? packSources.length),
        evidenceCount: packEvidenceCount,
        warnings: strings(packRecord.warnings),
        limitations: strings(packRecord.limitations)
      },
      generatedAt: new Date().toISOString(),
      limitations: ["Preflight is evidence-backed readiness guidance; it does not execute code or approve a product decision."]
    };
  }

  async generatePostflight(projectId: string, runId: string, actor: Actor) {
    await this.ensureInternalAccess(projectId, actor);
    const lineage = await sealLineage(this.prisma,projectId,actor.userId,[{kind:"agent_run",id:runId}]);
    const run = await this.agentRunMemoryService.getRun(projectId, runId, actor.userId);
    const review = await this.agentQualityDriftService.createAgentRunReview(projectId, runId, actor.userId, {
        reviewMode: "deterministic",
        forceRefresh: true,
        includeEvidence: true,
        includeCitations: true,
        includeOpenTargets: true,
        deterministicOnly: true,
        includeLowConfidenceFindings: true
      });
    await sealLineage(this.prisma,projectId,actor.userId,[...lineage.refs,{kind:"agent_review",id:review.id}]);
    return { run, review, acceptedTruthChanged: false, generatedAt: new Date().toISOString() };
  }

  private async buildOverview(projectId: string, actor: Actor, db: Prisma.TransactionClient = this.prisma, includeIntegrationStatus=true): Promise<DeliveryOverview> {
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    let integrationError: string | null = null;
    // A weekly brief only uses release evidence. Keep integration service
    // calls outside the consistent transaction that captures those rows.
    const integrationPromise = includeIntegrationStatus ? this.integrationManagementService.getProjectIntegrationStatus(projectId, actor).catch(() => {
      integrationError = "Integration status unavailable";
      return null;
    }) : null;
    const [project, integration, rawAccepted, rawUnresolved, rawFindings, rawProduction, rawFile, rawResponsibilities, rawRuns, rawReviews, acceptedDecisionCount, acceptedChangeCount, allBrainNodes, documentCount, pendingFeedback, latestBrief, blockingFindingCount, contradictionCount] = await Promise.all([
      db.project.findFirst({ where: { id: projectId, orgId: actor.orgId }, select: { id: true, name: true } }),
      integrationPromise,
      db.specChangeProposal.findMany({ where: { projectId, status: "accepted", acceptedAt: { gte: weekAgo } }, include: { links: true, decisionRecord: true }, orderBy: { acceptedAt: "desc" }, take: 20 }),
      db.specChangeProposal.findMany({ where: { projectId, status: { in: ["detected", "needs_review"] } }, include: { links: true }, orderBy: { updatedAt: "desc" }, take: 30 }),
      db.fdeReadinessFinding.findMany({ where: { projectId, archivedAt: null, dismissedAt: null }, orderBy: { updatedAt: "desc" }, take: 60 }),
      db.gitHubEngineeringEvidence.findMany({
        where: { projectId, evidenceStatus: "active", evidenceType: { in: ["github_deployment", "github_deployment_status"] } },
        orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
        take: RELEASE_OBSERVATION_LIMIT,
        select: githubEvidenceSelect
      }),
      db.agentMarkdownFileVersion.findFirst({ where: { projectId }, orderBy: { generatedAt: "desc" }, select: { id: true, generatedAt: true, status: true, file: { select: { filePath: true } } } }),
      db.projectResponsibility.findMany({ where: { projectId, status: { in: ["open", "in_progress"] } }, select: { id: true, title: true, status: true, assigneeName: true, memberId: true }, take: 100 }),
      db.agentRun.findMany({ where: { projectId, status: { notIn: ["archived", "deleted"] } }, orderBy: { updatedAt: "desc" }, take: 12 }),
      db.agentQualityReview.findMany({ where: { projectId, agentRunId: { not: null }, archivedAt: null, deletedAt: null }, orderBy: { createdAt: "desc" }, take: 30 }),
      db.decisionRecord.count({ where: { projectId, status: "accepted" } }),
      db.specChangeProposal.count({ where: { projectId, status: "accepted" } }),
      db.brainNode.count({ where: { projectId, status: "active" } }),
      db.document.count({ where: { projectId } }),
      db.socratesResponseFeedback.count({ where: { projectId, needsHumanReview: true } }),
      db.weeklyExecutiveBrief.findFirst({ where: { projectId }, orderBy: { generatedAt: "desc" } }),
      db.fdeReadinessFinding.count({ where: { projectId, archivedAt: null, dismissedAt: null, severity: { in: ["blocking", "high", "critical"] } } }),
      db.specChangeProposal.count({ where: { projectId, status: { in: ["detected", "needs_review"] }, proposalType: "contradiction_resolution" } })
    ]);
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    const [visibleAccepted,unresolvedDecisions,fdeFindings,productionObservationRows,[latestAgentFile],responsibilities,agentRuns,agentReviews,weeklyBrief] = await Promise.all([
      this.visible(db, projectId, actor, rawAccepted.filter(hasRecordedApproval), row => [{ kind: "change_proposal", id: row.id }], true),
      this.visible(db,projectId,actor,rawUnresolved,row=>[{kind:"change_proposal",id:row.id}],true),
      this.visible(db,projectId,actor,rawFindings,row=>[{kind:"fde_finding",id:row.id}],true),
      this.visible(db,projectId,actor,rawProduction,row=>[{kind:"github_evidence",id:row.id}],true),
      this.visible(db,projectId,actor,rawFile?[rawFile]:[],row=>[{kind:"agent_file",id:row.id}]),
      this.visible(db,projectId,actor,rawResponsibilities,row=>[{kind:"responsibility",id:row.id}]),
      this.observedRuns(db,projectId,actor,rawRuns),
      this.visible(db,projectId,actor,rawReviews,row=>[{kind:"agent_review",id:row.id}]),
      this.readWeeklyBrief(db,projectId,actor,latestBrief)
    ]);
    const acceptedChanges = visibleAccepted.filter(row => !resolveApprovalWording(row).ambiguous).map(row=>({...row,
      decisionRecord:row.decisionRecord?.projectId===projectId && hasRecordedApproval(row.decisionRecord) ? row.decisionRecord : null}));
    const providers = integration?.providers ?? [];
    const connectedProviders = providers.filter((provider) => provider.connected);
    const degradedProviders = providers.filter((provider) => provider.degraded || provider.needsReauth);
    const latestSync = latestIso(connectedProviders.map((provider) => provider.lastSyncedAt).filter((value): value is string => Boolean(value)));
    const releaseSourceStale = Boolean(latestSync && Date.now() - Date.parse(latestSync) > RELEASE_CANDIDATE_MAX_AGE_MS);
    const missingOwners = responsibilities.filter((responsibility) => !responsibility.memberId && !responsibility.assigneeName);
    const drift = fdeFindings.filter((finding) => /drift|mismatch|conflict/i.test(`${finding.findingType} ${finding.findingSubType}`));
    const unsafe = fdeFindings.filter((finding) => isBlockingSeverity(finding.severity));
    const completeBlockingFindingCount = Math.max(blockingFindingCount, rawFindings.filter(row=>isBlockingSeverity(row.severity)).length);
    const completeContradictionCount = Math.max(contradictionCount, rawUnresolved.filter((proposal) => proposal.proposalType === "contradiction_resolution").length);
    const testGaps = fdeFindings.filter((finding) => /test|missing.evidence/i.test(`${finding.findingType} ${finding.findingSubType} ${finding.summary}`));
    const productionObservations = productionObservationRows.map(githubEvidence).sort(byOccurredAtDesc);
    const candidateAssessment = assessProductionCandidate(productionObservations);
    const candidate = candidateAssessment.candidate;
    const candidateRows = candidate ? await db.gitHubEngineeringEvidence.findMany({
      where: {
        projectId,
        evidenceStatus: "active",
        repositoryOwner: candidate.repository?.split("/")[0],
        repositoryName: candidate.repository?.split("/")[1],
        sha: candidate.sha,
        evidenceType: { in: ["github_commit", "github_check_run", "github_workflow_run", "github_deployment", "github_deployment_status"] }
      },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
      take: RELEASE_CANDIDATE_EVIDENCE_LIMIT,
      select: githubEvidenceSelect
    }) : [];
    const visibleCandidate = await this.visible(db,projectId,actor,candidateRows,row=>[{kind:"github_evidence",id:row.id}],true);
    const candidateEvidence = candidate ? visibleCandidate.map(githubEvidence).filter((item) => sameRevision(item, candidate)) : [];
    const allEvidence: DeliveryEvidence[] = candidateEvidence;
    const implementation = candidateEvidence.filter(isImplementationEvidence).slice(0, 20);
    const candidateImplementation = candidateEvidence.filter(isImplementationEvidence);
    const candidateTests = latestEvidenceByIdentity(candidateEvidence.filter(isTestEvidence));
    const sourceFreshnessState: HealthState = integrationError ? "unknown" : degradedProviders.length ? "attention" : connectedProviders.length ? "healthy" : "unknown";
    const hasApprovals = acceptedDecisionCount > 0 || acceptedChangeCount > 0;
    const evidenceCoverageState: HealthState = hasApprovals ? "unknown" : documentCount || allBrainNodes ? "attention" : "blocked";
    const components: ContextHealthComponent[] = [
      component("source_freshness", "Source freshness", sourceFreshnessState, latestSync ? `Latest connected source sync: ${latestSync}.` : "No connected source has a recorded sync time.", connectedProviders.map((provider) => `${provider.label}: ${provider.lastSyncedAt ?? provider.status}`), { targetType: "integrations", targetRef: {} }),
      component("evidence_coverage", "Evidence coverage", evidenceCoverageState, `${acceptedDecisionCount} accepted decision(s); ${acceptedChangeCount} accepted change(s).`, [
        `${documentCount} source document(s) and ${allBrainNodes} active Product Brain node(s) are stored as context; these counts do not establish approval.`,
        "Decision and change counts can refer to the same approval. Requirement-to-source coverage has not been verified from these inventory counts."
      ], { targetType: "memory", targetRef: {} }),
      component("open_contradictions", "Open contradictions", completeContradictionCount ? "blocked" : "healthy", `${completeContradictionCount} unresolved project-wide contradiction(s).`, unresolvedDecisions.filter((proposal) => proposal.proposalType === "contradiction_resolution").map((proposal) => proposal.title), { targetType: "truth_inbox", targetRef: { category: "decision_conflicts" } }),
      component("pending_changes", "Pending changes", unresolvedDecisions.length ? "attention" : "healthy", `${unresolvedDecisions.length} proposed change(s) await a decision.`, unresolvedDecisions.slice(0, 8).map((proposal) => proposal.title), { targetType: "truth_inbox", targetRef: {} }),
      component("implementation_drift", "Implementation drift", completeBlockingFindingCount ? "blocked" : drift.length ? "attention" : "healthy", `${drift.length} displayed drift finding(s); ${completeBlockingFindingCount} blocking or unsafe finding(s) across the authorized project scope.`, drift.slice(0, 8).map((finding) => finding.summary), { targetType: "truth_inbox", targetRef: { category: "agent_drift" } }),
      component("agent_context_freshness", "Agent context freshness", !latestAgentFile ? "unknown" : Date.now() - latestAgentFile.generatedAt.getTime() > 7 * 86_400_000 ? "attention" : "healthy", latestAgentFile ? `${latestAgentFile.file.filePath} generated ${latestAgentFile.generatedAt.toISOString()}.` : "No generated agent file is recorded.", latestAgentFile ? [latestAgentFile.status] : ["Run Agent Preflight before agent work."], { targetType: "agent_context", targetRef: {} }),
      component("ownership", "Ownership", missingOwners.length ? "attention" : responsibilities.length ? "healthy" : "unknown", `${missingOwners.length} open responsibility item(s) have no recorded owner.`, missingOwners.slice(0, 8).map((responsibility) => responsibility.title), { targetType: "settings", targetRef: { section: "team" } }),
      component("connector_health", "Connector health", integrationError ? "unknown" : degradedProviders.length ? "attention" : connectedProviders.length ? "healthy" : "unknown", integrationError ?? `${connectedProviders.length} connected; ${degradedProviders.length} degraded or needs reauthorization.`, degradedProviders.map((provider) => `${provider.label}: ${provider.lastError ?? provider.status}`), { targetType: "integrations", targetRef: {} }),
      component("socrates_quality", "Socrates quality loop", pendingFeedback ? "attention" : "healthy", `${pendingFeedback} response feedback item(s) require human review.`, pendingFeedback ? ["Incorrect, outdated, missing-evidence, wrong-source, and wrong-truth reports remain review evidence until resolved."] : ["No unresolved Socrates correction reports."], { targetType: "socrates", targetRef: {} })
    ];
    const healthState: HealthState = components.some((item) => item.state === "blocked") ? "blocked" : components.some((item) => item.state === "attention") ? "attention" : components.every((item) => item.state === "healthy") ? "healthy" : "unknown";
    const contextHealth: ContextHealth = {
      state: healthState,
      components,
      generatedAt: new Date().toISOString(),
      limitations: unique(["Context Health reports separate evidence-backed components; it does not collapse them into an opaque score.", ...(integrationError ? [`Integration status failed explicitly: ${integrationError}`] : [])])
    };
    const candidateBlockers = candidate ? unique([
      ...(candidate.status === "requested" ? ["The latest production deployment has no confirmed result."] :
        isSuccessfulDeployment(candidate) ? [] : [`Latest production deployment for ${candidate.repository}@${candidate.sha} did not succeed.`]),
      ...(candidateImplementation.length ? [] : [`No implementation evidence matches assessed revision ${candidate.sha}.`]),
      ...(candidateTests.length ? [] : [`No authoritative test result matches assessed revision ${candidate.sha}.`]),
      ...candidateTests.filter((item) => !isPassingEvidence(item)).map((item) => `Latest authoritative test outcome failed for assessed revision ${candidate.sha}: ${item.label}.`),
      ...(candidateAssessment.reason ? [candidateAssessment.reason] : []),
      ...(candidate && candidate.occurredAt && Date.now() - Date.parse(candidate.occurredAt) > RELEASE_CANDIDATE_MAX_AGE_MS ? [`Production candidate ${candidate.sha} is older than the 30-day freshness policy.`] : []),
      ...(releaseSourceStale ? ["Connected release evidence has not synced within the 30-day freshness policy."] : []),
      "Required-check inventory is not recorded by the authorized provider evidence."
    ]) : [candidateAssessment.reason ?? "Production candidate could not be identified from authorized persisted evidence."];
    const knownCandidateFailure = Boolean(candidate && (candidate.status !== "requested" && !isSuccessfulDeployment(candidate) ||
      candidateTests.some((item) => !isPassingEvidence(item))));
    const releaseBlockers = unique([
      ...(completeBlockingFindingCount ? [`${completeBlockingFindingCount} active blocking or unsafe finding(s) exist across the authorized project scope.`] : []),
      ...(completeContradictionCount ? [`${completeContradictionCount} unresolved project-wide contradiction(s) exist.`] : []),
      ...testGaps.map((finding) => `Missing test evidence: ${finding.summary}`),
      ...candidateBlockers
    ]);
    const releaseTruth: ReleaseTruth = {
      readiness: completeBlockingFindingCount || completeContradictionCount ? "blocked" : knownCandidateFailure ? "needs_attention" : candidateAssessment.unknown || !candidate || candidateBlockers.some((blocker) => /Required-check inventory|older than the 30-day|has not synced/.test(blocker)) ? "unknown" : releaseBlockers.length ? "needs_attention" : "unknown",
      summary: !candidate ? "Release readiness is unknown because a current production candidate revision and environment cannot be identified." : candidateAssessment.unknown ? "Release readiness is unknown because the bounded production observation scope is ambiguous or incomplete." : releaseBlockers.length ? `${releaseBlockers.length} evidence-backed release gap(s) require attention for ${candidate.repository}@${candidate.sha}.` : `Release readiness is unknown because required-check inventory is not recorded for ${candidate.repository}@${candidate.sha}.`,
      assessedRevision: candidate?.sha ?? null,
      assessedRepository: candidate?.repository ?? null,
      assessedEnvironment: candidate?.environment ?? null,
      assessmentScope: candidate ? `Latest ${RELEASE_OBSERVATION_LIMIT} production observations and up to ${RELEASE_CANDIDATE_EVIDENCE_LIMIT} candidate records from the authorized GitHub provider; required-check inventory is not recorded.` : candidateAssessment.reason ?? "Production candidate could not be identified from authorized persisted evidence.",
      acceptedChanges: acceptedChanges.map((proposal) => releaseProposal(proposal)),
      implementationEvidence: implementation.map(releaseEvidence),
      unresolvedDecisions: unresolvedDecisions.map((proposal) => releaseProposal(proposal)),
      missingTests: testGaps.map(releaseFinding),
      unsafeAreas: unsafe.map(releaseFinding),
      staleAgentContext: latestAgentFile && Date.now() - latestAgentFile.generatedAt.getTime() > 7 * 86_400_000 ? [{ id: `agent-file:${latestAgentFile.id}`, label: latestAgentFile.file.filePath, detail: "Agent context is older than seven days.", status: "stale", occurredAt: latestAgentFile.generatedAt.toISOString(), openTarget: { targetType: "agent_context", targetRef: {} } }] : [],
      deploymentEvidence: candidate ? [releaseEvidence(candidate)] : [],
      blockers: releaseBlockers,
      generatedAt: new Date().toISOString(),
      limitations: ["Release Truth uses bounded provider observations to identify a candidate and cannot certify readiness without a required-check inventory.", "Safety counts cover the complete authorized project scope; evidence lists remain display-limited."]
    };
    const approvals = await provenRunApprovals(db, actor.orgId, projectId, agentRuns);
    const reviewByRun = new Map<string, typeof agentReviews[number]>();
    for (const review of agentReviews) if (review.agentRunId && !reviewByRun.has(review.agentRunId)) reviewByRun.set(review.agentRunId, review);
    return {
      projectId,
      contextHealth,
      releaseTruth,
      weeklyBrief,
      recentAgentRuns: agentRuns.map((run) => {
        const review = reviewByRun.get(run.id);
        const unverified = (run.status === "accepted" || run.humanReviewResult === "accepted") && !approvals.includes(run);
        return {
          id: run.id,
          title: run.taskTitle,
          status: unverified ? "unverified_review" : run.status,
          provider: run.provider,
          commitSha: run.commitSha,
          prUrl: run.prUrl,
          testStatus: run.testStatus,
          requiresHumanReview: unverified || run.requiresHumanReview,
          review: review ? { scoreLabel: review.scoreLabel, recommendation: review.recommendation, summary: review.summary, needsFollowUp: review.needsFollowUp } : null,
          updatedAt: run.updatedAt.toISOString()
        };
      }),
      generatedAt: new Date().toISOString(),
      cached: false
    };
  }

  private async ensureInternalAccess(projectId: string, actor: Actor) {
    const member = await this.projectService.ensureProjectMemberCanUseSocrates(projectId, actor.userId);
    if (member.projectRole === "client") throw new AppError(403, "Client users cannot access internal delivery intelligence", "delivery_intelligence_client_forbidden");
    const project = await this.prisma.project.findFirst({ where: { id: projectId, orgId: actor.orgId }, select: { id: true } });
    if (!project) throw new AppError(404, "Project not found", "project_not_found");
    return member;
  }


}

function step(key: DeliveryTraceStep["key"], label: string, status: DeliveryTraceStep["status"], detail: string, evidence: DeliveryEvidence[], remainingGap: string | null, occurredAt: string | null, owner: string | null = null): DeliveryTraceStep {
  return { key, label, status, owner, occurredAt, detail, evidence, remainingGap };
}

function reviewOnlyTrace(projectId: string, itemId: string): DecisionDeliveryTrace {
  return { id: `trace:${itemId}`, projectId, evidenceRestricted: false, proposalId: null, decisionRecordId: null, title: "Review signal", status: "review_only", completedSteps: 0, applicableSteps: 0, receiptEligible: false, receiptBlockers: ["Create a persisted change proposal before delivery can be traced."], receipt: null, steps: [], generatedAt: new Date().toISOString(), limitations: ["Signals are not decisions and cannot receive a delivery receipt."] };
}

function proposalIdFromItem(itemId: string) {
  return itemId.startsWith("proposal:") ? itemId.slice("proposal:".length) : null;
}

// Resolve each relationship separately before pooling evidence. A context-only
// link cannot donate a check or deployment to an unrelated implementation.
async function qualifyingEvidence(db: Prisma.TransactionClient, projectId: string, orgId: string,
  links: FdeDecisionEngineeringLink[], runs: AgentRun[]) {
  if (links.length > 100) return { links: [], evidence: [] };
  const groups = await linkProviders(db, projectId, orgId, links);
  const evidence = new Map<string,LinkedProvider>();
  const credited: FdeDecisionEngineeringLink[] = [];
  for (const [index,link] of links.entries()) {
    const proof = link.metadataJson;
    const rows = groups[index];
    if (!implementationLink(link) || !rows.length || !proof || typeof proof !== "object" || Array.isArray(proof) ||
        proof.__delivery !== linkProof(link,rows)) continue;
    const anchors = rows.filter(row => {
      const item = githubEvidence(row);
      if (link.targetType === "agent_run")
        return runs.some(run => run.id === link.targetRef && runMatchesEvidence(run,item));
      if (link.targetType === "pull_request") return row.evidenceType === "github_pull_request" &&
        isImplementationEvidence(item) && samePullRequest(link.targetRef,row) &&
        runs.some(run=>runMatchesEvidence(run,item) && samePullRequest(run.prUrl ?? "",row));
      if (link.targetType === "branch") return isImplementationEvidence(item) && row.branch === link.targetRef;
      return link.targetType === "file" && ["github_commit_file","github_pull_request_file"].includes(row.evidenceType) &&
        row.path === link.targetRef;
    }).map(githubEvidence);
    let matched = false;
    for (const row of rows) {
      const item = githubEvidence(row);
      if (!isImplementationEvidence(item) && !isTestEvidence(item) && !isDeploymentEvidence(item)) continue;
      if (!anchors.some(anchor=>sameRevision(anchor,item))) continue;
      evidence.set(row.id, row);
      matched = true;
    }
    if (matched) credited.push(link);
  }
  return { links: credited, evidence: await currentResults(db, projectId, orgId, evidence) };
}

// An exact link is required for positive credit. Check the entire active
// revision for later failures too, including observations the author omitted.
// Resolve outcomes before filtering by success, independent of input order.
async function currentResults(db: Prisma.TransactionClient, projectId: string, orgId: string,
  linked: Map<string, LinkedProvider>): Promise<DeliveryEvidence[]> {
  const revisions = new Map<string, LinkedProvider>();
  const scope = (row: LinkedProvider) => row.repositoryLinkId + ":" + row.sha?.toLowerCase();
  for (const row of linked.values()) revisions.set(scope(row), row);
  if (!revisions.size || revisions.size > 100) return [];
  const active = { orgId, status: "active" as const, archivedAt: null };
  const events = await db.gitHubEngineeringEvidence.findMany({
    where: { projectId, orgId, evidenceStatus: "active", repository: active,
      installation: { ...active, suspendedAt: null }, repositoryLink: { ...active, projectId },
      evidenceType: { in: ["github_check_run", "github_workflow_run", "github_deployment", "github_deployment_status"] },
      OR: [...revisions.values()].map(row => ({ repositoryLinkId: row.repositoryLinkId,
        sha: { equals: row.sha, mode: "insensitive" as const } }))
    },
    select: providerSelect, take: 1001
  });
  if (events.length > 1000) return []; // An incomplete inventory cannot establish the latest result.
  const observations = new Map(linked);
  for (const row of events) {
    const anchor = revisions.get(scope(row));
    if (!anchor) continue;
    if (row.orgId !== orgId || row.projectId !== projectId || row.installationId !== anchor.installationId ||
        row.repositoryId !== anchor.repositoryId || row.githubRepositoryId !== anchor.githubRepositoryId ||
        !sameRevision(githubEvidence(row), githubEvidence(anchor))) return [];
    const original = linked.get(row.id);
    if (original && lineageDigest(row) !== lineageDigest(original)) return [];
    observations.set(row.id, row);
  }
  const results: DeliveryEvidence[] = [];
  for (const key of revisions.keys()) {
    const checks = new Map<string, LinkedProvider[]>(), deployments: LinkedProvider[] = [];
    for (const row of observations.values()) {
      if (scope(row) !== key) continue;
      const item = githubEvidence(row);
      if (isImplementationEvidence(item) && linked.has(row.id)) results.push(item);
      if (isTestEvidence(item)) {
        // A rerun can have a new provider ID. Distinct named checks
        // must each pass. Unnamed rows cannot clear one another.
        const identity = JSON.stringify([row.evidenceType, row.title?.trim() ? "name" : "id",
          row.title?.trim() ? row.title : row.providerId]);
        const group = checks.get(identity) ?? [];
        group.push(row);
        checks.set(identity, group);
      }
      if (isDeploymentEvidence(item) && ["production", "prod"].includes(item.environment?.toLowerCase() ?? "")) {
        deployments.push(row);
      }
    }
    // An undated event or contradictory tie has no provable winner.
    const newest = (rows: LinkedProvider[]) => {
      const last = Math.max(...rows.map(row => row.occurredAt?.getTime() ?? NaN));
      return Number.isFinite(last) ? rows.filter(row => row.occurredAt?.getTime() === last) : [];
    };
    const suites = [...checks.values()].map(newest);
    if (suites.every(suite => suite.length && suite.every(row => isPassingEvidence(githubEvidence(row))))) {
      results.push(...suites.flat().filter(row => linked.has(row.id)).map(githubEvidence));
    }
    const latest = newest(deployments);
    if (latest.every(row => isSuccessfulDeployment(githubEvidence(row)))) {
      results.push(...latest.filter(row => linked.has(row.id)).map(githubEvidence));
    }
  }
  return results;
}

function samePullRequest(ref: string, row: LinkedProvider) {
  if (!row.pullRequestNumber || row.pullRequestNumber < 1) return false;
  const repo = row.repositoryOwner + "/" + row.repositoryName;
  const url = "https://github.com/"+repo+"/pull/"+row.pullRequestNumber;
  return [repo+"#"+row.pullRequestNumber,url,url+"/"].some(value=>value.toLowerCase()===ref.toLowerCase());
}

function githubEvidence(row: { id: string; evidenceType: string; providerId?: string; title: string | null; summary: string | null; status: string | null; occurredAt: Date | null; sourceUrl: string | null; sha?: string | null; repositoryOwner?: string | null; repositoryName?: string | null; payloadJson?: unknown }): DeliveryEvidence {
  const payload = row.payloadJson as Record<string, unknown> | null;
  // A deployment webhook carries the task name in status. The separate
  // deployment_status webhook carries the outcome.
  const declared = row.evidenceType === "github_deployment_status" ? payload?.state :
    ["github_check_run", "github_workflow_run"].includes(row.evidenceType) ? payload?.conclusion : null;
  const inconsistent = declared != null && (typeof declared !== "string" ||
    declared.toLowerCase() !== row.status?.toLowerCase());
  const status = row.evidenceType === "github_deployment" ? "requested" : inconsistent ? "unverified" : row.status;
  return { identity: row.providerId ?? null, sha: row.sha, repository: row.repositoryOwner && row.repositoryName ? `${row.repositoryOwner}/${row.repositoryName}` : null, environment: typeof payload?.environment === "string" ? payload.environment : null, id: `github:${row.evidenceType}:${row.id}`, label: row.title ?? humanize(String(row.evidenceType)), detail: row.summary, status, occurredAt: row.occurredAt?.toISOString() ?? null, openTarget: row.sourceUrl ? { targetType: "external_url", targetRef: { url: row.sourceUrl } } : { targetType: "github_evidence", targetRef: { evidenceId: row.id } } };
}

function component(key: ContextHealthComponent["key"], label: string, state: HealthState, summary: string, detail: string[], openTarget: ContextHealthComponent["openTarget"]): ContextHealthComponent {
  return { key, label, state, summary, detail: unique(detail), openTarget };
}

function deliveryRunRef(run: { id: string }) {
  return { kind: "agent_run", id: run.id, hash: selectedDigest(run, runIdentity) };
}

type DeliveryProposal = Parameters<typeof manualReplacement>[0] & {
  id: string; title: string; summary: string; status: string; acceptedAt?: Date | null; updatedAt: Date;
  decisionRecord?: { statement: string } | null;
};
function deliveryWording(proposal: DeliveryProposal) {
  const resolved = resolveApprovalWording(proposal);
  if (resolved.ambiguous) return ambiguousWording;
  return resolved.explicit ?? proposal.decisionRecord?.statement ?? proposal.summary;
}

function releaseProposal(proposal: DeliveryProposal): ReleaseTruthItem {
  return { id: `proposal:${proposal.id}`, label: proposal.title, detail: deliveryWording(proposal), status: proposal.status, occurredAt: (proposal.acceptedAt ?? proposal.updatedAt).toISOString(), openTarget: { targetType: "change_proposal", targetRef: { proposalId: proposal.id } } };
}

function releaseEvidence(item: DeliveryEvidence): ReleaseTruthItem {
  return { id: item.id, label: item.label, detail: item.detail ?? "Persisted engineering evidence", status: item.status ?? "recorded", occurredAt: item.occurredAt, openTarget: item.openTarget };
}

function releaseFinding(finding: { id: string; summary: string; severity: string; updatedAt: Date; suggestedAction: string | null }): ReleaseTruthItem {
  return { id: `fde:${finding.id}`, label: finding.summary, detail: finding.suggestedAction ?? "Human review required.", status: finding.severity, occurredAt: finding.updatedAt.toISOString(), openTarget: { targetType: "fde_finding", targetRef: { findingId: finding.id } } };
}

const githubEvidenceSelect = {
  id: true, evidenceType: true, providerId: true, title: true, summary: true, status: true,
  occurredAt: true, createdAt: true, sourceUrl: true, sha: true, repositoryOwner: true,
  repositoryName: true, payloadJson: true
} as const;

function byOccurredAtDesc(a: DeliveryEvidence, b: DeliveryEvidence) {
  return Date.parse(b.occurredAt ?? "") - Date.parse(a.occurredAt ?? "");
}

function assessProductionCandidate(observations: DeliveryEvidence[]) {
  const production = observations.filter((item) => isDeploymentEvidence(item) && ["production", "prod"].includes(item.environment?.toLowerCase() ?? ""));
  const repositories = new Set(production.map((item) => item.repository).filter((value): value is string => Boolean(value)));
  if (!production.length) return { candidate: null, unknown: true, reason: "Production candidate could not be identified from authorized persisted evidence." };
  if (repositories.size > 1) return { candidate: null, unknown: true, reason: "Production observations span multiple repositories; no release candidate scope is selected." };
  const latest = production[0];
  if (!latest.occurredAt || !Number.isFinite(Date.parse(latest.occurredAt)) || !sameRevision(latest, latest)) {
    return { candidate: null, unknown: true, reason: "Latest production observation is missing a full revision or repository identity." };
  }
  return { candidate: latest, unknown: false, reason: null as string | null };
}

function latestEvidenceByIdentity(items: DeliveryEvidence[]) {
  const latest = new Map<string, DeliveryEvidence>();
  for (const item of items.sort(byOccurredAtDesc)) {
    const identity = item.identity ?? item.id;
    if (!latest.has(identity)) latest.set(identity, item);
  }
  return [...latest.values()];
}

function briefRefs(content:WeeklyBriefContent):LineageRef[]|null {
  if (!content) return null;
  const refs:LineageRef[]=[];
  for (const group of [content.whatChanged,content.approved,content.rejected,content.implemented,content.blocked,
    content.needsDecision,content.possibleDrift,content.missingEvidence]) {
    if (!Array.isArray(group)) return null;
    for(const item of group) {
      const ref = item && typeof item.id==="string" && evidenceReference(item.id);
      if(!ref) return null;
      refs.push(ref);
    }
  }
  return refs;
}

function evidenceReference(id:string): LineageRef | null {
  const [prefix,item,providerId,...rest] = id.split(":");
  if (rest.length || !item) return null;
  if (prefix==="source" && providerId && ["document_section","thread","message"].includes(item)) return {kind:item,id:providerId};
  if (prefix==="github" && providerId) return {kind:"github_evidence",id:providerId};
  if (prefix==="engineering" && providerId) return {kind:"engineering_evidence",id:providerId};
  const kind = new Map([["timeline","project_event"],["decision","decision_record"],["proposal","change_proposal"],
    ["agent-run","agent_run"],["fde","fde_finding"]]).get(prefix);
  return kind && !providerId ? {kind,id:item} : null;
}

function restrictedReceipt(row: Pick<DecisionReceipt,"contentHash"|"issuedAt">) {
  return {immutable:true as const,contentHash:row.contentHash,issuedAt:row.issuedAt.toISOString(),
    reason:"The original receipt or its supporting evidence cannot currently be verified."};
}

function weeklyBriefDto(row: { id: string; weekStart: Date; weekEnd: Date; sourceFingerprint: string; contentJson: unknown; generatedAt: Date }): WeeklyBriefDto {
  return { id: row.id, weekStart: dateOnly(row.weekStart), weekEnd: dateOnly(row.weekEnd), sourceFingerprint: row.sourceFingerprint, content: withoutLineage(row.contentJson) as WeeklyBriefContent, generatedAt: row.generatedAt.toISOString() };
}

function receiptDto(row: { id: string; proposalId: string; decisionRecordId: string | null; receiptVersion: number; contentHash: string; receiptJson: unknown; issuedAt: Date }): DecisionReceiptDto {
  return { id: row.id, proposalId: row.proposalId, decisionRecordId: row.decisionRecordId, receiptVersion: row.receiptVersion, contentHash: row.contentHash, content: withoutLineage(row.receiptJson) as DecisionReceiptContent, issuedAt: row.issuedAt.toISOString(), immutable: true };
}

function currentUtcWeek() {
  const now = new Date();
  const day = now.getUTCDay() || 7;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day + 1));
  const end = new Date(start.getTime() + 7 * 86_400_000);
  return { start, end };
}

function dateOnly(value: Date) { return value.toISOString().slice(0, 10); }
function sha256(value: string) { return createHash("sha256").update(value).digest("hex"); }
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  return JSON.stringify(value);
}
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : []; }
function unique(values: string[]): string[] { return Array.from(new Set(values.filter(Boolean))); }
function uniqueByNormalizedText(values: string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.trim().replace(/\s+/g, " ").replace(/[.:]+$/, "").toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function formatConflict(title: string, summary: string) {
  const cleanTitle = title.trim();
  const cleanSummary = summary.trim();
  const comparableTitle = cleanTitle.replace(/[.:]+$/, "").toLocaleLowerCase();
  const comparableSummary = cleanSummary.replace(/[.:]+$/, "").toLocaleLowerCase();
  return comparableTitle === comparableSummary
    ? cleanTitle
    : `${cleanTitle}: ${cleanSummary}`;
}
function humanize(value: string) { return value.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase()); }
function latestDate(items: DeliveryEvidence[]) { return latestIso(items.map((item) => item.occurredAt).filter((value): value is string => Boolean(value))); }
function latestIso(values: string[]) { return values.length ? [...values].sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null : null; }
function summarizeJson(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return unique(value.flatMap(summarizeJson)).slice(0, 30);
  if (typeof value !== "object") return [String(value)];
  return unique(Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => summarizeJson(entry).map((line) => `${humanize(key)}: ${line}`))).slice(0, 30);
}
