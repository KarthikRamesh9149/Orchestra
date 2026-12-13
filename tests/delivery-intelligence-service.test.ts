import { describe, expect, it, vi } from "vitest";
import { linkProof, type LinkedProvider } from "../src/modules/fde-readiness/link-proof.js";
import { proposalReviewDigest, type ProposalWithEvidence } from "../src/modules/changes/decision-snapshot.js";
import { proposalEvidenceText } from "../src/modules/changes/approval-wording.js";
import { bindRevision } from "../src/lib/retrieval/revision-identity.js";
import { DeliveryIntelligenceService } from "../src/modules/delivery/service.js";
import { lineageDigest, proposalDigest, runIdentity, selectedDigest } from "../src/lib/retrieval/lineage-digest.js";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const PROPOSAL_ID = "44444444-4444-4444-8444-444444444444";
const now = new Date("2026-08-24T01:00:00.000Z");
const sha = "a".repeat(40);

function evidence(id: string, sourceSubType: string, status: string, summary: string) {
  return { id, provider: "github", sourceType: "github", providerRawId:"raw-"+id,repositoryLinkId:"link",
    metadataJson:{githubEvidenceId:"raw-"+id},updatedAt:now,sourceSubType, title: sourceSubType, summary, status, sha, repositoryOwner: "org", repositoryName: "repo", occurredAt: now, sourceUrl: `https://github.com/org/repo/${id}`, environment: "production", archivedAt: null };
}

function githubEvidence(id: string, evidenceType: string, status: string, summary: string, overrides: Record<string, unknown> = {}) {
  return { id, evidenceType, providerId: `${evidenceType}:${id}`, title: evidenceType, summary, status, sha, repositoryOwner: "org", repositoryName: "repo", occurredAt: now, sourceUrl: `https://github.com/org/repo/${id}`, payloadJson: { environment: "production" }, evidenceStatus: "active", createdAt: now, ...overrides };
}

function harness(options: { deploymentStatus?: string; deploymentSummary?: string } = {}) {
  const sourceMessage = { id: "message-1", bodyHash: lineageDigest("OAuth approval from the fixture thread") };
  const proposal = {
    id: PROPOSAL_ID, projectId: PROJECT_ID, title: "Ship the approved login change", summary: "Add approved Google login.", proposalType: "requirement_change", status: "accepted",
    acceptedAt: now, acceptedBy: ACTOR.userId, acceptedBrainVersionId: "brain-version-1", decisionRecordId: "decision-1", externalEvidenceRefsJson: [], impactSummaryJson: { areas: ["Authentication"] },
    links: [{ id: "link-1", projectId: PROJECT_ID, linkType: "message", linkRefId: sourceMessage.id, relationship: "supports", createdAt: now }],
    sourceMessageCount: 1,
    lineageJson: { __lineage: { v: 1, refs: [{ kind: "message", id: sourceMessage.id, hash: sourceMessage.bodyHash }] } },
    decisionRecord: { id:"decision-1", projectId:PROJECT_ID, status:"accepted", title:"Approved login", acceptedBy:ACTOR.userId, acceptedAt:now, statement: "Google login is required before launch." }, accepter: { displayName: "Truth Approver" }, decisionReceipt: null,
    createdAt: now, updatedAt: now
  };
  const projectedLinks = () => proposal.links.map(({ projectId, linkType, linkRefId, relationship }) =>
    ({ projectId, linkType, linkRefId, relationship }));
  const projectBrain = () => ({
    whatTheProductIs: "A login service", whoItIsFor: [], mainFlows: [], modules: [], constraints: [], integrations: [],
    unresolvedAreas: [], acceptedDecisions: [], evidenceRefs: [],
    recentAcceptedChanges: [{ proposalId: proposal.id, title: proposal.title,
      summary: proposalEvidenceText(proposal) ?? proposal.summary }],
    __lineage: { v: 1, refs: [{ kind: "change_proposal", id: proposal.id, hash: proposalDigest(proposal, projectedLinks()) }] }
  });
  const brain = { id: proposal.acceptedBrainVersionId, projectId: PROJECT_ID, artifactType: "product_brain",
    status: "accepted", acceptedAt: now as Date | null, payloadJson: projectBrain() };
  const successor = { ...brain, id: "brain-version-2", payloadJson: projectBrain() };
  const run = { id: "run-1", projectId: PROJECT_ID, orgId: ACTOR.orgId, updatedByUserId: ACTOR.userId, contextPackId: "pack-1", taskTitle: "Implement login", status: "accepted",
    humanReviewResult: "accepted", testStatus: "passed", prUrl: "https://github.com/org/repo/pull/1",
    commitSha: sha, outputSummary: "done", updatedAt: now, reviewedAt: now, createdByUserId: "author",
    reviewedByUserId: ACTOR.userId, requiresHumanReview: false, unverifiedClaims: false, exportRefJson: {} };
  const artifact = (id: string) => id === brain.id ? brain : id === successor.id ? successor : {
    id, projectId: PROJECT_ID, artifactType: "brain_graph", status: "accepted", acceptedAt: now,
    payloadJson: { __lineage: { v: 1, refs: [{ kind: "project", id: PROJECT_ID }] } }
  };
  const rows = [
    evidence("commit-1", "commit", "completed", "Implementation commit"),
    evidence("test-1", "check_run", "success", "Release tests passed"),
    evidence("deploy-1", "deployment_status", options.deploymentStatus ?? "succeeded", options.deploymentSummary ?? "Production deployment succeeded")
  ];
  const providers: LinkedProvider[] = rows.map(row => ({
    id: row.providerRawId, providerId: row.providerRawId, orgId: ACTOR.orgId, projectId: PROJECT_ID,
    repositoryLinkId: "link", repositoryId: "r", installationId: "i", githubRepositoryId: "provider-repo",
    repository: { installationId: "i", owner: "org", name: "repo", githubRepositoryId: "provider-repo" },
    repositoryLink: { installationId: "i", repositoryId: "r" },
    evidenceType: row.id === "commit-1" ? "github_commit" : row.id === "test-1" ? "github_check_run" : "github_deployment_status",
    repositoryOwner: "org", repositoryName: "repo", sha, status: row.status, title: row.title, summary: row.summary,
    payloadJson: { environment: "production" }, occurredAt: now, updatedAt: now,
    sourceUrl: row.sourceUrl, pullRequestNumber: null, path: null, branch: null
  }));
  const prisma = {
    project: { findFirst: vi.fn().mockResolvedValue({ id: PROJECT_ID }), findUnique:vi.fn().mockResolvedValue({orgId:ACTOR.orgId}) },
    projectMember: {findFirst:vi.fn().mockResolvedValue({id:"membership",user:{displayName:"Owner"},projectRole:"manager",project:{orgId:ACTOR.orgId}})},
    $queryRaw: vi.fn().mockImplementation(async (sql: TemplateStringsArray) => {
      const text = sql.join("");
      if (text.includes("dashboard snapshot")) return [{ snapshot: "1:2:" }];
      if (text.includes("dashboard delivery")) return [{ id: ACTOR.userId, snapshot: "1:2:" }];
      return [{ id: "membership", projectId: PROJECT_ID, orgId: ACTOR.orgId, userId: ACTOR.userId,
        projectRole: "manager", isActive: true, canApproveTruthChanges: true }];
    }),
    specChangeProposal: { findFirst: vi.fn().mockResolvedValue(proposal), findUniqueOrThrow: vi.fn().mockResolvedValue(proposal), findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    decisionRecord: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    truthInboxItemState: { findUnique: vi.fn().mockResolvedValue({ sourceFingerprint: proposalReviewDigest(proposal as unknown as ProposalWithEvidence), assignedUserId: ACTOR.userId, assignedUser: { displayName: "Karthik", email: "k@example.com" }, updatedAt: now }) },
    liveDocSectionRevision: { findMany: vi.fn().mockResolvedValue([]) },
    agentContextPackSource: { findMany: vi.fn().mockResolvedValue([{ pack: { id: "pack-1", title: "Implementation preflight", generatedAt: now, status: "active" } }]) },
    fdeDecisionEngineeringLink: { findMany: vi.fn().mockResolvedValue([{ evidenceIdsJson: rows.map((row) => row.id), updatedAt: now }]) },
    agentRun: { findMany: vi.fn().mockResolvedValue([run]) },
    auditEvent: { findMany: vi.fn() },
    artifactVersion: { findFirst: vi.fn(async ({ where }: { where: { id: string; projectId: string } }) => {
      const row = artifact(where.id ?? (brain.status === "accepted" ? brain.id : successor.id));
      return row.projectId === where.projectId ? row : null;
    }) },
    brainNode: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(1) },
    fdeReadinessFinding: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0), findFirst: vi.fn().mockResolvedValue(null) },
    projectCodingRequirements: { findMany: vi.fn().mockResolvedValue([]) },
    projectResponsibility: { findMany: vi.fn().mockResolvedValue([]) },
    engineeringEvidenceItem: { findMany: vi.fn().mockResolvedValue(rows) },
    gitHubEngineeringEvidence: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    agentMarkdownFileVersion: { findFirst: vi.fn().mockResolvedValue(null) },
    agentQualityReview: { findMany: vi.fn().mockResolvedValue([]) },
    document: { count: vi.fn().mockResolvedValue(1) },
    socratesResponseFeedback: { count: vi.fn().mockResolvedValue(0) },
    projectEvent: { findMany:vi.fn().mockResolvedValue([]) },
    weeklyExecutiveBrief: { findFirst: vi.fn().mockResolvedValue(null), upsert:vi.fn(async ({create}:any)=>({...create,id:"weekly",generatedAt:now})) },
    decisionReceipt: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn(async ({ create }: any) => ({ ...create, id: "receipt-1", receiptVersion: 1 }))
    }
  };
  const projectService = { ensureProjectMemberCanUseSocrates: vi.fn().mockResolvedValue({ projectRole: "manager" }), ensureProjectTruthApprover: vi.fn().mockResolvedValue({
    member: { id: "membership", projectId: PROJECT_ID, userId: ACTOR.userId,
      projectRole: "manager", isActive: true, canApproveTruthChanges: true }
  }) };
  const contextPacks = { createPack: vi.fn().mockResolvedValue({ id: "pack-new", title: "Preflight", bodyMarkdown: "# Preflight", sources: [], sourceCount: 0, evidenceCount: 0, warnings: [], limitations: [] }) };
  // The resolver reads live rows separately from the potentially stale
  // denormalized projections mocked by each test.
  const revoked = new Set<string>();
  const pack = {id:"pack-1",generatedAt:now,bodyMarkdown:"Implement login",sourceCount:1,
    sources:[{id:"source",orgId:ACTOR.orgId,projectId:PROJECT_ID,sourceRefType:"change_proposal",sourceRefId:PROPOSAL_ID}],
    sectionsJson:{__lineage:{v:1,refs:[{kind:"change_proposal",id:PROPOSAL_ID}]}}};
  const decisionPack = {
    ...pack, id: "independent-decision-pack", title: "Original decision", bodyMarkdown: proposal.decisionRecord.statement,
    sources: [{ id: "decision-source", orgId: ACTOR.orgId, projectId: PROJECT_ID, sourceRefType: "decision_record", sourceRefId: proposal.decisionRecord.id }],
    sectionsJson: { __lineage: { v: 1, refs: [{ kind: "decision_record", id: proposal.decisionRecord.id, hash: lineageDigest(proposal.decisionRecord) }] } }
  };
  const liveEvent = {id:"event",source:"manual",updatedAt:now,linkedRefType:null,linkedRefId:null,lineageJson:null};
  const route = {id:"route",provider:"orchestra",sourceType:"route_registry",updatedAt:now};
  run.exportRefJson = { __lineage: { v: 1, refs: [{ kind: "agent_pack", id: pack.id, hash: lineageDigest(pack) }] } };
  const reviewedDigest = lineageDigest({ run: run.id, status: "completed" });
  const witness = { orgId: ACTOR.orgId, projectId: PROJECT_ID, entityType: "agent_run", entityId: run.id,
    actorUserId: ACTOR.userId, eventType: "agent_run_accepted", payloadJson: {
      reviewResult: "accepted", previousStatus: "completed", newStatus: "accepted", agentRunId: run.id,
      resultDigest: selectedDigest(run, runIdentity), reviewedDigest,
      approvalDigest: lineageDigest({ v: 1, domain: "agent_run_accepted", reviewedDigest, run })
    } };
  prisma.auditEvent.findMany.mockResolvedValue([witness]);
  const projections:Record<string,(id:string)=>unknown> = {
    documentSection: id => ({ id, documentVersionId: "doc-version", parseRevision: 1 }),
    documentVersion: id => ({ id, document: { currentVersionId: id }, parseRevision: 1, checksumSha256: "doc-hash" }),
    communicationMessage:id=>({id,bodyHash:sourceMessage.bodyHash,provider:"manual_import",connectorId:"c",projectId:PROJECT_ID,isDeletedByProvider:false,
      connector:{provider:"manual_import",projectId:PROJECT_ID,status:"connected"},thread:{connectorId:"c",provider:"manual_import",projectId:PROJECT_ID}}),
    specChangeProposal:id=>id===PROPOSAL_ID
      ? { ...proposal, decisionRecord: undefined, links: projectedLinks() }
      : { id, sourceMessageCount: 0, updatedAt: now, lineageJson: null, links: [] },
    decisionRecord:id=>({...proposal.decisionRecord,id}),
    projectMember:id=>({id,userId:ACTOR.userId,isActive:true,projectRole:"manager",roleInProject:"owner",user:{displayName:"Owner"}}),
    liveDocSectionRevision: id => ({ ...revision, id, proposal, draft: null }),
    artifactVersion:artifact,
    agentContextPack:id=>id === decisionPack.id ? decisionPack : {...pack,id,
      sources:pack.sources.map(source=>({...source,title:proposal.title,
        excerpt:proposalEvidenceText(proposal)?.slice(0,2000) ?? null,evidenceStatus:"accepted_change"}))},
    agentRun:id=>({ ...run, id }),
    engineeringEvidenceItem:id=>id==="route" ? route :
      {...rows.find(row=>row.id===id),id,sourceType:"github",providerRawId:"raw-"+id,
        metadataJson:{githubEvidenceId:"raw-"+id},repositoryLinkId:"link",updatedAt:now},
    gitHubEngineeringEvidence:id=>providers.find(row=>row.id===id) ?? ({id,providerId:id,repositoryLinkId:"link",repositoryId:"r",installationId:"i",
      repositoryOwner:"org",repositoryName:"repo",sha,
      repository:{installationId:"i"},repositoryLink:{installationId:"i",repositoryId:"r"},updatedAt:now}),
    fdeReadinessFinding:id=>({id,evidenceIdsJson:["route"],updatedAt:now,
      metadataJson:{__lineage:{v:1,refs:[{kind:"engineering_evidence",id:route.id,hash:lineageDigest(route)}]}}}),
    projectCodingRequirements:id=>({id,artifactVersionId:"approved-tests",mermaidDiagramId:null,updatedAt:now}),
    projectEvent:id=>({...liveEvent,id})
  };
  let revision: Record<string, unknown> = {};
  const stageRevision = (eventType: "proposal_created" | "proposal_rejected" | "proposal_accepted") => {
    Object.assign(proposal, { impactSummaryJson: { changeSource: "live_doc_edit" },
      newUnderstandingJson: { sectionKey: "overview", content: "Reviewed overview" } });
    brain.payloadJson = projectBrain();
    revision = bindRevision({ id: "revision-1", projectId: PROJECT_ID, proposalId: proposal.id, actorUserId: ACTOR.userId,
      sectionKey: "overview", documentSectionId: null, eventType, nextContent: "Reviewed overview", createdAt: now,
      lineageJson: proposal.lineageJson });
    prisma.liveDocSectionRevision.findMany.mockResolvedValue([revision]);
  };
  const link = {id:"delivery-link",decisionId:"decision-1",orgId:ACTOR.orgId,projectId:PROJECT_ID,
    targetType:"agent_run",targetRef:run.id,relationshipType:"implements_decision",confidence:"exact_link",
    createdByUserId:ACTOR.userId,updatedAt:now,evidenceIdsJson:rows.map(row=>row.id),
    metadataJson:{__lineage:{v:1,refs:[
      {kind:"decision_record",id:"decision-1",hash:lineageDigest(projections.decisionRecord("decision-1"))},
      ...rows.map(row=>({kind:"engineering_evidence",id:row.id,hash:lineageDigest(projections.engineeringEvidenceItem(row.id))})),
      ...rows.map(row=>({kind:"github_evidence",id:"raw-"+row.id,hash:lineageDigest(projections.gitHubEngineeringEvidence("raw-"+row.id))}))
    ]},__delivery:""}};
  link.metadataJson.__delivery=linkProof(link,providers);
  const directLink = (targetType: string,targetRef: string) => {
    link.targetType=targetType;
    link.targetRef=targetRef;
    link.evidenceIdsJson=providers.map(row=>row.id);
    link.metadataJson.__lineage.refs=[link.metadataJson.__lineage.refs[0],
      ...providers.map(row=>({kind:"github_evidence",id:row.id,hash:lineageDigest(row)}))];
    link.metadataJson.__delivery=linkProof(link,providers);
  };
  prisma.fdeDecisionEngineeringLink.findMany.mockResolvedValue([link]);
  projections.fdeDecisionEngineeringLink = id=>({...link,id});
  const db:Record<string,any> = {...prisma,$transaction:(fn:(tx:unknown)=>unknown)=>fn(db)};
  for (const [name,projection] of Object.entries(projections)) {
    const domain = db[name];
    db[name] = {...domain,findMany:(args:any) => args.select && Array.isArray(args.where?.id?.in)
      ? args.where.id.in.filter((id:string)=>!revoked.has(id)).map(projection) : domain.findMany(args)};
  }
  const service = new DeliveryIntelligenceService(db as any, projectService as any, { record: vi.fn(),recordWithClient:vi.fn() } as any, { getProjectIntegrationStatus: vi.fn().mockResolvedValue({ providers: [] }) } as any, contextPacks as any, {} as any, {} as any);
  return { service, prisma, link, providers, directLink, contextPacks, decisionPack, revoked, proposal, liveEvent, sourceMessage, brain, projectBrain, successor, run, stageRevision, witness };
}

describe("DeliveryIntelligenceService", () => {
  it("does not turn generated graph inventory into accepted truth or healthy evidence coverage", async () => {
    const { service, prisma } = harness();
    prisma.brainNode.count.mockResolvedValue(9);
    prisma.document.count.mockResolvedValue(2);
    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);
    const coverage = overview.contextHealth.components.find((item) => item.key === "evidence_coverage");
    expect(coverage).toMatchObject({ state: "attention", summary: "0 accepted decision(s); 0 accepted change(s)." });
    expect(coverage?.detail).toEqual(expect.arrayContaining(["2 source document(s) and 9 active Product Brain node(s) are stored as context; these counts do not establish approval."]));
  });

  it("counts actual project-wide approvals separately without inventing requirement-to-source coverage", async () => {
    const { service, prisma } = harness();
    prisma.decisionRecord.count.mockResolvedValue(3);
    prisma.specChangeProposal.count.mockImplementation(async ({ where }: any) => where.status === "accepted" ? 4 : 0);
    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);
    const coverage = overview.contextHealth.components.find((item) => item.key === "evidence_coverage");
    expect(coverage).toMatchObject({ state: "unknown", summary: "3 accepted decision(s); 4 accepted change(s)." });
    expect(prisma.decisionRecord.count).toHaveBeenCalledWith({ where: { projectId: PROJECT_ID, status: "accepted" } });
    expect(prisma.specChangeProposal.count).toHaveBeenCalledWith({ where: { projectId: PROJECT_ID, status: "accepted" } });
    expect(coverage?.detail.join(" ")).toContain("Requirement-to-source coverage has not been verified");
  });

  it("keeps an empty context inventory blocked", async () => {
    const { service, prisma } = harness();
    prisma.brainNode.count.mockResolvedValue(0);
    prisma.document.count.mockResolvedValue(0);
    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);
    expect(overview.contextHealth.components.find((item) => item.key === "evidence_coverage")?.state).toBe("blocked");
  });

  it("keeps review-only findings out of delivery and receipt claims", async () => {
    const { service } = harness();
    const trace = await service.getTrace(PROJECT_ID, "suggestion:signal-1", ACTOR);
    expect(trace).toMatchObject({ status: "review_only", evidenceRestricted: false, receiptEligible: false, steps: [] });
  });

  it.each(["rejected_alternative","decision_context","possible_related","influenced_by_decision","manual_linked",
    "supersedes_prior_approach","implements"])("never counts contextual or unsupported relationship %s",async relationshipType=>{
    const {service,link}=harness();
    link.relationshipType=relationshipType;
    const result=await service.getTrace(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR);
    expect(result.receiptEligible).toBe(false);
    expect(result.steps.filter(s=>["implementation_recorded","tests_passed","deployment_observed","implementation_verified"].includes(s.key))
      .every(s=>s.status==="blocked")).toBe(true);
  });

  it.each([
    ["pull_request","org/repo#1","org/other#1"],
    ["pull_request","https://github.com/org/repo/pull/1","https://github.com/org/repo/pull/14"],
    ["branch","release/login","release"],
    ["file","src/Login.ts","src/login.ts"]
  ])("requires an exact provider %s target for this revision", async (type,target,other) => {
    const { service, providers, directLink }=harness();
    if (type==="pull_request") Object.assign(providers[0],{
      evidenceType:"github_pull_request",pullRequestNumber:1,status:"merged"
    });
    if (type==="branch") providers[0].branch=target;
    if (type==="file") providers.push({...providers[0],id:"raw-file",providerId:"file-proof",
      evidenceType:"github_commit_file",path:target,status:"changed"});
    const trace=()=>service.getTrace(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR);
    directLink(type,other);
    expect((await trace()).receiptEligible).toBe(false);
    directLink(type,target);
    expect((await trace()).receiptEligible).toBe(true);
    // Keep the text match but move its only anchor off the verified revision.
    providers[type==="file"?3:0].sha="b".repeat(40);
    directLink(type,target);
    expect((await trace()).receiptEligible).toBe(false);
  });

  it.each(["unsealed","forged","repository","installation","scope","wrong run","review comment","changed provider"])(
    "refuses to mint an implementation receipt for %s evidence", async reason=>{
      const { service, link, providers, directLink, run, prisma }=harness();
      if (reason==="repository") providers[0].repository.name="different";
      if (reason==="installation") providers[0].repository.installationId="other";
      if (reason==="scope") providers[0].projectId="other";
      if (reason==="review comment") Object.assign(providers[1],{evidenceType:"github_review_comment",path:"src/private.ts"});
      if (reason==="review comment") directLink("file","src/private.ts");
      else directLink("agent_run",reason==="wrong run"?"unrelated-run":run.id);
      if (reason==="unsealed") Reflect.deleteProperty(link.metadataJson,"__delivery");
      if (reason==="forged") link.metadataJson.__delivery="0".repeat(64);
      if (reason==="changed provider") providers[1].status="failed";
      const item="proposal:"+PROPOSAL_ID;
      const result=await service.getTrace(PROJECT_ID,item,ACTOR);
      expect(result.receiptEligible).toBe(false);
      expect(result.steps.find(s=>s.key==="implementation_verified")).toMatchObject({status:"blocked",evidence:[]});
      await expect(service.issueReceipt(PROJECT_ID,item,ACTOR)).rejects.toMatchObject({statusCode:409});
      expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
    });

  it("withholds a stored claim after deleting only its original link pin",async()=>{
    const {service,prisma,proposal}=harness();
    const item="proposal:"+PROPOSAL_ID;
    const first=await service.issueReceipt(PROJECT_ID,item,ACTOR);
    const stored=await prisma.decisionReceipt.upsert.mock.results[0].value;
    expect(stored.receiptJson.__lineage.refs.some((ref: {kind:string})=>ref.kind==="fde_link")).toBe(true);
    stored.receiptJson.__lineage.refs=stored.receiptJson.__lineage.refs.filter((ref: {kind:string})=>ref.kind!=="fde_link");
    prisma.specChangeProposal.findFirst.mockResolvedValue({...proposal,decisionReceipt:stored});
    expect(await service.getTrace(PROJECT_ID,item,ACTOR)).toMatchObject({receipt:null,receiptEligible:false,
      restrictedReceipt:{contentHash:first.contentHash}});
  });

  it.each([{confidence:"unverified"},{confidence:"weak_semantic"},{confidence:"strong_semantic"},
    {confidence:"manual_linked"},{targetType:"manual"},{targetRef:"some-other-run"},{targetType:"github_commit"}])(
    "withholds issued proof when link meaning changes without a clock change %o",async change=>{
      const {service,link,prisma,proposal}=harness();
      const item="proposal:"+PROPOSAL_ID;
      const first=await service.issueReceipt(PROJECT_ID,item,ACTOR);
      const stored=await prisma.decisionReceipt.upsert.mock.results[0].value;
      prisma.specChangeProposal.findFirst.mockResolvedValue({...proposal,decisionReceipt:stored});
      Object.assign(link,change);
      expect(await service.getTrace(PROJECT_ID,item,ACTOR)).toMatchObject({receiptEligible:false,receipt:null,
        restrictedReceipt:{contentHash:first.contentHash}});
      await expect(service.issueReceipt(PROJECT_ID,item,ACTOR)).rejects.toMatchObject({statusCode:409});
    });

  it("removes the owner from a changed proposal even when the same user's membership survives",async()=>{
    const {service,proposal}=harness();
    const read=async()=>(await service.getTrace(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR)).steps.find(s=>s.key==="owner_assigned");
    expect(await read()).toMatchObject({status:"complete"});
    proposal.title="Different task";
    expect(await read()).toMatchObject({status:"pending",evidence:[]});
  });

  it("retains the exact accepted statement when the source is gone and the proposal has no independent decision",async()=>{
    const {service,proposal,revoked}=harness();
    Object.assign(proposal,{decisionRecordId:null,decisionRecord:null,newUnderstandingJson:{statement:"Require five reviewers."}});
    revoked.add("message-1");
    const result=await service.getTrace(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR);
    expect(result.steps[0].detail).toBe("Require five reviewers.");
    expect(JSON.stringify(result)).not.toContain(proposal.summary);
  });

  it("distinguishes an explicit approval from an older decision on restricted reads",async()=>{
    const {service,proposal,revoked}=harness();
    Object.assign(proposal,{newUnderstandingJson:{statement:"Approve the replacement."}});
    revoked.add("message-1");
    const read=()=>service.getTrace(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR);
    expect((await read()).steps[0].detail).toBe("Approve the replacement.");
    Object.assign(proposal,{newUnderstandingJson:{statement:"Approve A.",text:"Approve B."}});
    expect((await read()).steps[0].detail).toBe(proposal.decisionRecord.statement);
    Object.assign(proposal,{decisionRecord:null,decisionRecordId:null});
    expect((await read()).steps[0].detail).toBe("Approved wording is unavailable.");
  });

  it("requires the complete persisted decision-to-delivery evidence chain", async () => {
    const { service } = harness();
    const trace = await service.getTrace(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
    expect(trace.status).toBe("delivered");
    expect(trace.evidenceRestricted).toBe(false);
    expect(trace.receiptEligible).toBe(true);
    expect(trace.receiptBlockers).toEqual([]);
    expect(trace.steps.find((step) => step.key === "tests_passed")?.status).toBe("complete");
    expect(trace.steps.find((step) => step.key === "deployment_observed")?.status).toBe("complete");
    expect(trace.steps.find((step) => step.key === "implementation_verified")?.status).toBe("complete");
  });

  it.each(["unrelated pointer", "wrong type", "missing acceptance", "other proposal", "wrong wording",
    "duplicate change", "missing pin", "duplicate pin", "stale snapshot", "revoked version"])(
    "requires the exact readable accepted Brain for the trace and receipt (%s)", async reason => {
      const { service, proposal, prisma, brain, revoked } = harness();
      const item = "proposal:" + proposal.id;
      const changes = brain.payloadJson.recentAcceptedChanges;
      const pins = brain.payloadJson.__lineage.refs;
      if (reason === "unrelated pointer") proposal.acceptedBrainVersionId = "another-readable-version";
      if (reason === "wrong type") brain.artifactType = "live_doc";
      if (reason === "missing acceptance") brain.acceptedAt = null;
      if (reason === "other proposal") changes[0].proposalId = "other";
      if (reason === "wrong wording") changes[0].summary = "Unapproved wording";
      if (reason === "duplicate change") changes.push({ ...changes[0] });
      if (reason === "missing pin") pins[0] = { kind: "message", id: "message-1", hash: proposal.lineageJson.__lineage.refs[0].hash };
      if (reason === "duplicate pin") pins.push({ ...pins[0] });
      if (reason === "stale snapshot") proposal.links[0].relationship = "unrelated";
      if (reason === "revoked version") revoked.add(brain.id);
      const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
      expect.soft(trace).toMatchObject({ status: "in_delivery", receiptEligible: false, receipt: null });
      expect.soft(trace.steps.find(step => step.key === "product_brain_updated")).toMatchObject({ status: "blocked", evidence: [] });
      await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ code: "decision_receipt_incomplete" });
      expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
    });

  it.each([true, false])("keeps a genuine carried approval and immutable receipt across publication (issued first %s)", async issuedFirst => {
    const { service, prisma, proposal, brain, successor, revoked } = harness();
    const item = "proposal:" + proposal.id;
    const issue = () => service.issueReceipt(PROJECT_ID, item, ACTOR);
    const read = () => service.getTrace(PROJECT_ID, item, ACTOR);
    if (!issuedFirst) brain.status = "superseded";
    const first = await issue();
    const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
    const original = JSON.stringify(stored);
    prisma.decisionReceipt.findUnique.mockResolvedValue(stored);
    Object.assign(proposal, { decisionReceipt: stored });
    brain.status = "superseded";
    const carried = await read();
    expect(carried.receipt).toEqual(first);
    expect(carried.steps.find(step => step.key === "product_brain_updated")?.evidence[0].id).toBe("brain:" + successor.id);
    expect(await issue()).toEqual(first);
    for (const version of [brain, successor]) {
      const change = version.payloadJson.recentAcceptedChanges[0];
      change.summary = "Incorrect summary";
      expect(await read()).toMatchObject({ receipt: null, receiptEligible: false, restrictedReceipt: { contentHash: first.contentHash } });
      change.summary = proposal.summary;
      revoked.add(version.id);
      expect(await read()).toMatchObject({ receipt: null, receiptEligible: false });
      revoked.delete(version.id);
    }
    revoked.add("message-1");
    expect(await read()).toMatchObject({ evidenceRestricted: true, receipt: null, receiptEligible: false });
    revoked.clear();
    expect((await read()).receipt).toEqual(first);
    expect(JSON.stringify(stored)).toEqual(original);
    expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(["draft", "failed", "superseded"])("never credits a %s successor as current truth", async status => {
    const { service, brain, successor, proposal } = harness();
    brain.status = "superseded";
    successor.status = status;
    const trace = await service.getTrace(PROJECT_ID, "proposal:" + proposal.id, ACTOR);
    expect(trace.steps.find(step => step.key === "product_brain_updated")).toMatchObject({ status: "blocked", evidence: [] });
    expect(trace.receiptEligible).toBe(false);
  });

  it.each(["proposal_created", "proposal_rejected", "proposal_accepted"] as const)("shows only the exact applied Live Doc revision for %s", async event => {
    const { service, stageRevision } = harness();
    stageRevision(event);
    const result = await service.getTrace(PROJECT_ID, "proposal:" + PROPOSAL_ID, ACTOR);
    const step = result.steps.find(step => step.key === "live_doc_updated");
    if (event === "proposal_accepted") {
      expect(step).toMatchObject({ status: "complete", evidence: [{ openTarget: {
        targetType: "live_doc_section", targetRef: { sectionKey: "overview", revisionId: "revision-1" }
      } }] });
    } else expect(step).toMatchObject({ status: "not_applicable", evidence: [] });
  });

  it("keeps an unproven run on the same pack as history without adding it to a valid receipt", async () => {
    const { service, prisma, proposal, run } = harness();
    const historical = { ...run, id: "unproven-run", taskTitle: "Earlier run without a review" };
    prisma.agentRun.findMany.mockImplementation(async ({ where }) =>
      [run, historical].filter(item => !where.id || where.id.in.includes(item.id)));
    const item = "proposal:" + proposal.id;
    const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
    expect(trace.steps.find(step => step.key === "implementation_recorded")?.evidence)
      .toContainEqual(expect.objectContaining({ id: "agent-run:" + historical.id, status: "unverified_review" }));
    expect(trace.receiptEligible).toBe(true);
    const issued = await service.issueReceipt(PROJECT_ID, item, ACTOR);
    const saved = await prisma.decisionReceipt.upsert.mock.results[0].value;
    expect(JSON.stringify(saved.receiptJson)).not.toContain(historical.id);
    expect(issued.content.implementationEvidence).toContainEqual(expect.objectContaining({ id: "agent-run:" + run.id }));
    Object.assign(proposal, { decisionReceipt: saved });
    prisma.agentRun.findMany.mockResolvedValue([run]);
    expect((await service.getTrace(PROJECT_ID, item, ACTOR)).receipt).toEqual(issued);
  });

  it.each(["missing", "legacy", "different actor", "other subject", "other project", "other org", "duplicate",
    "stale result", "stale input", "changed output", "wrong transition"])(
    "separates an unproven Postflight from verified Delivery on %s", async reason => {
      const { service, prisma, proposal, witness, run } = harness();
      const item = "proposal:" + proposal.id;
      const issued = await service.issueReceipt(PROJECT_ID, item, ACTOR);
      Object.assign(proposal, { decisionReceipt: await prisma.decisionReceipt.upsert.mock.results[0].value });
      if (reason === "missing") prisma.auditEvent.findMany.mockResolvedValue([]);
      if (reason === "duplicate") prisma.auditEvent.findMany.mockResolvedValue([witness, witness]);
      if (reason === "legacy") Reflect.deleteProperty(witness.payloadJson, "approvalDigest");
      if (reason === "different actor") witness.actorUserId = "different";
      if (reason === "other subject") witness.entityId = "other-run";
      if (reason === "other project") witness.projectId = "different";
      if (reason === "other org") witness.orgId = "different";
      if (reason === "stale result") witness.payloadJson.resultDigest = "0".repeat(64);
      if (reason === "stale input") witness.payloadJson.reviewedDigest = "1".repeat(64);
      if (reason === "changed output") Object.assign(run, { fullOutput: "new private content" });
      if (reason === "wrong transition") witness.payloadJson.previousStatus = "planned";
      const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
      expect(trace.steps.find(step => step.key === "implementation_verified")).toMatchObject({ status: "blocked", evidence: [] });
      expect(trace).toMatchObject({ receipt: null, receiptEligible: false, restrictedReceipt: { contentHash: issued.contentHash } });
      expect(trace.steps.find(step => step.key === "implementation_recorded")?.evidence)
        .toContainEqual(expect.objectContaining({ id: "agent-run:" + run.id, status: "unverified_review" }));
      expect(JSON.stringify(trace)).not.toContain("new private content");
      await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ code: "decision_receipt_incomplete" });
      expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
    });

  it.each([{ status: "completed" }, { humanReviewResult: "unreviewed" }, { reviewedAt: null },
    { reviewedByUserId: null }, { reviewedByUserId: "author" }, { createdByUserId: null },
    { requiresHumanReview: true }, { unverifiedClaims: true }])("rejects incoherent acceptance %o", async mutation => {
      const { service, run, prisma } = harness();
      Object.assign(run, mutation);
      const item = "proposal:" + PROPOSAL_ID;
      const result = await service.getTrace(PROJECT_ID, item, ACTOR);
      expect(result.steps.find(step => step.key === "implementation_verified")).toMatchObject({ status: "blocked", evidence: [] });
      await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ code: "decision_receipt_incomplete" });
      expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
    });

  it.each([{ reviewedAt: new Date(now.getTime() + 1) }, { reviewedByUserId: "second-reviewer" },
    { createdByUserId: "different-author" }])("withholds a prior receipt after review attribution changes %o", async mutation => {
      const { service, prisma, proposal, run } = harness();
      const item = "proposal:" + proposal.id;
      const first = await service.issueReceipt(PROJECT_ID, item, ACTOR);
      const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
      Object.assign(proposal, { decisionReceipt: stored });
      Object.assign(run, mutation);
      expect(await service.getTrace(PROJECT_ID, item, ACTOR)).toMatchObject({
        receipt: null, receiptEligible: false, restrictedReceipt: { contentHash: first.contentHash }
      });
    });

  it("labels an unproven Postflight as unverified in the Delivery overview", async () => {
    const { service, prisma, run } = harness();
    expect((await service.getOverview(PROJECT_ID, ACTOR)).recentAgentRuns[0]).toMatchObject({
      id: run.id, status: "accepted", requiresHumanReview: false
    });
    prisma.auditEvent.findMany.mockResolvedValue([]);
    expect((await service.getOverview(PROJECT_ID, ACTOR)).recentAgentRuns[0]).toMatchObject({
      id: run.id, status: "unverified_review", requiresHumanReview: true
    });
  });

  it("withdraws the proposal wording while retaining the independent decision", async () => {
    const { service, prisma, proposal, revoked, contextPacks, decisionPack } = harness();
    contextPacks.createPack.mockResolvedValueOnce(decisionPack);
    Object.assign(proposal, { newUnderstandingJson: { statement: "A now withdrawn statement." } });
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    prisma.decisionRecord.findMany.mockResolvedValue([proposal.decisionRecord]);
    revoked.add("message-1");
    const overview = await service.getOverview(PROJECT_ID, ACTOR);
    expect(overview.releaseTruth.acceptedChanges).toEqual([]);
    const preflight = await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Review changes", targetAgent: "codex", budgetPreset: "normal"
    });
    expect(preflight.currentAcceptedTruth).toEqual([proposal.decisionRecord.title + ": " + proposal.decisionRecord.statement]);
  });

  it("keeps explicit decision wording separate from an earlier accepted decision and its description", async () => {
    const { service, proposal, brain, projectBrain, prisma } = harness();
    const statement = "Require five reviewers.";
    Object.assign(proposal, { proposalType: "decision_change", newUnderstandingJson: { statement, summary: "Change in review policy" } });
    brain.payloadJson = projectBrain();
    const receipt = await service.issueReceipt(PROJECT_ID, "proposal:" + proposal.id, ACTOR);
    expect(receipt.content.acceptedWording).toBe(statement);
    expect(receipt.content.originalRequest).toBe(proposal.summary);
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    expect((await service.getOverview(PROJECT_ID, ACTOR)).releaseTruth.acceptedChanges[0].detail).toBe(statement);
    prisma.decisionRecord.findMany.mockResolvedValue([proposal.decisionRecord]);
    const preflight = await service.generatePreflight(PROJECT_ID, ACTOR, { taskPrompt: "Review changes", targetAgent: "codex", budgetPreset: "normal" });
    expect(preflight.currentAcceptedTruth).toEqual(expect.arrayContaining([
      proposal.title + ": " + statement, proposal.decisionRecord.title + ": " + proposal.decisionRecord.statement
    ]));
    expect(proposal.decisionRecord.statement).toBe("Google login is required before launch.");
  });

  it("withholds a historically ambiguous approval from current delivery", async () => {
    const { service, proposal, brain, projectBrain, prisma } = harness();
    Object.assign(proposal, { proposalType: "decision_change", newUnderstandingJson: { statement: "Five", text: "Six" } });
    brain.payloadJson = projectBrain();
    const item = "proposal:" + proposal.id;
    expect(await service.getTrace(PROJECT_ID, item, ACTOR)).toMatchObject({ receiptEligible: false, receipt: null });
    await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ code: "decision_receipt_incomplete" });
    expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
  });

  it("preserves the full manual replacement separately from an earlier approved decision", async () => {
    const { service, proposal, brain, projectBrain, prisma } = harness();
    const text = "Review the full clause. ".repeat(15) + "Except for retained data.";
    proposal.links.push({ ...proposal.links[0], id: "link-2", linkType: "document_section", linkRefId: "section" });
    proposal.lineageJson.__lineage.refs.push({ kind: "document_section", id: "section", hash: "doc-version" });
    Object.assign(proposal, { proposalType: "decision_change", newUnderstandingJson: { text } });
    brain.payloadJson = projectBrain();
    const first = await service.issueReceipt(PROJECT_ID, "proposal:" + proposal.id, ACTOR);
    expect(first.content.acceptedWording).toBe(text);
    expect(first.content.originalRequest).toBe(proposal.summary);
    expect(proposal.decisionRecord.statement).toBe("Google login is required before launch.");
    prisma.specChangeProposal.findMany.mockResolvedValue([proposal]);
    expect((await service.getOverview(PROJECT_ID, ACTOR)).releaseTruth.acceptedChanges[0].detail).toBe(text);
    // A receipt issued by the former writer can have a valid hash over the
    // wrong wording. Retain its digest without certifying that wording.
    const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
    expect(lineageDigest(first.content)).toBe(first.contentHash);
    const legacy = { ...first.content, acceptedWording: proposal.decisionRecord.statement };
    const contentHash = lineageDigest(legacy);
    Object.assign(proposal, { decisionReceipt: { ...stored, contentHash,
      receiptJson: { ...legacy, __lineage: stored.receiptJson.__lineage } } });
    expect(await service.getTrace(PROJECT_ID, "proposal:" + proposal.id, ACTOR)).toMatchObject({
      receipt: null, receiptEligible: false, restrictedReceipt: { contentHash }
    });
  });

  it("checks the acknowledged Brain again on a previously issued receipt", async () => {
    const { service, proposal, prisma, brain } = harness();
    const item = "proposal:" + proposal.id;
    const first = await service.issueReceipt(PROJECT_ID, item, ACTOR);
    const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
    expect(stored.receiptJson.__lineage.refs).toContainEqual({ kind: "artifact", id: brain.id, hash: lineageDigest(brain.payloadJson) });
    Object.assign(proposal, { decisionReceipt: stored });
    proposal.acceptedBrainVersionId = "another-readable-version";
    expect(await service.getTrace(PROJECT_ID, item, ACTOR)).toMatchObject({
      receipt: null, receiptEligible: false, restrictedReceipt: { contentHash: first.contentHash, immutable: true }
    });
    await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ code: "decision_receipt_incomplete" });
    expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
    proposal.acceptedBrainVersionId = brain.id;
    expect((await service.getTrace(PROJECT_ID, item, ACTOR)).receipt).toEqual(first);
    stored.receiptJson.__lineage.refs = stored.receiptJson.__lineage.refs.filter((r: { id: string }) => r.id !== brain.id);
    expect(await service.getTrace(PROJECT_ID, item, ACTOR)).toMatchObject({
      receipt: null, receiptEligible: false, restrictedReceipt: { contentHash: first.contentHash }
    });
  });

  it("withholds the committed receipt if the projection changes before the response", async () => {
    const { service, proposal, prisma } = harness();
    prisma.specChangeProposal.findFirst.mockResolvedValueOnce(proposal)
      .mockResolvedValueOnce({ ...proposal, acceptedBrainVersionId: "another-readable-version" });
    await expect(service.issueReceipt(PROJECT_ID, "proposal:" + proposal.id, ACTOR))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
  });

  it("does not mislabel a bare active or failed deployment as successful", async () => {
    for (const deployment of [{ status: "active", summary: "Deployment record active" }, { status: "failed", summary: "Production deployment failed" }]) {
      const { service } = harness({ deploymentStatus: deployment.status, deploymentSummary: deployment.summary });
      const trace = await service.getTrace(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
      expect(trace.status).toBe("in_delivery");
      expect(trace.receiptEligible).toBe(false);
      expect(trace.steps.find((step) => step.key === "deployment_observed")?.status).toBe("blocked");
      expect(trace.steps.find((step) => step.key === "implementation_verified")?.status).toBe("blocked");
    }
  });

  it.each([{ index: 1, name: "check", status: "failed" }, { index: 2, name: "deployment", status: "failed" },
    { index: 1, name: "check", status: "in_progress" }, { index: 2, name: "deployment", status: "inactive" }])(
    "withholds delivery after a newer $name result is $status", async ({ index, status }) => {
    const { service, providers, run, directLink, prisma } = harness();
    const event = { ...providers[index], id: "later", providerId: "later-event",
      occurredAt: new Date(+now + 2000), status };
    providers.unshift(event);
    directLink("agent_run", run.id);
    const item = "proposal:" + PROPOSAL_ID;
    const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
    expect(trace.receiptEligible).toBe(false);
    expect(trace.steps.find(step => step.key === (index === 1 ? "tests_passed" : "deployment_observed"))?.status).toBe("blocked");
    await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
    providers.push({ ...event, id: "recovered", providerId: "recovery-event",
      occurredAt: new Date(+now + 3000), status: "success" });
    directLink("agent_run", run.id);
    const result = await service.issueReceipt(PROJECT_ID, item, ACTOR);
    const credited = index === 1 ? result.content.testEvidence : result.content.deploymentEvidence;
    expect(credited.some(row => row.id.endsWith(":recovered"))).toBe(true);
    expect(credited.some(row => row.id.endsWith(":later"))).toBe(false);
  });

  it.each(["tie", "unknown", "different check", "unnamed check", "other revision", "staging"] as const)(
    "keeps result order and revision boundaries for %s", async reason => {
      const { service, providers, run, directLink } = harness();
      const base = reason === "staging" ? providers[2] : providers[1];
      const event = { ...base, id: "second", providerId: "other-id", status: "failed",
        occurredAt: reason === "unknown" ? null : reason === "tie" ? now : new Date(+now - 1000) };
      if (reason === "other revision") event.sha = "b".repeat(40);
      if (reason === "different check") event.title = "independent security job";
      if (reason === "unnamed check") event.title = null;
      if (reason === "staging") event.payloadJson = { environment: "staging" };
      providers.push(event);
      directLink("agent_run", run.id);
      const trace = await service.getTrace(PROJECT_ID, "proposal:" + PROPOSAL_ID, ACTOR);
      expect(trace.receiptEligible).toBe(["other revision", "staging"].includes(reason));
    });

  it.each([1, 2])("rejects an omitted provider failure and requires a freshly linked recovery for %i", async index => {
    const { service, prisma, proposal, providers, directLink, run } = harness();
    const item = "proposal:" + PROPOSAL_ID;
    const first = await service.issueReceipt(PROJECT_ID, item, ACTOR);
    const receipt = await prisma.decisionReceipt.upsert.mock.results[0].value;
    Object.assign(proposal, { decisionReceipt: receipt });
    const later = { ...providers[index], id: "outside", providerId: "outside",
      status: "failed", occurredAt: new Date(+now + 2000) };
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([later]);
    const blocked = await service.getTrace(PROJECT_ID, item, ACTOR);
    expect(blocked).toMatchObject({ receiptEligible: false, receipt: null,
      restrictedReceipt: { contentHash: first.contentHash } });
    expect(JSON.stringify(blocked)).not.toContain("outside");
    const success = { ...later, id: "newest", providerId: "newest", status: "success",
      occurredAt: new Date(+now + 4000) };
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([success, later]);
    expect((await service.getTrace(PROJECT_ID, item, ACTOR)).receiptEligible).toBe(false);
    Object.assign(proposal, { decisionReceipt: null });
    providers.push(success);
    directLink("agent_run",run.id);
    expect((await service.getTrace(PROJECT_ID, item, ACTOR)).receiptEligible).toBe(true);
  });

  it.each([1, 2])("rejects provider status that contradicts the underlying result for %i", async index => {
    const { service, providers, directLink, run } = harness();
    providers[index].payloadJson = index === 1 ? { conclusion: "failure", status: "completed" }
      : { state: "failure", environment: "production" };
    directLink("agent_run", run.id);
    expect((await service.getTrace(PROJECT_ID, "proposal:" + PROPOSAL_ID, ACTOR)).receiptEligible).toBe(false);
  });

  it("cannot use a GitHub deployment task named success as a deployment result", async () => {
    const { service, providers, directLink, run } = harness();
    Object.assign(providers[2], { evidenceType: "github_deployment", status: "success",
      payloadJson: { environment: "production", action: "created" } });
    directLink("agent_run", run.id);
    const item = "proposal:" + PROPOSAL_ID;
    const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
    expect(trace.steps.find(step => step.key === "tests_passed")?.status).toBe("complete");
    expect(trace.steps.find(step => step.key === "deployment_observed")?.status).toBe("blocked");
    await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("does not let manual registry claims satisfy provider-backed receipt gates", async () => {
    const { service, prisma } = harness();
    prisma.engineeringEvidenceItem.findMany.mockImplementation(async () => [
      { ...evidence("commit-1", "commit", "completed", "Implementation commit"), provider: "manual" },
      { ...evidence("test-1", "check_run", "success", "Release tests passed"), provider: "manual" },
      { ...evidence("deploy-1", "deployment", "succeeded", "Production deployment succeeded"), provider: "manual" }
    ]);

    const trace = await service.getTrace(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
    expect(trace.receiptEligible).toBe(false);
    expect(trace.steps.find((step) => step.key === "deployment_observed")?.status).toBe("blocked");
  });

  it.each(["clarification", "decision_change"])("preserves the full approved Live Doc text in a %s receipt", async proposalType => {
    const { service, proposal, prisma, brain, projectBrain } = harness();
    const content = "Export the reviewed data.\n\n" + "Keep each identifier. ".repeat(25) + "Retain the final row.";
    Object.assign(proposal, { proposalType, summary: "Proposed live doc update for Exports",
      newUnderstandingJson: { content }, impactSummaryJson: { changeSource: "live_doc_edit" }
    });
    brain.payloadJson = projectBrain();
    const first = await service.issueReceipt(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
    expect(first.content.acceptedWording).toBe(content);
    expect(first.content.originalRequest).toBe(proposal.summary);
    prisma.decisionReceipt.findUnique.mockResolvedValueOnce(await prisma.decisionReceipt.upsert.mock.results[0].value);
    expect(await service.issueReceipt(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR)).toEqual(first);
  });

  it("issues one immutable receipt and returns it idempotently", async () => {
    const { service, prisma } = harness();
    const first = await service.issueReceipt(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
    prisma.decisionReceipt.findUnique.mockResolvedValueOnce(await prisma.decisionReceipt.upsert.mock.results[0].value);
    const second = await service.issueReceipt(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR);
    expect(first).toMatchObject({ id: "receipt-1", immutable: true, content: { acceptedWording: "Google login is required before launch." } });
    expect(first.contentHash).toHaveLength(64);
    expect(second).toEqual(first);
    expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(["queued", "in_progress", "completed", "unsuccessful"])("blocks receipts for non-success deployment %s", async (status) => {
    const { service } = harness({ deploymentStatus: status });
    await expect(service.issueReceipt(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("keeps an independently approved decision and immutable receipt digest when a source is withdrawn", async () => {
    const { service, prisma, proposal, revoked } = harness();
    const item = "proposal:"+PROPOSAL_ID;
    const first = await service.issueReceipt(PROJECT_ID, item, ACTOR);
    const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
    expect(first.content).not.toHaveProperty("__lineage");
    prisma.specChangeProposal.findFirst.mockResolvedValue({...proposal,decisionReceipt:stored});
    expect((await service.getTrace(PROJECT_ID,item,ACTOR)).receipt).toEqual(first);
    revoked.add("message-1");
    const trace = await service.getTrace(PROJECT_ID,item,ACTOR);
    expect(trace).toMatchObject({evidenceRestricted:true,receipt:null,receiptEligible:false,restrictedReceipt:{immutable:true,contentHash:first.contentHash}});
    expect(trace.steps).toHaveLength(1);
    expect(trace.steps[0].detail).toBe(proposal.decisionRecord.statement);
    expect(JSON.stringify(trace)).not.toContain(proposal.summary);
    expect(JSON.stringify(trace)).not.toContain("message-1");
    await expect(service.issueReceipt(PROJECT_ID,item,ACTOR)).rejects.toMatchObject({statusCode:409});
    expect(prisma.decisionReceipt.upsert).toHaveBeenCalledTimes(1);
  });

  it("marks a historical approval restricted even when no receipt was issued", async () => {
    const {service,proposal,revoked}=harness();
    revoked.add("message-1");
    const history = await service.getTrace(PROJECT_ID, "proposal:"+PROPOSAL_ID, ACTOR);
    expect(history).toMatchObject({evidenceRestricted:true, receiptEligible:false, receipt:null,
      steps:[{key:"human_approved", status:"complete", detail:proposal.decisionRecord.statement, evidence:[]}]});
    expect(history.restrictedReceipt).toBeUndefined();
    expect(JSON.stringify(history)).not.toContain("message-1");
    expect(JSON.stringify(history)).not.toContain(proposal.summary);
  });

  it.each(["missing message pin", "revised message"])("retains only approved truth after a %s", async reason => {
    const { service, proposal, sourceMessage, prisma } = harness();
    if (reason === "missing message pin") proposal.lineageJson.__lineage.refs.length = 0;
    else sourceMessage.bodyHash = lineageDigest("An edited fixture message");
    const item = "proposal:" + PROPOSAL_ID;
    const trace = await service.getTrace(PROJECT_ID, item, ACTOR);
    expect(trace.steps).toHaveLength(1);
    expect(trace.steps[0].detail).toBe(proposal.decisionRecord.statement);
    expect(JSON.stringify(trace)).not.toContain(proposal.summary);
    await expect(service.issueReceipt(PROJECT_ID, item, ACTOR)).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
  });

  it.each(["changed-content","missing-lineage","retired-owner","withdrawn-github"])("withholds receipt detail for %s", async reason => {
    const { service, prisma, proposal, revoked } = harness();
    const item = "proposal:"+PROPOSAL_ID;
    const first = await service.issueReceipt(PROJECT_ID,item,ACTOR);
    const stored = await prisma.decisionReceipt.upsert.mock.results[0].value;
    if (reason==="changed-content") stored.receiptJson.originalRequest = "replacement data";
    if (reason==="missing-lineage") stored.receiptJson = first.content;
    if (reason==="retired-owner") revoked.add("membership");
    if (reason==="withdrawn-github") revoked.add("raw-test-1");
    prisma.specChangeProposal.findFirst.mockResolvedValue({...proposal,decisionReceipt:stored});
    const trace = await service.getTrace(PROJECT_ID,item,ACTOR);
    expect(trace).toMatchObject({receipt:null,receiptEligible:false,status:"in_delivery",restrictedReceipt:{contentHash:first.contentHash}});
    expect(JSON.stringify(trace)).not.toContain("replacement data");
    if (reason==="withdrawn-github") expect(JSON.stringify(trace)).not.toContain("Release tests passed");
  });

  it("rejects a revoked authority at receipt issuance before writing anything", async () => {
    const {service,prisma}=harness();
    prisma.$queryRaw.mockResolvedValue([]);
    await expect(service.issueReceipt(PROJECT_ID,"proposal:"+PROPOSAL_ID,ACTOR)).rejects.toMatchObject({statusCode:403});
    expect(prisma.decisionReceipt.upsert).not.toHaveBeenCalled();
  });

  it("checks saved weekly brief lineage again even for the same viewer and project", async () => {
    const {service,prisma,liveEvent,revoked}=harness();
    prisma.projectEvent.findMany.mockResolvedValue([{...liveEvent,title:"Restricted launch date",startsAt:now,description:null}]);
    const saved = await service.generateWeeklyBrief(PROJECT_ID,ACTOR);
    expect(saved.content).not.toHaveProperty("__lineage");
    expect(JSON.stringify(saved)).toContain("Restricted launch date");
    prisma.weeklyExecutiveBrief.findFirst.mockResolvedValue(await prisma.weeklyExecutiveBrief.upsert.mock.results[0].value);
    expect((await service.getOverview(PROJECT_ID,ACTOR)).weeklyBrief).toEqual(saved);
    revoked.add("event");
    const overview = await service.getOverview(PROJECT_ID,ACTOR);
    expect(overview.weeklyBrief).toBeNull();
    expect(JSON.stringify(overview)).not.toContain("Restricted launch date");
  });

  it("retains blocking FDE counts without disclosing withdrawn details", async () => {
    const {service,prisma,revoked}=harness();
    revoked.add("route");
    const finding = {id:"sensitive",findingType:"implementation_mismatch",severity:"blocking",summary:"Private release summary",updatedAt:now};
    prisma.fdeReadinessFinding.findMany.mockResolvedValue([finding]);
    prisma.fdeReadinessFinding.findFirst.mockResolvedValue(finding);
    prisma.fdeReadinessFinding.count.mockResolvedValue(1);
    const overview = await service.getOverview(PROJECT_ID,ACTOR);
    expect(overview.releaseTruth.readiness).toBe("blocked");
    const preflight = await service.generatePreflight(PROJECT_ID,ACTOR,{taskPrompt:"Implement approved login",targetAgent:"codex",budgetPreset:"normal"});
    expect(preflight.ready).toBe(false);
    expect(preflight.blockers).toContain("Blocking finding: 1 active scoped finding(s)");
    expect(JSON.stringify([overview,preflight])).not.toContain("Private release summary");
  });

  it("stops before postflight review when an agent pack source is revoked", async () => {
    const {service,revoked}=harness();
    revoked.add("message-1");
    await expect(service.generatePostflight(PROJECT_ID,"run-1",ACTOR)).rejects.toMatchObject({statusCode:409});
  });

  it.each(["sha", "repositoryName"])("blocks evidence for a different %s", async (field) => {
    const { service, prisma } = harness();
    const rows = await prisma.engineeringEvidenceItem.findMany();
    prisma.engineeringEvidenceItem.findMany.mockResolvedValue(rows.map((row: ReturnType<typeof evidence>) => row.id === "test-1" ? { ...row, [field]: field === "sha" ? "b".repeat(40) : "unrelated" } : row));
    expect((await service.getTrace(PROJECT_ID, `proposal:${PROPOSAL_ID}`, ACTOR)).receiptEligible).toBe(false);
  });

  it("pins a selected proposal into the generated Agent Preflight context pack", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.specChangeProposal.findMany = vi.fn().mockResolvedValue([{ id: PROPOSAL_ID, title: "Approved login change", summary: "Add login", proposalType: "requirement_change" }]);
    await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Implement the approved login change",
      proposalId: PROPOSAL_ID,
      targetAgent: "codex",
      budgetPreset: "normal"
    });
    expect(contextPacks.createPack).toHaveBeenCalledWith(PROJECT_ID, ACTOR.userId, expect.objectContaining({
      sourceMode: "other",
      seedReference: { type: "change_proposal", id: PROPOSAL_ID, label: "Approved login change" }
    }));
  });

  it("blocks Agent Preflight when accepted truth, evidence, and test requirements are absent", async () => {
    const { service } = harness();
    const preflight = await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Add role-gated CSV export for the project timeline with tests.",
      targetAgent: "codex",
      budgetPreset: "normal"
    });

    expect(preflight).toMatchObject({ ready: false, readinessLabel: "blocked" });
    expect(preflight.blockers).toEqual(expect.arrayContaining([
      "No accepted Product Brain truth is available for this project.",
      "No supporting project evidence is available for this task.",
      "No project testing or acceptance requirements are recorded for this task."
    ]));
  });

  it("does not count generated graph nodes as approval even when their artifact is auto-accepted", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.brainNode.findMany.mockResolvedValue([{ title: "Imported PRD", summary: "Unapproved CSV request", nodeType: "requirement", priority: "high" }, { title: "Saved research", summary: "Generated manual note", nodeType: "constraint", priority: "high" }]);
    prisma.projectCodingRequirements.findMany.mockResolvedValue([{ id: "requirements-1", artifactVersion: { payloadJson: { tests: "Verify CSV" }, status: "accepted", versionNumber: 1 } }]);
    contextPacks.createPack.mockResolvedValue({ id: "pack", title: "Preflight", bodyMarkdown: "# Preflight", sources: [{ title: "Imported PRD" }], sourceCount: 1, evidenceCount: 1, warnings: [], limitations: [] });
    const result = await service.generatePreflight(PROJECT_ID, ACTOR, { taskPrompt: "Implement CSV export", targetAgent: "codex", budgetPreset: "normal" });
    expect(result).toMatchObject({ ready: false, readinessLabel: "blocked", currentAcceptedTruth: [], technicalConstraints: [] });
    expect(result.blockers).toContain("No accepted Product Brain truth is available for this project.");
    expect(result.relevantEvidence).toContain("Imported PRD");
  });

  it("blocks preflight for persisted blocking severity without depending on summary wording", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.brainNode.findMany.mockResolvedValue([{ title: "Login", summary: "Approved", nodeType: "requirement", priority: "high" }]);
    prisma.projectCodingRequirements.findMany.mockResolvedValue([{ id: "requirements-1", artifactVersion: { payloadJson: { tests: "Verify login" }, status: "accepted", versionNumber: 1 } }]);
    contextPacks.createPack.mockResolvedValue({ id: "pack", title: "Preflight", bodyMarkdown: "# Preflight", sources: [], sourceCount: 1, evidenceCount: 1, warnings: [], limitations: [] });
    prisma.fdeReadinessFinding.findMany.mockResolvedValue([{ id: "finding", findingType: "implementation_mismatch", severity: "blocking", summary: "Authentication diverges from approved scope", suggestedAction: "Review implementation", targetKind: "module" }]);
    const result = await service.generatePreflight(PROJECT_ID, ACTOR, { taskPrompt: "Implement approved login", targetAgent: "codex", budgetPreset: "normal" });
    expect(result).toMatchObject({ ready: false, readinessLabel: "blocked" });
    expect(result.blockers).toContain("Blocking finding: Authentication diverges from approved scope");
  });

  it("blocks preflight for a blocking finding beyond the 40-row display window", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.brainNode.findMany.mockResolvedValue([{ title: "Login", summary: "Approved", nodeType: "requirement", priority: "high" }]);
    prisma.projectCodingRequirements.findMany.mockResolvedValue([{ id: "requirements-1", artifactVersion: { payloadJson: { tests: "Verify login" }, status: "accepted", versionNumber: 1 } }]);
    contextPacks.createPack.mockResolvedValue({ id: "pack", title: "Preflight", bodyMarkdown: "# Preflight", sources: [], sourceCount: 1, evidenceCount: 1, warnings: [], limitations: [] });
    prisma.fdeReadinessFinding.findMany.mockImplementation(async ({ take }: { take?: number }) => take ? Array.from({ length: take }, (_, index) => ({ id: `info-${index}`, findingType: "safe_to_touch", severity: "info", summary: `Informational ${index}`, suggestedAction: null, targetKind: "module" })) : []);
    prisma.fdeReadinessFinding.count.mockResolvedValue(1);
    prisma.fdeReadinessFinding.findFirst.mockResolvedValue({ id: "old-blocker", findingType: "implementation_mismatch", severity: "blocking", summary: "Older unresolved blocker", suggestedAction: "Resolve before work", targetKind: "module" });

    const result = await service.generatePreflight(PROJECT_ID, ACTOR, { taskPrompt: "Implement approved login", targetAgent: "codex", budgetPreset: "normal" });

    expect(result).toMatchObject({ ready: false, readinessLabel: "blocked" });
    expect(result.blockers).toContain("Blocking finding: Older unresolved blocker");
    expect(prisma.fdeReadinessFinding.count).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ projectId: PROJECT_ID }) }));
  });

  it("blocks a scoped preflight for a contradiction found in the complete project scope", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.decisionRecord.findMany.mockResolvedValue([{ id: "decision-login", status: "accepted", acceptedAt: new Date(), acceptedBy: ACTOR.userId, title: "Login", statement: "Use approved login." }]);
    prisma.brainNode.findMany.mockResolvedValue([{ title: "Login", summary: "Approved", nodeType: "requirement", priority: "high" }]);
    prisma.projectCodingRequirements.findMany.mockResolvedValue([{ id: "requirements-1", artifactVersion: { payloadJson: { tests: "Verify login" }, status: "accepted", versionNumber: 1 } }]);
    contextPacks.createPack.mockResolvedValue({ id: "pack", title: "Preflight", bodyMarkdown: "# Preflight", sources: [], sourceCount: 1, evidenceCount: 1, warnings: [], limitations: [] });
    prisma.specChangeProposal.count.mockResolvedValue(1);
    prisma.specChangeProposal.findFirst.mockResolvedValue({ id: "conflict", title: "Launch scope conflicts with auth", summary: "Resolve the project contradiction" });

    const result = await service.generatePreflight(PROJECT_ID, ACTOR, { taskPrompt: "Implement approved login", proposalId: PROPOSAL_ID, targetAgent: "codex", budgetPreset: "normal" });

    expect(result).toMatchObject({ ready: false, readinessLabel: "needs_decision" });
    expect(result.blockers).toContain("1 unresolved project-wide contradiction(s) (example: Launch scope conflicts with auth).");
  });

  it("blocks incomplete approvals and retired test instructions during preflight", async () => {
    const { service, prisma } = harness();
    prisma.decisionRecord.findMany.mockResolvedValueOnce([
      { id: "old", status: "accepted", acceptedBy: ACTOR.userId, acceptedAt: null, title: "Export", statement: "Ship now." }
    ]);
    prisma.specChangeProposal.findMany.mockResolvedValueOnce([
      { id: "orphan", status: "accepted", acceptedBy: null, acceptedAt: new Date(), title: "Export", summary: "Ship now." }
    ]);
    prisma.projectCodingRequirements.findMany.mockResolvedValueOnce([
      { id: "requirements-1", artifactVersion: { payloadJson: { acceptance: ["Verify the old switch"] }, status: "superseded", versionNumber: 1 } }
    ]);
    const result = await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Enable the new export switch.", targetAgent: "codex", budgetPreset: "normal"
    });
    expect(result.ready).toBe(false);
    expect(result.currentAcceptedTruth).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("Verify the old switch");
  });

  it("allows Agent Preflight only when accepted truth, evidence, and test requirements exist", async () => {
    const { service, prisma, contextPacks } = harness();
    prisma.decisionRecord.findMany.mockResolvedValueOnce([
      { id: "decision-timeline", status: "accepted", acceptedAt: new Date(), acceptedBy: ACTOR.userId, title: "Timeline exports", statement: "Managers can export project timeline evidence." }
    ]);
    prisma.projectCodingRequirements.findMany.mockResolvedValueOnce([
      { id: "requirements-1", artifactVersion: { payloadJson: { acceptance: ["Verify manager export and deny client export"] }, status: "accepted", versionNumber: 1 } }
    ]);
    contextPacks.createPack.mockResolvedValueOnce({
      id: "pack-evidenced",
      title: "Preflight",
      bodyMarkdown: "# Preflight",
      sources: [{ title: "Accepted timeline requirement" }],
      sourceCount: 1,
      evidenceCount: 1,
      warnings: [],
      limitations: []
    });

    const preflight = await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Add role-gated CSV export for the project timeline with tests.",
      targetAgent: "codex",
      budgetPreset: "normal"
    });

    expect(preflight).toMatchObject({ ready: true, readinessLabel: "ready", blockers: [] });
    expect(preflight.currentAcceptedTruth).toEqual(["Timeline exports: Managers can export project timeline evidence."]);
    expect(prisma.decisionRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: PROJECT_ID, status: "accepted" } }));
  });

  it("deduplicates noisy conflicts and does not repeat blockers as open questions", async () => {
    const { service, prisma } = harness();
    prisma.specChangeProposal.findMany.mockImplementation(async ({ where }: any) => where.status === "accepted" ? [] : [
      { id: "proposal-a", title: "Message suggests a requirement change.", summary: "Message suggests a requirement change.", proposalType: "requirement_change" },
      { id: "proposal-b", title: "Message suggests a requirement change.", summary: "Message suggests a requirement change.", proposalType: "requirement_change" }
    ]);

    const preflight = await service.generatePreflight(PROJECT_ID, ACTOR, {
      taskPrompt: "Build the accepted project requirement",
      targetAgent: "codex",
      budgetPreset: "normal"
    });

    expect(preflight.knownConflicts).toEqual(["Message suggests a requirement change."]);
    expect(preflight.openQuestions).not.toEqual(expect.arrayContaining(preflight.blockers));
  });

  it("keeps a new deployment request unconfirmed even if the task name is success", async () => {
    const { service, prisma } = harness();
    const fresh = new Date();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("commit", "github_commit", "pushed", "Implementation", { occurredAt: fresh }),
      githubEvidence("test", "github_check_run", "success", "Tests", { occurredAt: fresh }),
      githubEvidence("request", "github_deployment", "success", "New task", { occurredAt: fresh }),
      githubEvidence("previous", "github_deployment_status", "success", "Prior result",
        { occurredAt: new Date(fresh.getTime() - 1000) })
    ]);
    const { releaseTruth } = await service.getOverview(PROJECT_ID, ACTOR, true);
    expect(releaseTruth.readiness).toBe("unknown");
    expect(releaseTruth.deploymentEvidence).toMatchObject([{ status: "requested" }]);
    expect(releaseTruth.blockers).toContain("The latest production deployment has no confirmed result.");
  });

  it("does not let an older successful revision certify a newer failed production revision", async () => {
    const { service, prisma } = harness();
    const oldSha = "a".repeat(40);
    const newerSha = "b".repeat(40);
    const older = new Date("2026-08-20T01:00:00.000Z");
    const newer = new Date("2026-08-24T01:00:00.000Z");
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("old-commit", "github_commit", "completed", "Old implementation", { sha: oldSha, occurredAt: older }),
      githubEvidence("old-test", "github_check_run", "success", "Old tests", { sha: oldSha, occurredAt: older }),
      githubEvidence("old-deploy", "github_deployment_status", "success", "Old production deploy", { sha: oldSha, occurredAt: older }),
      githubEvidence("new-commit", "github_commit", "completed", "New implementation", { sha: newerSha, occurredAt: newer }),
      githubEvidence("new-test", "github_check_run", "failed", "New tests failed", { sha: newerSha, occurredAt: newer }),
      githubEvidence("new-deploy", "github_deployment_status", "failed", "New production deploy failed", { sha: newerSha, occurredAt: newer })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth.readiness).toBe("needs_attention");
    expect(overview.releaseTruth.blockers).toEqual(expect.arrayContaining(["Latest production deployment for org/repo@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb did not succeed."]));
  });

  it("blocks overview release truth for a blocker outside its 60-row display window", async () => {
    const { service, prisma } = harness();
    prisma.fdeReadinessFinding.findMany.mockImplementation(async ({ take }: { take?: number }) => take ? Array.from({ length: take }, (_, index) => ({ id: `info-${index}`, findingType: "safe_to_touch", findingSubType: "none", severity: "info", summary: `Informational ${index}`, suggestedAction: null, updatedAt: now })) : []);
    prisma.fdeReadinessFinding.count.mockResolvedValue(1);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth.readiness).toBe("blocked");
    expect(overview.releaseTruth.blockers).toContain("1 active blocking or unsafe finding(s) exist across the authorized project scope.");
  });

  it("marks release truth unknown when persisted evidence cannot identify a candidate revision and scope", async () => {
    const { service, prisma } = harness();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([githubEvidence("deploy", "github_deployment_status", "success", "Unscoped deployment", { sha: null, occurredAt: null })]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth).toMatchObject({ readiness: "unknown", assessedRevision: null, assessmentScope: "Latest production observation is missing a full revision or repository identity." });
  });

  it("does not ignore a newer malformed production observation in favor of an older successful revision", async () => {
    const { service, prisma } = harness();
    const older = new Date("2026-08-20T01:00:00.000Z");
    const newer = new Date("2026-08-24T01:00:00.000Z");
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("new-malformed", "github_deployment_status", "success", "Latest production deploy", { occurredAt: newer, sha: null }),
      githubEvidence("old-commit", "github_commit", "completed", "Old implementation", { occurredAt: older }),
      githubEvidence("old-test", "github_check_run", "success", "Old tests", { occurredAt: older }),
      githubEvidence("old-deploy", "github_deployment_status", "success", "Old production deploy", { occurredAt: older })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth).toMatchObject({ readiness: "unknown", assessedRevision: null });
    expect(overview.releaseTruth.blockers).toContain("Latest production observation is missing a full revision or repository identity.");
  });

  it("returns unknown when the bounded production observation scope spans multiple repositories", async () => {
    const { service, prisma } = harness();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("repo-a", "github_deployment_status", "success", "Repo A deploy"),
      githubEvidence("repo-b", "github_deployment_status", "success", "Repo B deploy", { repositoryOwner: "other", repositoryName: "repo", sha: "b".repeat(40) })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth).toMatchObject({ readiness: "unknown", assessedRevision: null });
    expect(overview.releaseTruth.blockers).toContain("Production observations span multiple repositories; no release candidate scope is selected.");
  });

  it("returns unknown for a stale production candidate", async () => {
    const { service, prisma } = harness();
    const stale = new Date(Date.now() - 31 * 86_400_000);
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("commit", "github_commit", "completed", "Implementation", { occurredAt: stale }),
      githubEvidence("test", "github_check_run", "success", "Tests", { occurredAt: stale }),
      githubEvidence("deploy", "github_deployment_status", "success", "Production deploy", { occurredAt: stale })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth).toMatchObject({ readiness: "unknown", assessedRevision: sha });
    expect(overview.releaseTruth.blockers).toContain(`Production candidate ${sha} is older than the 30-day freshness policy.`);
  });

  it("returns unknown when connected release evidence is stale despite a fresh candidate", async () => {
    const { service, prisma } = harness();
    const fresh = new Date();
    const staleSync = new Date(Date.now() - 31 * 86_400_000).toISOString();
    (service as any).integrationManagementService.getProjectIntegrationStatus.mockResolvedValue({ providers: [{ connected: true, degraded: false, needsReauth: false, label: "GitHub", lastSyncedAt: staleSync, status: "connected" }] });
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("commit", "github_commit", "completed", "Implementation", { occurredAt: fresh }),
      githubEvidence("test", "github_check_run", "success", "Tests", { occurredAt: fresh }),
      githubEvidence("deploy", "github_deployment_status", "success", "Production deploy", { occurredAt: fresh })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth.readiness).toBe("unknown");
    expect(overview.releaseTruth.blockers).toContain("Connected release evidence has not synced within the 30-day freshness policy.");
  });

  it("uses the latest outcome for a stable check identity instead of an obsolete failure", async () => {
    const { service, prisma } = harness();
    const older = new Date("2026-08-20T01:00:00.000Z");
    const newer = new Date("2026-08-24T01:00:00.000Z");
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("commit", "github_commit", "completed", "Implementation", { occurredAt: newer }),
      githubEvidence("deploy", "github_deployment_status", "success", "Production deploy", { occurredAt: newer }),
      githubEvidence("check-old", "github_check_run", "failed", "Release checks", { providerId: "check:release", occurredAt: older }),
      githubEvidence("check-new", "github_check_run", "success", "Release checks", { providerId: "check:release", occurredAt: newer })
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth.blockers).not.toEqual(expect.arrayContaining([expect.stringContaining("Latest authoritative test outcome failed")]));
    expect(overview.releaseTruth.readiness).toBe("unknown");
  });

  it("certifies a complete current production candidate and reports its revision and authorized scope", async () => {
    const { service, prisma } = harness();
    prisma.gitHubEngineeringEvidence.findMany.mockResolvedValue([
      githubEvidence("commit", "github_commit", "completed", "Implementation"),
      githubEvidence("test", "github_check_run", "success", "Tests"),
      githubEvidence("deploy", "github_deployment_status", "success", "Production deploy")
    ]);

    const overview = await service.getOverview(PROJECT_ID, ACTOR, true);

    expect(overview.releaseTruth).toMatchObject({ readiness: "unknown", assessedRevision: sha, assessedRepository: "org/repo", assessedEnvironment: "production" });
    expect(overview.releaseTruth.assessmentScope).toContain("Latest 25 production observations");
    expect(overview.releaseTruth.assessmentScope).toContain("required-check inventory is not recorded");
    expect(prisma.gitHubEngineeringEvidence.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 25, select: expect.objectContaining({ payloadJson: true, sha: true, repositoryOwner: true, repositoryName: true }) }));
    expect(prisma.gitHubEngineeringEvidence.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100, where: expect.objectContaining({ sha, repositoryOwner: "org", repositoryName: "repo" }) }));
  });
});
