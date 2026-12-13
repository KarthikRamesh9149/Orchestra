import {withAuthenticatedRequest} from '../src/lib/auth/request-context.js';
import {describe,it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {Prisma} from '@prisma/client';
import {validateProjectTransfer,prepareProjectImport,sealProjectTransfer,openProjectTransfer,transferModels,transferFields} from '../src/desktop/project-transfer.js';
import {LiveDocService} from '../src/modules/live-doc/service.js';
import {ChangeProposalService} from '../src/modules/changes/service.js';
import {applyDraftDecision} from '../src/modules/changes/decision-draft.js';
import {sealShared,visibleComments} from '../src/modules/live-doc/access.js';
import {ProjectTransferService} from '../src/desktop/project-transfer-service.js';
import {assertPortableRows,portableProjectRows} from '../src/desktop/project-transfer-lineage.js';
import {bindRevision,legacyApprovalPin,revisionRef,validRevisionBody} from '../src/lib/retrieval/revision-identity.js';
import {encryptBackup} from '../src/lib/storage/encrypted-backup.js';
import {authorizeLineage} from '../src/lib/retrieval/lineage.js';
import {lineageDigest,proposalDigest} from '../src/lib/retrieval/lineage-digest.js';
import {requireProjectedChange} from '../src/modules/brain/projection.js';
const project='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222',document='33333333-3333-4333-8333-333333333333',version='44444444-4444-4444-8444-444444444444',target='55555555-5555-4555-8555-555555555555';
const date='2026-09-12T00:00:00.000Z',bytes=Buffer.from('Synthetic source bytes'),hash=createHash('sha256').update(bytes).digest('hex');
const secondDocument='66666666-6666-4666-8666-666666666666',secondVersion='77777777-7777-4777-8777-777777777777',liveSource='88888888-8888-4888-8888-888888888888';
const recordId=(n:number)=>'99999999-9999-4999-8999-'+String(n).padStart(12,'0');
const section=recordId(1),secondSection=recordId(2),chunk=recordId(3),draft=recordId(4),revision=recordId(5),artifact=recordId(6),secondArtifact=recordId(7),node=recordId(8),secondNode=recordId(9),brainLink=recordId(10),newerVersion=recordId(11);
function fixture(){return {format:'orchestra-project-transfer',version:1,source:{projectId:project,orgId:project,installationId:project,name:'Synthetic project',exportedAt:date},actors:[{id:actor,displayName:'Synthetic author'}],records:{Document:[{id:document,projectId:project,kind:'prd',title:'Synthetic requirements',currentVersionId:version,uploadedBy:actor,visibility:'internal',archivedAt:null,createdAt:date,updatedAt:date}],DocumentVersion:[{id:version,documentId:document,projectId:project,fileKey:'sha256/'+hash,checksumSha256:hash,mimeType:'text/plain',fileSize:String(bytes.length),status:'ready',parseRevision:1,parseConfidence:null,sourceLabel:'manual',parseWarningJson:null,uploadedBy:actor,createdAt:date,processedAt:date}]},files:[{sha256:hash,base64:bytes.toString('base64')}]};}
function sourceFixture(){
 const data=fixture();
 data.records.Document.push({...data.records.Document[0]!,id:secondDocument,currentVersionId:secondVersion});
 data.records.DocumentVersion.push({...data.records.DocumentVersion[0]!,id:secondVersion,documentId:secondDocument});
 return {...data,records:{...data.records,ProjectLiveDocSource:[{id:liveSource,orgId:project,projectId:project,documentId:document,documentVersionId:version as string|null,sourceKind:'uploaded_prd',setByUserId:actor,createdAt:date,updatedAt:date}]}};
}
function graphFixture(){
 const data=sourceFixture(),records:Record<string,Record<string,unknown>[]>=data.records;
 const newerBytes=Buffer.from('Newer synthetic source bytes'),newerHash=createHash('sha256').update(newerBytes).digest('hex');
 records.DocumentVersion!.push({...records.DocumentVersion![0]!,id:newerVersion,fileKey:'sha256/'+newerHash,checksumSha256:newerHash,fileSize:String(newerBytes.length)});
 data.files.push({sha256:newerHash,base64:newerBytes.toString('base64')});
 records.DocumentSection=[{id:section,documentVersionId:version,projectId:project,parseRevision:1,sectionKey:'requirements',headingPath:['Requirements'],pageNumber:null,pageStart:null,pageEnd:null,anchorId:'requirements',anchorText:null,normalizedText:'Synthetic requirements',charStart:null,charEnd:null,orderIndex:0,metadataJson:null,createdAt:date}];
 records.DocumentSection.push({...records.DocumentSection[0]!,id:secondSection,documentVersionId:secondVersion});
 records.DocumentChunk=[{id:chunk,documentVersionId:version,sectionId:section,projectId:project,parseRevision:1,chunkIndex:0,content:'Synthetic requirements',contextualContent:null,lexicalContent:'Synthetic requirements',tokenCount:2,pageNumber:null,metadataJson:null,createdAt:date}];
 // The generated artifact uses the second document. Historical draft tests
 // independently advance the first document and its parser revision.
 const payloadJson={__lineage:{v:1,refs:[{kind:'document_version',id:secondVersion,hash,revision:1}]}};
 records.ArtifactVersion=[{id:artifact,projectId:project,artifactType:'product_brain',versionNumber:1,parentVersionId:null,status:'accepted',sourceRefsJson:null,payloadJson,changeSummary:null,createdBy:actor,createdAt:date,acceptedAt:date}];
 records.ArtifactVersion.push({...records.ArtifactVersion[0]!,id:secondArtifact,versionNumber:2,parentVersionId:artifact});
 records.BrainNode=[{id:node,artifactVersionId:artifact,projectId:project,nodeKey:'requirements',nodeType:'module',title:'Requirements',summary:'Synthetic requirements',status:'active',priority:null,metadataJson:null,createdAt:date}];
 records.BrainNode.push({...records.BrainNode[0]!,id:secondNode,artifactVersionId:secondArtifact});
 records.BrainSectionLink=[{id:brainLink,projectId:project,artifactVersionId:artifact,brainNodeId:node,documentSectionId:section,relationship:'supports',createdAt:date}];
 const source={sourceDocumentId:document,sourceDocumentVersionId:version,documentSectionId:section,anchorId:'requirements'};
 records.LiveDocSectionDraft=[{id:draft,projectId:project,artifactVersionId:null,sectionKey:'doc:'+section,sectionLabel:'Requirements',baseContent:'Original requirements',proposedContent:'Updated requirements',...source,status:'draft',createdBy:actor,linkedProposalId:null,createdAt:date,updatedAt:date}];
 records.LiveDocSectionRevision=[bindRevision({
  id:revision,projectId:project,sectionKey:'doc:'+section,artifactVersionId:null,draftId:draft,proposalId:null,
  actorUserId:actor,...source,eventType:'draft_created',previousContent:'Original requirements',
  nextContent:'Updated requirements',changeSummary:null,eventKey:null,createdAt:date,
  lineageJson:{__lineage:{v:1,refs:[
   {kind:'document_version',id:version,revision:1,hash},
   {kind:'document_section',id:section,revision:1,hash:version}
  ]}}
 })];
 return {...data,records};
}
describe('scoped project transfer boundary',()=>{
 it('requires review of every new scalar on a portable model before export',()=>{
  for(const name of transferModels){
   const schema=Prisma.dmmf.datamodel.models.find(model=>model.name===name)!;
   const fields=schema.fields.filter(field=>field.kind!=='object').map(field=>field.name);
   expect(transferFields[name].split(' ').sort(),name).toEqual(fields.sort());
  }
 });
 it('rejects a Live Doc source whose pinned version belongs to another document',()=>{
  const data=sourceFixture();
  expect(()=>validateProjectTransfer(data)).not.toThrow();
  data.records.ProjectLiveDocSource[0]!.documentVersionId=secondVersion;
  expect(()=>validateProjectTransfer(data)).toThrow(/ProjectLiveDocSource.*another document/);
 });
 it('preserves historical versions and parse revisions through encryption and import planning',()=>{
  const data=graphFixture();
  data.records.Document![0]!.currentVersionId=newerVersion;
  data.records.DocumentVersion![0]!.parseRevision=2;
  // Historical bytes and independent drafts remain portable. A revision
  // tied to a superseded version and parse must first be withheld.
  expect(()=>validateProjectTransfer(data)).toThrow(/non-portable.*LiveDocSectionRevision/);
  const portable=portableProjectRows(data.records,data.source,{withheld:new Set()});
  expect(portable.withheld).toEqual({LiveDocSectionRevision:1});
  const loaded=openProjectTransfer(sealProjectTransfer({...data,records:portable.records},'synthetic-passphrase-not-production'),'synthetic-passphrase-not-production');
  const plan=prepareProjectImport(loaded.transfer,{digest:loaded.digest,targetProjectId:target,targetOrgId:target,identityMap:{[actor]:target},allowedTargetUserIds:[target],acknowledgeHistoricalTruth:true});
  expect(plan.records.ProjectLiveDocSource![0]).toMatchObject({documentId:document,documentVersionId:version});
  expect(plan.records.DocumentChunk![0]).toMatchObject({sectionId:section,documentVersionId:version,parseRevision:1});
  expect(plan.records.LiveDocSectionDraft![0]).toMatchObject({sourceDocumentId:document,sourceDocumentVersionId:version,documentSectionId:section});
  expect(plan.records.LiveDocSectionRevision).toEqual([]);
  expect(plan.files).toEqual(data.files);
  expect(plan.records.DocumentVersion!.every(row=>row.status==='partial')).toBe(true);
  expect(loaded.transfer.records.DocumentVersion!.every(row=>row.status==='ready')).toBe(true);
 });
 it('preserves unpinned Live Doc sources and chunks without a section',()=>{
  const data=graphFixture();
  data.records.ProjectLiveDocSource![0]!.documentVersionId=null;
  data.records.DocumentChunk![0]!.sectionId=null;
  expect(()=>validateProjectTransfer(data)).not.toThrow();
 });
 it.each(['LiveDocSectionDraft','LiveDocSectionRevision'])('rejects inconsistent source ownership in %s',name=>{
  const cases=[
   {sourceDocumentVersionId:secondVersion},
   {documentSectionId:secondSection},
   {sourceDocumentVersionId:newerVersion},
   {sourceDocumentVersionId:null,documentSectionId:secondSection},
   {sourceDocumentId:null,documentSectionId:secondSection}
  ];
  for(const changes of cases){
   const data=graphFixture();Object.assign(data.records[name]![0]!,changes);
   expect(()=>validateProjectTransfer(data)).toThrow(new RegExp(name+'.*another document'));
  }
 });
 it.each(['LiveDocSectionDraft','LiveDocSectionRevision'])('allows nullable draft pointers, but requires the exact recorded tuple for revisions in %s',name=>{
  const keys=['sourceDocumentId','sourceDocumentVersionId','documentSectionId'];
  for(let mask=0;mask<8;mask++){
   const data=graphFixture();
   keys.forEach((key,index)=>{if(mask&(1<<index))data.records[name]![0]![key]=null;});
   if(mask===7){data.records[name]![0]!.artifactVersionId=artifact;data.records[name]![0]!.anchorId=null;}
   if(mask!==0&&name==='LiveDocSectionRevision') expect(()=>validateProjectTransfer(data)).toThrow(/non-portable/);
   else expect(()=>validateProjectTransfer(data)).not.toThrow();
  }
 });
 it('preserves revision provenance after its mutable draft changes source',()=>{
  const data=graphFixture();
  Object.assign(data.records.LiveDocSectionDraft![0]!,{sourceDocumentId:secondDocument,sourceDocumentVersionId:secondVersion,documentSectionId:secondSection});
  expect(planFor(data).records.LiveDocSectionRevision![0]).toMatchObject({
   sourceDocumentId:document,sourceDocumentVersionId:version,documentSectionId:section
  });
 });
 it('rejects chunks linked to another version or parse revision',()=>{
  for(const changes of [{sectionId:secondSection},{documentVersionId:newerVersion},{parseRevision:2}]){
   const data=graphFixture();Object.assign(data.records.DocumentChunk![0]!,changes);
   expect(()=>validateProjectTransfer(data)).toThrow(/DocumentChunk.*another (document version|parse revision)/);
  }
 });
 it('rejects brain section links whose node belongs to another artifact version',()=>{
  const data=graphFixture();data.records.BrainSectionLink![0]!.brainNodeId=secondNode;
  expect(()=>validateProjectTransfer(data)).toThrow(/BrainSectionLink.*another artifact version/);
 });
 it('preserves exact source bytes and stable record IDs through authenticated encryption',()=>{
  const data=fixture();const archive=sealProjectTransfer(data,'synthetic-passphrase-not-production');
  const loaded=openProjectTransfer(archive,'synthetic-passphrase-not-production');expect(loaded.transfer.files[0]?.base64).toBe(bytes.toString('base64'));expect(loaded.transfer.records.Document[0]?.id).toBe(document);
  expect(()=>openProjectTransfer(archive,'different-synthetic-passphrase')).toThrow();archive[archive.length-1]^=1;expect(()=>openProjectTransfer(archive,'synthetic-passphrase-not-production')).toThrow();
 });
 it.each(['User','RefreshToken','CommunicationConnector','SocratesSession','SocratesMessage'])('rejects forbidden %s records instead of silently importing them',model=>{const data=fixture();Object.assign(data.records,{[model]:[]});expect(()=>validateProjectTransfer(data)).toThrow();});
 it('rejects unknown fields, mixed projects, missing actors and dangling document versions',()=>{
  for(const mutate of [(d:any)=>d.records.Document[0].passwordHash='secret',(d:any)=>d.records.Document[0].projectId=target,(d:any)=>d.actors=[],(d:any)=>d.records.DocumentVersion=[]]){const data=fixture();mutate(data);expect(()=>validateProjectTransfer(data)).toThrow();}
 });
 it('rejects bad file hashes, noncanonical encoding, arbitrary storage paths and duplicate records',()=>{
  for(const mutate of [(d:any)=>d.files[0].base64=Buffer.from('changed').toString('base64'),(d:any)=>d.files[0].base64+='!',(d:any)=>d.records.DocumentVersion[0].fileKey='../../private',(d:any)=>d.records.Document.push({...d.records.Document[0]})]){const data=fixture();mutate(data);expect(()=>validateProjectTransfer(data)).toThrow();}
 });
 it('requires an exact reviewed digest and explicit one-to-one, authorised identity mapping',()=>{
  const validated=validateProjectTransfer(fixture());const input={digest:validated.digest,targetProjectId:target,targetOrgId:target,identityMap:{[actor]:target},allowedTargetUserIds:[target],acknowledgeHistoricalTruth:true};
  expect(()=>prepareProjectImport(validated.transfer,{...input,digest:'0'.repeat(64)})).toThrow();expect(()=>prepareProjectImport(validated.transfer,{...input,identityMap:{}})).toThrow();expect(()=>prepareProjectImport(validated.transfer,{...input,allowedTargetUserIds:[]})).toThrow();
  const plan=prepareProjectImport(validated.transfer,input);expect(plan.records.Document[0]?.projectId).toBe(target);expect(plan.records.Document[0]?.uploadedBy).toBe(target);expect(plan.records.Document[0]?.id).toBe(document);expect(plan.provenance.source.projectId).toBe(project);expect(plan.provenance.identityMap).toEqual({[actor]:target});
 });
});

describe('project transfer service authorization boundary',()=>{
 const passphrase='synthetic-passphrase-not-production';
 function setup(){
  const prisma:any={projectMember:{findFirst:vi.fn().mockResolvedValue({project:{name:'Synthetic'}}),findMany:vi.fn().mockResolvedValue([{userId:target}])},auditEvent:{findFirst:vi.fn().mockResolvedValue(null)},$transaction:vi.fn()};
  const storage:any={putObject:vi.fn(),getObject:vi.fn()};
  const archive=sealProjectTransfer(fixture(),passphrase),{digest}=openProjectTransfer(archive,passphrase);
  const service=new ProjectTransferService(prisma,storage,project);
  const input={archive,passphrase,targetProjectId:target,actor:{userId:target,orgId:target},digest,identityMap:{[actor]:target},acknowledgeHistoricalTruth:true};
  return {prisma,storage,service,input};
 }
 it('does not write files or open a mutation transaction for a revoked manager',async()=>{
  const x=setup();x.prisma.projectMember.findFirst.mockResolvedValue(null);
  await expect(x.service.importProject(x.input)).rejects.toThrow(/authority/);
  expect(x.storage.putObject).not.toHaveBeenCalled();expect(x.prisma.$transaction).not.toHaveBeenCalled();
 });
 it('rejects invalid mapping and changed preview before file staging',async()=>{
  const x=setup();
  await expect(x.service.importProject({...x.input,identityMap:{[actor]:project}})).rejects.toThrow();
  await expect(x.service.importProject({...x.input,digest:'0'.repeat(64)})).rejects.toThrow();
  expect(x.storage.putObject).not.toHaveBeenCalled();
 });
 it('rejects an authenticated archive with inconsistent source ownership before import writes',async()=>{
  const x=setup(),data=sourceFixture();data.records.ProjectLiveDocSource[0]!.documentVersionId=secondVersion;
  // Authenticate malformed external input without going through the export validator.
  const archive=encryptBackup(Buffer.from(JSON.stringify(data)),passphrase);
  await expect(x.service.previewImport(archive,passphrase,target,x.input.actor)).rejects.toThrow(/ProjectLiveDocSource.*another document/);
  await expect(x.service.importProject({...x.input,archive})).rejects.toThrow(/ProjectLiveDocSource.*another document/);
  expect(x.storage.putObject).not.toHaveBeenCalled();expect(x.prisma.$transaction).not.toHaveBeenCalled();
 });
 it('does not create orphan copies on a known successful retry',async()=>{
  const x=setup();x.prisma.auditEvent.findFirst.mockResolvedValue({id:project,payloadJson:{identityMap:{[actor]:target}}});
  await expect(x.service.importProject(x.input)).resolves.toMatchObject({replayed:true});
  expect(x.storage.putObject).not.toHaveBeenCalled();expect(x.prisma.$transaction).not.toHaveBeenCalled();
 });
});

const decision=recordId(12), proposal=recordId(13), proposalLink=recordId(14);
const acceptedDecision=()=>({
 id:decision,projectId:project,title:'Approved behavior',statement:'Keep the approved statement.',status:'accepted',
 sourceSummary:'Private communications excerpt',acceptedBy:actor,acceptedAt:date,createdAt:date,updatedAt:date
});
const decisionPin=(acceptedBy:string)=>({kind:'decision_record',id:decision,hash:lineageDigest({
 id:decision,acceptedBy,acceptedAt:date,status:'accepted',statement:acceptedDecision().statement,title:acceptedDecision().title
})});
const approvalFixture=()=>{
 const data=graphFixture();
 data.records.DecisionRecord=[acceptedDecision()];
 const refs=[
  {kind:'document_version',id:secondVersion,revision:1,hash},
  {kind:'document_section',id:secondSection,revision:1,hash:secondVersion}
 ];
 data.records.SpecChangeProposal=[{
  id:proposal,projectId:project,title:'Approved change',summary:'Approved statement',proposalType:'decision_change',status:'accepted',
  sourceMessageCount:0,oldUnderstandingJson:null,newUnderstandingJson:{content:'Reviewed',actorUserId:actor,projectId:project,orgId:project},
  impactSummaryJson:null,externalEvidenceRefsJson:['live_doc:'+project+':doc:'+secondSection,'document_section:'+secondSection],
  lineageJson:{__lineage:{v:1,refs}},acceptedBrainVersionId:null,decisionRecordId:decision,acceptedBy:actor,acceptedAt:date,createdAt:date,updatedAt:date
 }];
 data.records.SpecChangeLink=[{id:proposalLink,specChangeProposalId:proposal,projectId:project,linkType:'document_section',linkRefId:secondSection,relationship:'affected',createdAt:date}];
 return data;
};
const planFor=(data:unknown)=>{
 const checked=validateProjectTransfer(data);
 return prepareProjectImport(checked.transfer,{digest:checked.digest,targetProjectId:target,targetOrgId:target,identityMap:{[actor]:target},allowedTargetUserIds:[target],acknowledgeHistoricalTruth:true});
};

const projectedApproval=(decisionOnly=false)=>{
 const data=approvalFixture(),r=data.records;
 r.DocumentVersion!.splice(2,1);
 data.files.splice(1,1);
 const change=r.SpecChangeProposal![0]!;
 change.acceptedBrainVersionId=secondArtifact;
 if(decisionOnly)change.newUnderstandingJson=null;
 const links=r.SpecChangeLink!.map(({linkType,linkRefId,relationship,projectId})=>({linkType,linkRefId,relationship,projectId}));
 const sources=(change.lineageJson as {__lineage:{refs:object[]}}).__lineage.refs;
 const prior={whatTheProductIs:'Release workflow',whoItIsFor:[],mainFlows:[],modules:[],constraints:[],
  integrations:[],unresolvedAreas:[],acceptedDecisions:[],recentAcceptedChanges:[],evidenceRefs:[],
  __lineage:{v:1,refs:structuredClone(sources)}};
 const payload={...prior,
  acceptedDecisions:[{decisionId:decision,title:acceptedDecision().title,statement:acceptedDecision().statement}],
  recentAcceptedChanges:decisionOnly?[]:[{proposalId:proposal,title:change.title,summary:'Reviewed'}],
  __lineage:{v:1,refs:[{kind:'change_proposal',id:proposal,hash:proposalDigest(change,links)},decisionPin(actor),...structuredClone(sources)]}};
 Object.assign(r.ArtifactVersion![0]!,{status:'superseded',payloadJson:prior});
 Object.assign(r.ArtifactVersion![1]!,{payloadJson:payload,createdBy:null});
 return {data,change,payload,brain:r.ArtifactVersion![1]!};
};

describe('project transfer approval acknowledgements',()=>{
 it.each(['accepted','superseded'])('verifies the %s Brain and its remapped proposal and decision pins',status=>{
  for(const decisionOnly of [true,false]){
   const {data,brain,payload}=projectedApproval(decisionOnly);
   brain.status=status;
   const before=structuredClone(payload);
   const mapped=planFor(data).records;
   const row=mapped.SpecChangeProposal![0]!;
   expect(row).toMatchObject({acceptedBrainVersionId:secondArtifact,acceptedBy:target,projectId:target});
   const projected=mapped.ArtifactVersion!.find(item=>item.id===secondArtifact)!;
   expect(projected).toMatchObject({status,projectId:target,acceptedAt:date,createdBy:null});
   expect(()=>requireProjectedChange(projected.payloadJson,{
    ...row,links:mapped.SpecChangeLink,decisionRecord:mapped.DecisionRecord![0]
   } as unknown as Parameters<typeof requireProjectedChange>[1])).not.toThrow();
   expect(payload).toEqual(before);
  }
 });
 it('preserves a prior decision with an independent author and timestamp across remapping',()=>{
  const {data,payload}=projectedApproval(true);
  const previous=recordId(204),mappedPrevious=recordId(205),earlier='2026-01-01T00:00:00.000Z';
  data.actors.push({id:previous,displayName:'Prior reviewer'});
  Object.assign(data.records.DecisionRecord![0]!,{acceptedBy:previous,acceptedAt:earlier});
  const priorHash=(acceptedBy:string)=>lineageDigest({id:decision,acceptedBy,acceptedAt:earlier,status:'accepted',
   title:acceptedDecision().title,statement:acceptedDecision().statement});
  Object.assign(payload.__lineage.refs[1]!,{hash:priorHash(previous)});
  const {transfer,digest}=validateProjectTransfer(data);
  const plan=prepareProjectImport(transfer,{digest,targetProjectId:target,targetOrgId:target,identityMap:{[actor]:target,[previous]:mappedPrevious},
   allowedTargetUserIds:[mappedPrevious,target],acknowledgeHistoricalTruth:true});
  expect(plan.records.DecisionRecord![0]).toMatchObject({acceptedBy:mappedPrevious,acceptedAt:earlier,sourceSummary:null});
  expect(plan.records.SpecChangeProposal![0]).toMatchObject({acceptedBy:target,acceptedAt:date,decisionRecordId:decision});
  expect(plan.records.ArtifactVersion![1]!.payloadJson).toMatchObject({
   __lineage:{refs:expect.arrayContaining([{kind:'decision_record',id:decision,hash:priorHash(mappedPrevious)}])}
  });
 });
 it('withholds a valid projection and its dependent proposal after withdrawal, retaining independent history',()=>{
  const {data}=projectedApproval();
  const result=portableProjectRows(data.records,data.source,{withheld:new Set([secondVersion])});
  expect(result.records.ArtifactVersion).toEqual([]);
  expect(result.records.SpecChangeProposal).toEqual([]);
  expect(result.records.DecisionRecord).toEqual([acceptedDecision()]);
 });
 it('keeps null acknowledgements when publication is pending, failed or not required',()=>{
  const {data,change}=projectedApproval();
  // A Brain may already mention the change before the separate link commits.
  change.acceptedBrainVersionId=null;
  expect(planFor(data).records.SpecChangeProposal![0]!.acceptedBrainVersionId).toBeNull();
  const altered=structuredClone(data);
  const visible=altered.records.ArtifactVersion![1]!.payloadJson as {recentAcceptedChanges:{summary:string}[]};
  visible.recentAcceptedChanges[0]!.summary='A different statement';
  expect(()=>planFor(altered)).toThrow(/lineage/);
  for(const status of ['draft','failed']){
   const unlinked=structuredClone(data);
   Object.assign(unlinked.records.ArtifactVersion![1]!,{status,acceptedAt:null});
   expect(planFor(unlinked).records.SpecChangeProposal![0]!.acceptedBrainVersionId).toBeNull();
  }
  for(const status of ['detected','needs_review','rejected','superseded']){
   const pending=approvalFixture();
   Object.assign(pending.records.SpecChangeProposal![0]!,{status,acceptedBy:null,acceptedAt:null,decisionRecordId:null});
   expect(planFor(pending).records.SpecChangeProposal![0]!.acceptedBrainVersionId).toBeNull();
  }
 });
 it('rejects a missing, unrelated, unaccepted or foreign projection before mapping',()=>{
  for(const patch of [{status:'draft'},{status:'failed'},{acceptedAt:null},{projectId:target}]){
   const {data,brain}=projectedApproval();
   Object.assign(brain,patch);
   expect(()=>planFor(data)).toThrow();
  }
  for(const patch of [{acceptedBrainVersionId:artifact},{acceptedBrainVersionId:recordId(201)},
   {acceptedBy:null},{acceptedAt:null},{status:'needs_review'},{status:'rejected'},{status:'superseded'}]){
   const {data,change}=projectedApproval();
   Object.assign(change,patch);
   expect(()=>planFor(data)).toThrow();
  }
  const {data,change}=projectedApproval();
  delete change.acceptedBrainVersionId;
  expect(()=>planFor(data)).toThrow(/Missing SpecChangeProposal/);
 });
 it('denies missing, duplicated or altered approved wording and stale pins even with a real Brain ID',()=>{
  for(const fault of ['missing','duplicated','label','wording','decision','pin','proposal pin omitted']){
   const {data,payload}=projectedApproval();
   const visible=payload.recentAcceptedChanges[0]!;
   if(fault==='missing')payload.recentAcceptedChanges=[];
   if(fault==='duplicated')payload.recentAcceptedChanges.push({...visible});
   if(fault==='label')visible.title='Other approval';
   if(fault==='wording')visible.summary='Approved statement';
   if(fault==='decision')payload.acceptedDecisions[0]!.statement='Unreviewed replacement';
   if(fault==='pin')Object.assign(payload.__lineage.refs[0]!,{hash});
   if(fault==='proposal pin omitted')payload.__lineage.refs.shift();
   expect(()=>planFor(data),fault).toThrow();
  }
  for(const fault of ['missing','statement','pin','label']){
   const {data,payload}=projectedApproval(true);
   if(fault==='missing')payload.acceptedDecisions=[];
   if(fault==='statement')payload.acceptedDecisions[0]!.statement='Different decision';
   if(fault==='pin')Object.assign(payload.__lineage.refs[1]!,{hash});
   if(fault==='label')payload.acceptedDecisions[0]!.title='Different decision';
   expect(()=>planFor(data),fault).toThrow();
  }
 });
});

describe('project transfer dependency closure',()=>{
 it.each(['message','thread','socrates_message','research','project_context','github_evidence','diagram','unknown'])('refuses non-portable %s parents even beside a valid public input',kind=>{
  const data=graphFixture();
  data.records.ArtifactVersion![0]!.payloadJson={__lineage:{v:1,refs:[{kind:'document_version',id:secondVersion,hash,revision:1},{kind,id:version}]}};
  expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
 });
 it.each([{}, {__lineage:{v:1,refs:[]}}, {__lineage:{v:2,refs:[]}}, {__lineage:{v:1,refs:[{kind:'document_version',id:secondVersion}]}},
  {__lineage:{v:1,refs:[{kind:'document_version',id:secondVersion,hash,revision:2}]}},
  {__lineage:{v:1,refs:[{kind:'document_version',id:secondVersion,hash:'b'.repeat(64),revision:1}]}},
  {__lineage:{v:1,refs:[{kind:'document_section',id:secondSection,revision:1,hash:secondVersion}]}},
  {__lineage:{v:1,refs:[{kind:'artifact',id:artifact,hash:'c'.repeat(64)}]}}
 ])('denies omitted, malformed, stale, cyclic and incomplete generated manifests %#',payloadJson=>{
  const data=graphFixture();
  data.records.ArtifactVersion![0]!.payloadJson=payloadJson;
  expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
 });
 it('checks evidence identity even when the manifest itself verifies',()=>{
  for(const source of [
   {contextId:target,contextChunkId:actor,excerpt:'private'},
   {refType:'message',refId:actor},
   {documentId:document,documentVersionId:secondVersion,sectionId:secondSection},
   {documentId:secondDocument,documentVersionId:secondVersion,sectionId:section},
   {documentId:document,documentVersionId:version,sectionId:section},
   {type:'document_section',refId:target},
   {excerpt:'unidentified'}
  ]) {
   const data=graphFixture();
   data.records.ArtifactVersion![0]!.sourceRefsJson=[source];
   expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
  }
  const data=graphFixture();
  data.records.ArtifactVersion![0]!.sourceRefsJson=[{documentId:secondDocument,documentVersionId:secondVersion,sectionId:secondSection}];
  expect(()=>validateProjectTransfer(data)).not.toThrow();
 });
 it('rejects hidden private references, foreign scope, missing actors and superseded inputs',()=>{
  for(const extra of [{nested:{messageId:actor}}, {projectId:target}, {actorUserId:target}, {linkedSectionIds:[target]}, {generatedFromProductBrainId:target}]) {
   const data=graphFixture(),row=data.records.ArtifactVersion![0]!;
   row.payloadJson={...(row.payloadJson as object),...extra};
   expect(()=>validateProjectTransfer(data)).toThrow(/lineage|embedded actor/);
  }
  const data=graphFixture();
  data.records.ArtifactVersion![0]!.payloadJson={__lineage:{v:1,refs:[{kind:'document_version',id:version,hash,revision:1}]}};
  data.records.Document![0]!.currentVersionId=newerVersion;
  expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
 });
 it('requires original document pins for a generated source and refuses removed, revoked, unready or unbound sources',()=>{
  for(const change of [{status:'pending'},{status:'failed'},{sourceLabel:'generated_by_socrates'},{sourceLabel:'google_drive'},{sourceLabel:'notion'},{sourceLabel:'socrates_action'}]) {
   const data=fixture();
   Object.assign(data.records.DocumentVersion[0]!,change);
   expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
  }
  const data=fixture();
  Object.assign(data.records.Document[0]!,{archivedAt:date});
  expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
  const generated=sourceFixture();
  Object.assign(generated.records.DocumentVersion[1]!,{lineageJson:{__lineage:{v:1,refs:[{kind:'document_version',id:version,hash,revision:1}]}}});
  expect(()=>validateProjectTransfer(generated)).not.toThrow();
  Object.assign(generated.records.DocumentVersion[1]!,{sourceLabel:'generated_by_socrates'});
  expect(()=>validateProjectTransfer(generated)).toThrow(/lineage/);
  Object.assign(generated.records.DocumentVersion[1]!,{lineageJson:null});
  expect(()=>validateProjectTransfer(generated)).toThrow(/lineage/);
 });
 it('verifies proposal links, counts, pinned parents and external references',()=>{
  for(const change of [
   {linkType:'thread'}, {linkType:'message'}, {linkRefId:target}, {linkRefId:section}, {linkType:'brain_node'}
  ]) {
   const data=approvalFixture();Object.assign(data.records.SpecChangeLink![0]!,change);
   expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
  }
  for(const change of [{lineageJson:null},{sourceMessageCount:1},{externalEvidenceRefsJson:['live_doc:'+target+':doc:'+secondSection]},{externalEvidenceRefsJson:['message:'+actor]},{acceptedBy:null},{acceptedAt:null}]){
   const data=approvalFixture();Object.assign(data.records.SpecChangeProposal![0]!,change);
   expect(()=>validateProjectTransfer(data)).toThrow(/lineage/);
  }
 });
 it('retains independently approved statements without copying underlying excerpts',()=>{
  const data=approvalFixture();
  const plan=planFor(data);
  expect(plan.records.DecisionRecord![0]).toMatchObject({id:decision,statement:acceptedDecision().statement,acceptedBy:target,acceptedAt:date,sourceSummary:null});
  expect(plan.records.SpecChangeProposal![0]).toMatchObject({
   acceptedBy:target,decisionRecordId:decision,externalEvidenceRefsJson:['live_doc:'+target+':doc:'+secondSection,'document_section:'+secondSection],
   newUnderstandingJson:{actorUserId:target,projectId:target,orgId:target,content:'Reviewed'}
  });
  expect(plan.provenance.source.projectId).toBe(project);
  expect(data.records.DecisionRecord![0]!.acceptedBy).toBe(actor);
  for(const change of [{status:'open'},{acceptedBy:null},{acceptedAt:null}]) {
   const bad=approvalFixture();Object.assign(bad.records.DecisionRecord![0]!,change);
   expect(()=>validateProjectTransfer(bad)).toThrow(/lineage/);
  }
 });
 it('checks source pins then rebinds nested decision, proposal and artifact digests after identity mapping',()=>{
  const data=approvalFixture();
  const change=data.records.SpecChangeProposal![0]!;
  const projection=(projectId:string)=>{
   const {projectId:_source,createdAt:_created,acceptedBrainVersionId:_result,...snapshot}=change;
   const user=projectId===project?actor:target;
   return lineageDigest({...snapshot,acceptedBy:user,newUnderstandingJson:{content:'Reviewed',actorUserId:user,projectId,orgId:projectId},
    externalEvidenceRefsJson:['live_doc:'+projectId+':doc:'+secondSection,'document_section:'+secondSection],
    links:[{linkType:'document_section',linkRefId:secondSection,relationship:'affected',projectId}]});
  };
  const parent={actorUserId:actor,projectId:project,__lineage:{v:1,refs:[decisionPin(actor)]}};
  const sourceRef={kind:'artifact',id:artifact,hash:lineageDigest(parent)};
  const children=[decisionPin(actor),sourceRef,{kind:'change_proposal',id:proposal,hash:projection(project)},
   {kind:'document_version',id:secondVersion,revision:1,hash},{kind:'document_section',id:secondSection,revision:1,hash:secondVersion}];
  data.records.ArtifactVersion![0]!.payloadJson=parent;
  data.records.ArtifactVersion![1]!.payloadJson={generatedFromProductBrainId:artifact,__lineage:{v:1,refs:children}};
  data.records.ArtifactVersion!.reverse();
  const plan=planFor(data);
  const mappedParent={actorUserId:target,projectId:target,__lineage:{v:1,refs:[decisionPin(target)]}};
  expect(plan.records.ArtifactVersion![1]!.payloadJson).toEqual(mappedParent);
  expect(plan.records.ArtifactVersion![0]!.payloadJson).toMatchObject({__lineage:{refs:[
   decisionPin(target),{...sourceRef,hash:lineageDigest(mappedParent)},{kind:'change_proposal',id:proposal,hash:projection(target)},...children.slice(3)
  ]}});
  expect(parent.actorUserId).toBe(actor);
  const summary=change.summary;
  change.summary='Unrecorded replacement at the same timestamp';
  expect(()=>planFor(data)).toThrow(/lineage/);
  change.summary=summary;
  data.records.DecisionRecord![0]!.statement='Altered after approval';
  expect(()=>planFor(data)).toThrow(/lineage/);
 });
});

type SyntheticRows=Record<string,Record<string,unknown>[]>;
const delegateName=(name:string)=>name.charAt(0).toLowerCase()+name.slice(1);
const prdKey='doc:'+secondSection;
const manualRevision=recordId(35);
// Limit this fake to the Prisma calls exercised by a staged PRD edit and
// historical reads. Honour select so resolver fingerprints include exactly
// the same scalar and nested relation fields as a real query.
function historyDb(records:SyntheticRows,orgId:string){
 const lookup=(name:string,id:unknown)=>records[name]?.find(row=>row.id===id)??null;
 function select(row:any,fields:any):any{
  if(!fields||!row)return row;
  if(Array.isArray(row))return row.map(child=>select(child,fields));
  return Object.fromEntries(Object.entries(fields).map(([key,field]:any)=>
   [key,field===true?row[key]:select(row[key],field.select)]));
 }
 const projectRow=async()=>({orgId});
 const db:any={
  project:{findUnique:projectRow,findUniqueOrThrow:projectRow},
  projectMember:{findFirst:async()=>({projectRole:'manager',project:{orgId}})},
  $queryRaw:async()=>[{projectRole:'manager'}],
  $transaction:(run:any)=>run(db)
 };
 for(const model of transferModels){
  const findMany=async({where,select:fields}:any)=>(records[model]??[]).filter(row=>
   row.projectId===where.projectId&&
   (!where.sectionKey||(typeof where.sectionKey==='string'?row.sectionKey===where.sectionKey:where.sectionKey.in.includes(row.sectionKey)))&&
   (!where.eventType||row.eventType===where.eventType)&&
   (!('sourceDocumentVersionId' in where)||where.sourceDocumentVersionId===row.sourceDocumentVersionId)&&
   (!where.id||(typeof where.id==='string'?row.id===where.id:where.id.in.includes(row.id)))
  ).map(row=>{
   const data:any={...row};
   if(model==='DocumentVersion')data.document=lookup('Document',row.documentId);
   if(model==='DocumentSection'){
    const version=lookup('DocumentVersion',row.documentVersionId)!;
    data.documentVersion={...version,document:lookup('Document',version.documentId)};
   }
   if(model==='SpecChangeProposal')data.links=records.SpecChangeLink!.filter(link=>link.specChangeProposalId===row.id);
   if(model==='BrainNode')data.sectionLinks=records.BrainSectionLink!.filter(link=>link.brainNodeId===row.id);
   if(model==='LiveDocSectionRevision'){
    data.draft=lookup('LiveDocSectionDraft',row.draftId);
    const linked=lookup('SpecChangeProposal',row.proposalId);
    data.proposal=linked?{...linked,links:records.SpecChangeLink!.filter(link=>link.specChangeProposalId===linked.id)}:null;
    data.actor={id:row.actorUserId,displayName:'Synthetic author'};
   }
   return select(data,fields);
  });
  db[delegateName(model)]={findMany,findFirst:async(args:any)=>(await findMany(args))[0]};
 }
 return db;
}
function liveDocs(db:any){
 const permissions:any={ensureProjectAccess:async()=>({projectRole:'manager',project:{orgId:project}})};
 const audit:any={recordWithClient:vi.fn()};
 const changes=new ChangeProposalService(db,{} as any,permissions,{} as any,audit);
 vi.spyOn(changes,'finishSystemProposal').mockResolvedValue({id:proposal} as any);
 return new LiveDocService(db,{} as any,permissions,audit,changes);
}
async function stageHistory(outcome:'accepted'|'rejected'='accepted'){
 const data=approvalFixture(),r=data.records;
 r.DocumentVersion!.splice(2,1);
 data.files.splice(1,1);
 Object.assign(r.ProjectLiveDocSource![0]!,{documentId:secondDocument,documentVersionId:secondVersion});
 r.BrainSectionLink![0]!.documentSectionId=secondSection;
 const db=historyDb(r,project), service=liveDocs(db);
 const draftTemplate=r.LiveDocSectionDraft![0]!,revisionTemplate=r.LiveDocSectionRevision![0]!;
 const proposalTemplate=r.SpecChangeProposal![0]!;
 r.SpecChangeProposal=[];r.SpecChangeLink=[];r.LiveDocSectionDraft=[];r.LiveDocSectionRevision=[];r.LiveDocComment=[];
 db.liveDocSectionDraft.findUnique=async()=>null;
 db.projectLiveDocSource.findUnique=async()=>({...r.ProjectLiveDocSource![0],
  document:r.Document![1],documentVersion:r.DocumentVersion![1]});
 db.specChangeProposal.create=async({data}:any)=>{
  const row={...proposalTemplate,acceptedBy:null,acceptedAt:null,decisionRecordId:null,...data};
  r.SpecChangeProposal!.push(row);return row;
 };
 db.specChangeLink.createMany=async({data}:any)=>data.forEach((link:any,index:number)=>
  r.SpecChangeLink!.push({id:recordId(20+index),createdAt:date,...link}));
 db.liveDocSectionDraft.create=async({data}:any)=>{
  const row={...draftTemplate,...data};r.LiveDocSectionDraft!.push(row);return row;
 };
 db.liveDocSectionRevision.create=async({data}:any)=>{
  r.LiveDocSectionRevision!.push({...revisionTemplate,...data,
   id:data.id??recordId(30+r.LiveDocSectionRevision!.length),createdAt:data.createdAt?.toISOString()??date});
 };
 db.liveDocComment.create=async({data}:any)=>{
  r.LiveDocComment!.push({id:recordId(37),createdAt:date,updatedAt:date,sourceLabel:null,...data});
 };
 vi.spyOn(service as any,'resolvePrdBackedSection').mockResolvedValue({
  section:r.DocumentSection![1],source:{...r.ProjectLiveDocSource![0],documentVersion:r.DocumentVersion![1]},documentVersionId:secondVersion
 });
 vi.spyOn(service as any,'resolveImpact').mockResolvedValue({
  affectedBrainNodeIds:[node],affectedDocumentSectionIds:[secondSection],communicationMessageIds:[]
 });
 vi.spyOn(service,'getCurrent').mockResolvedValue({} as any);
 await service.patchSection(project,prdKey,actor,{content:'Approved edit',comment:'Review this update'});
 // Exercise the same draft decision writer as the owner transaction. The
 // surrounding owner authorization and final database update are simulated.
 db.liveDocSectionDraft.updateMany=async({data}:any)=>{
  Object.assign(r.LiveDocSectionDraft![0]!,data);return {count:1};
 };
 db.liveDocSectionRevision.upsert=async({create}:any)=>{
  r.LiveDocSectionRevision!.push({...create,id:create.id??recordId(35),createdAt:create.createdAt?.toISOString()??date});
 };
 const staged=await db.specChangeProposal.findFirst({where:{projectId:project,id:proposal}});
 expect(await applyDraftDecision(db,staged,actor,outcome)).toBe(true);
 Object.assign(r.SpecChangeProposal[0]!,{status:outcome},outcome==='accepted'?
  {acceptedBy:actor,acceptedAt:date,decisionRecordId:decision}:{});
 const acceptedRevision=String(r.LiveDocSectionRevision!.at(-1)!.id);
 const pins=await sealShared(db,project,actor,[{kind:'revision',id:acceptedRevision},{kind:'decision_record',id:decision}]);
 r.LiveDocComment.push({...r.LiveDocComment[0]!,id:recordId(38),bodyText:'After approval',lineageJson:{__lineage:pins}});
 return {data,db,pins,acceptedRevision};
}

describe('project transfer snapshot and staged bytes',()=>{
 const passphrase='synthetic-transfer-readback-passphrase';
 const login={userId:actor,orgId:project};
 const sourceKey=(id:string)=>project+'/documents/'+id+'/'+hash+'.txt';
 function setup(){
  const records:Record<string,Record<string,unknown>[]> = fixture().records;
  records.DocumentVersion![0]!.fileKey=sourceKey(version);
  const bindings=new Set<string>();
  const prisma:any={
   projectMember:{findFirst:vi.fn().mockResolvedValue({project:{name:'Synthetic'}}),findMany:vi.fn().mockResolvedValue([{userId:target,user:{displayName:'Target'}}])},
   user:{findMany:vi.fn().mockResolvedValue([{id:actor,displayName:'Synthetic author'}])},
   auditEvent:{findMany:vi.fn().mockResolvedValue([]),findFirst:vi.fn().mockResolvedValue(null),create:vi.fn()},
   refreshToken:{findFirst:vi.fn().mockResolvedValue({id:target})},
   // SQL index generation and receipt checking are covered by the real
   // PostgreSQL round trip. This boundary supplies a completed local index.
   $queryRaw:vi.fn(async(query:{text?:string})=>{
    const sql=query.text??'';
    if(sql.includes('SELECT c.chunk_id AS id'))return [];
    if(sql.includes('::integer AS total'))return [{total:1,indexed:1,pending:0,failed:0,missing:0}];
    if(sql.includes('SELECT v.id,c.index_digest'))return prisma.document.create.mock.calls.map(
     ([{data}]:any)=>({id:data.currentVersionId,index_digest:hash,valid:true}));
    return [{userId:target}];
   }),$transaction:vi.fn((run:any)=>run(prisma))
  };
  for(const name of transferModels)prisma[name.charAt(0).toLowerCase()+name.slice(1)]={
   findMany:vi.fn().mockImplementation(async()=> (records[name]??[]).map(row=>({
    ...row,_count:{driveFiles:bindings.has(String(row.id))?1:0,notionResources:0}
   }))),count:vi.fn().mockResolvedValue(0),create:vi.fn()
  };
  const deleted=vi.fn();
  const storage={
   putObject:vi.fn().mockImplementation(async({key,body})=>({key,size:body.length,version:'created:'+key})),
   getObject:vi.fn().mockResolvedValue(bytes),deleteObject:vi.fn(),getObjectStream:vi.fn(),getSignedUrl:vi.fn(),
   isObjectCurrent:vi.fn().mockResolvedValue(true),
   deleteObjectIfCurrent:vi.fn(async(receipt:{key:string;version?:string},sha:string)=>{
    if(receipt.version!=='created:'+receipt.key||!receipt.key.endsWith('/'+sha))return false;
    await deleted(receipt.key);return true;
   }),
   deleted
  };
  const service=new ProjectTransferService(prisma,storage,project);
  return {prisma,storage,records,service,bindings};
 }
 function input(){
  const archive=sealProjectTransfer(fixture(),passphrase);
  return {archive,passphrase,targetProjectId:target,actor:{userId:target,orgId:target},digest:openProjectTransfer(archive,passphrase).digest,identityMap:{[actor]:target},acknowledgeHistoricalTruth:true};
 }
 it.each(['Live Doc','unrelated Brain','missing Brain'])('refuses a bad pointer before export, staging or import receipt (%s)',async fault=>{
  const {transfer:data}=validateProjectTransfer(projectedApproval().data);
  const change=data.records.SpecChangeProposal![0]!;
  if(fault==='Live Doc'){
   const liveId=recordId(202);
   data.records.ArtifactVersion!.push({...data.records.ArtifactVersion![0]!,id:liveId,artifactType:'live_doc',status:'accepted',
    payloadJson:{sections:[],__lineage:(data.records.ArtifactVersion![0]!.payloadJson as {__lineage:object}).__lineage}});
   change.acceptedBrainVersionId=liveId;
  }else change.acceptedBrainVersionId=fault==='missing Brain'?recordId(203):artifact;
  const source=setup();
  Object.assign(source.records,structuredClone(data.records));
  for(const row of source.records.DocumentVersion!)row.fileKey=sourceKey(String(row.id));
  await expect(source.service.prepareExport(project,login,passphrase)).rejects.toThrow(/Brain|projection/);
  expect(source.storage.getObject).not.toHaveBeenCalled();
  expect(()=>sealProjectTransfer(data,passphrase)).toThrow();
  const destination=setup();
  const archive=encryptBackup(Buffer.from(JSON.stringify(data)),passphrase);
  await expect(destination.service.previewImport(archive,passphrase,target,{userId:target,orgId:target})).rejects.toThrow();
  await expect(destination.service.importProject({...input(),archive,digest:lineageDigest(data)})).rejects.toThrow(/Brain|projection|Dangling/);
  expect(destination.storage.putObject).not.toHaveBeenCalled();
  expect(destination.prisma.$transaction).not.toHaveBeenCalled();
  expect(destination.prisma.auditEvent.create).not.toHaveBeenCalled();
 });
 async function stagedExport(){
  const source=setup(),{data,db,pins,acceptedRevision}=await stageHistory();
  Object.assign(source.records,data.records);
  for(const row of source.records.DocumentVersion!)row.fileKey=sourceKey(String(row.id));
  return {source,db,pins,acceptedRevision};
 }
 it('stages a PRD edit, maps typed revision inputs and reads the approved history after import',async()=>{
  const {source,pins,acceptedRevision}=await stagedExport();
  const archive=await source.service.exportProject(project,login,passphrase);
  const {transfer,digest}=openProjectTransfer(archive,passphrase);
  expect(transfer.withheld??{}).toEqual({});
  for(const name of ['liveDocComment','liveDocSectionDraft','liveDocSectionRevision']){
   expect(source.prisma[name].findMany).toHaveBeenCalledWith(expect.objectContaining({
    select:expect.objectContaining({lineageJson:true})
   }));
  }
  const destination=setup();
  await destination.service.importProject({...input(),archive,digest});
  const imported:SyntheticRows={};
  for(const name of transferModels)imported[name]=destination.prisma[delegateName(name)].create.mock.calls.map(
   ([{data}]:any)=>Object.fromEntries(Object.entries(data).map(([key,value])=>[key,value===Prisma.DbNull?null:value])));
  const db=historyDb(imported,target);
  const history=await liveDocs(db).getSectionHistory(target,prdKey,target);
  expect(history.section.currentContent).toBe('Approved edit');
  expect(history.revisions.map(row=>row.eventType).sort()).toEqual(['draft_created','proposal_accepted','proposal_created']);
  const expected=await sealShared(db,target,target,[{kind:'revision',id:acceptedRevision},{kind:'decision_record',id:decision}]);
  const mapped=imported.LiveDocComment!.find(row=>row.id===recordId(38))!;
  expect(mapped.lineageJson).toEqual({__lineage:expected});
  for(const kind of ['revision','change_proposal','brain_node','decision_record'])
   expect(expected.refs.find(ref=>ref.kind===kind)!.hash).not.toEqual(pins.refs.find(ref=>ref.kind===kind)!.hash);
  expect(await visibleComments(db,target,target,imported.LiveDocComment as any)).toHaveLength(2);
 });
 it.each([
  {previousContent:'Forged previous wording'}, {nextContent:'Forged approval'}, {actorUserId:null},
  {draftId:null}, {changeSummary:'Changed attribution'}, {eventKey:'another-receipt'}
 ])('checks the original receipt before mapping or detaching a changed approval %#',async mutation=>{
  const {data,acceptedRevision}=await stageHistory(), r=data.records;
  const row=r.LiveDocSectionRevision!.find(item=>item.id===acceptedRevision)!;
  Object.assign(row,mutation);
  const original=structuredClone(data);
  expect(()=>assertPortableRows(r,data.source,new Set([actor]),{
   identityMap:{[actor]:target},targetOrgId:target,targetProjectId:target
  })).toThrow(/non-portable/);
  expect(data).toEqual(original);
  expect(()=>planFor(data)).toThrow(/non-portable/);
  const exported=portableProjectRows(r,data.source,{withheld:new Set([draft])});
  expect(exported.records.LiveDocSectionRevision!.some(item=>item.id===acceptedRevision)).toBe(false);
  expect(exported.records.LiveDocComment).toEqual([]);
 });

 it('rejects a changed draft revision without relying on a downstream consumer',async()=>{
  const {data}=await stageHistory();
  const row=data.records.LiveDocSectionRevision!.find(item=>item.eventType==='draft_created')!;
  expect((row.lineageJson as any).__revision).toMatch(/^v3:[a-f0-9]{64}$/);
  row.previousContent='Changed at the same timestamp';
  expect(()=>planFor(data)).toThrow(/non-portable/);
 });

 it('accepts a verifiable pre-v2 approval only with the exact sibling proposal and keeps it receipt-free',async()=>{
  const {data,acceptedRevision}=await stageHistory(), r=data.records;
  const row=r.LiveDocSectionRevision!.find(item=>item.id===acceptedRevision)!;
  delete (row.lineageJson as any).__revision;
  const approved={...row,draft:{projectId:project,sectionKey:prdKey},
   proposal:{...r.SpecChangeProposal![0],links:r.SpecChangeLink}} as unknown as Parameters<typeof legacyApprovalPin>[0];
  const legacy=legacyApprovalPin(approved);
  expect(legacy?.proposalId).toBe(proposal);
  const inputs=(rows:SyntheticRows)=>(rows.LiveDocComment![1]!.lineageJson as any).__lineage;
  inputs(r).refs.find((ref:any)=>ref.kind==='revision').hash=legacy!.hash;
  const mapped=planFor(data).records;
  const received=mapped.LiveDocSectionRevision!.find(item=>item.id===acceptedRevision)!;
  expect(received.lineageJson).not.toHaveProperty('__revision');
  expect(inputs(mapped).refs.find((ref:any)=>ref.kind==='revision').hash)
   .toBe(revisionRef(received as unknown as Parameters<typeof revisionRef>[0]).hash);
  expect(await visibleComments(historyDb(mapped,target),target,target,mapped.LiveDocComment as any)).toHaveLength(2);
  for(const reason of ['missing sibling','stale sibling','other group','changed previous','different signer','changed label']){
   const bad=structuredClone(data), rows=bad.records;
   const seal=inputs(rows), item=rows.LiveDocSectionRevision!.find(row=>row.id===acceptedRevision)!;
   const sibling=seal.refs.find((pin:any)=>pin.kind==='change_proposal');
   if(reason==='missing sibling'||reason==='other group')seal.refs=seal.refs.filter((pin:any)=>pin!==sibling);
   if(reason==='other group'){
    const unrelated=structuredClone(inputs(r));
    unrelated.refs=unrelated.refs.filter((pin:any)=>pin.kind!=='revision');
    rows.LiveDocComment![0]!.lineageJson={__lineage:unrelated};
   }
   if(reason==='stale sibling')sibling.hash=hash;
   if(reason==='changed previous')item.previousContent='Unreviewed text';
   if(reason==='different signer')item.actorUserId=null;
   if(reason==='changed label')item.changeSummary='New attribution';
   expect(()=>planFor(bad),reason).toThrow(/non-portable/);
  }
 });

 async function manualEdit(){
  const data=approvalFixture(),r=data.records,db=historyDb(r,project);
  Object.assign(r.SpecChangeProposal![0]!,{decisionRecordId:null,externalEvidenceRefsJson:[],
   newUnderstandingJson:{documentSectionId:secondSection,text:'Reviewed replacement'}});
  const pins=await sealShared(db,project,actor,[{kind:'document_passage',id:secondSection}]);
  expect(pins.refs.filter(ref=>ref.id===secondSection).map(ref=>ref.kind).sort())
   .toEqual(['document_passage','document_section']);
  const row=bindRevision({
   id:manualRevision,projectId:project,sectionKey:prdKey,actorUserId:actor,proposalId:proposal,draftId:null,
   artifactVersionId:null,documentSectionId:secondSection,sourceDocumentId:secondDocument,sourceDocumentVersionId:secondVersion,
   anchorId:'requirements',createdAt:date,eventType:'proposal_accepted',eventKey:'live-doc-proposal-accepted:'+proposal,
   previousContent:'Synthetic requirements',nextContent:'Reviewed replacement',changeSummary:'Accepted proposal for Requirements',
   lineageJson:{__lineage:pins}
  });
  r.LiveDocSectionRevision=[row];
  return {data,db,row};
 }

 it.each([{id:recordId(76)},{createdAt:'2030-01-01T00:00:00.001Z'}])(
  'denies a changed v3 revision identity on direct read and transfer %#',async mutation=>{
   const {data,db,row}=await manualEdit();
   const original={id:row.id,createdAt:row.createdAt};
   const history=()=>liveDocs(db).getSectionHistory(project,prdKey,actor);
   expect((await history()).section.currentContent).toBe(row.nextContent);
   Object.assign(row,mutation);
   expect.soft((await history()).revisions).toEqual([]);
   expect.soft((await history()).section.currentContent).toBe('Synthetic requirements');
   expect.soft(()=>planFor(data)).toThrow(/non-portable/);
   expect.soft(portableProjectRows(data.records,data.source,{withheld:new Set()}).records.LiveDocSectionRevision).toEqual([]);
   Object.assign(row,original);
   expect((await history()).section.currentContent).toBe(row.nextContent);
  });

 it('keeps two new revisions written in the same millisecond distinct',async()=>{
  const {row}=await manualEdit();
  const {id:_id,createdAt:_created,...input}=row;
  const first=bindRevision({...input,createdAt:new Date(date)});
  const second=bindRevision({...input,createdAt:new Date(date)});
  expect(first.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(second.id).not.toBe(first.id);
  expect(first.lineageJson.__revision).toMatch(/^v3:[a-f0-9]{64}$/);
  expect(first.lineageJson.__revision).not.toBe(second.lineageJson.__revision);
  const check=(item:unknown)=>validRevisionBody(item as Parameters<typeof validRevisionBody>[0]);
  expect(check(first)).toBe(true);
  expect(check({...second,lineageJson:first.lineageJson})).toBe(false);
  expect(check({...first,lineageJson:{...first.lineageJson,__revision:String(first.lineageJson.__revision).slice(3)}})).toBe(false);
 });

 it('retains v2 verification without claiming a v3 identity witness when remapping a prior transfer',async()=>{
  const {data,db,row}=await manualEdit();
  const v2=({id:_id,createdAt:_at,lineageJson,...body}:Record<string,unknown>)=>
   lineageDigest({v:2,seal:(lineageJson as any).__lineage,body});
  (row.lineageJson as any).__revision=v2(row);
  const history=await liveDocs(db).getSectionHistory(project,prdKey,actor);
  expect(history.section.currentContent).toBe(row.nextContent);
  const mapped=planFor(data).records;
  const imported=mapped.LiveDocSectionRevision![0]!;
  expect((imported.lineageJson as any).__revision).toBe(v2(imported));
  expect((imported.lineageJson as any).__revision).not.toBe((row.lineageJson as any).__revision);
  expect((await liveDocs(historyDb(mapped,target)).getSectionHistory(target,prdKey,target)).section.currentContent).toBe(row.nextContent);
  row.previousContent='Different wording';
  expect((await liveDocs(db).getSectionHistory(project,prdKey,actor)).revisions).toEqual([]);
  expect(()=>planFor(data)).toThrow(/non-portable/);
 });

 it('does not trust a manual replacement after removal of the body receipt, even as a root',async()=>{
  const {data,db,row}=await manualEdit();
  const history=()=>liveDocs(db).getSectionHistory(project,prdKey,actor);
  expect((await history()).section.currentContent).toBe('Reviewed replacement');
  expect(()=>planFor(data)).not.toThrow();
  Object.assign(row,{previousContent:'Invented previous wording',changeSummary:'Invented attribution'});
  expect((await history()).revisions).toEqual([]);
  expect(()=>planFor(data)).toThrow(/non-portable/);
  delete (row.lineageJson as any).__revision;
  expect.soft(validRevisionBody(row as unknown as Parameters<typeof validRevisionBody>[0])).toBe(false);
  expect.soft((await history()).revisions).toEqual([]);
  expect.soft((await history()).section.currentContent).toBe('Synthetic requirements');
  expect.soft(()=>planFor(data)).toThrow(/non-portable/);
  expect.soft(portableProjectRows(data.records,data.source,{withheld:new Set()}).records.LiveDocSectionRevision).toEqual([]);
  await expect(sealShared(db,project,actor,[{kind:'revision',id:manualRevision}])).rejects.toMatchObject({code:'source_access_changed'});
 });

 it.each(['draft_created','proposal_created','proposal_accepted','proposal_rejected'])(
  'withholds %s history with a stripped receipt when the row has no consumers',async event=>{
   const {data,db}=await stageHistory(event==='proposal_rejected'?'rejected':'accepted');
   const rows=data.records;
   rows.LiveDocComment=[];
   const row=rows.LiveDocSectionRevision!.find(item=>item.eventType===event)!;
   const history=async()=>(await liveDocs(db).getSectionHistory(project,prdKey,actor)).revisions;
   expect((await history()).some(item=>item.revisionId===row.id)).toBe(true);
   expect(()=>planFor(data)).not.toThrow();
   delete (row.lineageJson as any).__revision;
   expect.soft(()=>planFor(data)).toThrow(/non-portable/);
   Object.assign(row,{previousContent:'Invented previous wording',changeSummary:'Invented attribution'});
   expect.soft((await history()).some(item=>item.revisionId===row.id)).toBe(false);
   expect.soft(()=>planFor(data)).toThrow(/non-portable/);
   const exported=portableProjectRows(rows,data.source,{withheld:new Set()});
   expect.soft(exported.records.LiveDocSectionRevision!.some(item=>item.id===row.id)).toBe(false);
   expect(exported.records.SpecChangeProposal).toHaveLength(1);
  });

 it('keeps an independent draft while withholding its unsealed historical snapshot',async()=>{
  const {data,db}=await stageHistory(),rows=data.records;
  const row=rows.LiveDocSectionRevision!.find(item=>item.eventType==='draft_created')!;
  row.lineageJson=null;
  row.proposalId=null;
  row.nextContent='Unreviewed replacement';
  expect.soft(()=>planFor(data)).toThrow(/non-portable/);
  const exported=portableProjectRows(rows,data.source,{withheld:new Set()});
  expect(exported.records.LiveDocSectionDraft).toHaveLength(1);
  expect.soft(exported.records.LiveDocSectionRevision!.some(item=>item.id===row.id)).toBe(false);
  expect.soft((await liveDocs(db).getSectionHistory(project,prdKey,actor)).revisions.some(r=>r.revisionId===row.id)).toBe(false);
 });

 it('does not let a foreign group or a newly computed row hash supply a missing legacy witness',async()=>{
  const {data,db,acceptedRevision}=await stageHistory(),rows=data.records;
  const row=rows.LiveDocSectionRevision!.find(item=>item.id===acceptedRevision)!;
  delete (row.lineageJson as any).__revision;
  const legacy=legacyApprovalPin({...row,draft:{projectId:project,sectionKey:prdKey},
   proposal:{...rows.SpecChangeProposal![0],links:rows.SpecChangeLink}} as unknown as Parameters<typeof legacyApprovalPin>[0])!;
  const ref=revisionRef(row as unknown as Parameters<typeof revisionRef>[0]);
  const group=(rows.LiveDocComment![1]!.lineageJson as any).__lineage.refs;
  const sibling=group.find((pin:any)=>pin.kind==='change_proposal');
  const original={...ref,hash:legacy.hash};
  expect.soft(await authorizeLineage(db,project,actor,[[original,sibling],[ref],[{kind:'revision',id:acceptedRevision}],
   [ref,{...sibling,hash:'changed'}],[ref,sibling],[original]])).toEqual([true,false,false,false,true,false]);
  group.find((pin:any)=>pin.kind==='revision').hash=legacy.hash;
  const withheld=new Set([recordId(38)]);
  const exported=portableProjectRows(rows,data.source,{withheld});
  expect.soft(exported.records.LiveDocSectionRevision!.some(item=>item.id===acceptedRevision)).toBe(false);
  expect.soft(exported.records.SpecChangeProposal).toHaveLength(1);
  expect.soft((await liveDocs(db).getSectionHistory(project,prdKey,actor)).revisions.some(r=>r.revisionId===acceptedRevision)).toBe(false);
 });

 it('keeps a manual replacement bound to both the section and the exact passage with the same UUID',async()=>{
  const {data,db,row}=await manualEdit(),r=data.records;
  const witness=[{kind:'revision',id:manualRevision}];
  const consumer=await sealShared(db,project,actor,witness);
  r.LiveDocComment=[{id:recordId(81),projectId:project,sectionKey:prdKey,draftId:null,authorUserId:actor,
   commentType:'review',sourceLabel:null,bodyText:'Approved',createdAt:date,updatedAt:date,lineageJson:{__lineage:consumer}}];
  const mapped=planFor(data).records;
  const imported=mapped.LiveDocSectionRevision![0] as unknown as Parameters<typeof validRevisionBody>[0];
  expect(validRevisionBody(imported)).toBe(true);
  expect(imported.lineageJson).toHaveProperty('__revision');
  expect(imported.lineageJson).not.toEqual(row.lineageJson);
  const destination=historyDb(mapped,target);
  expect((await liveDocs(destination).getSectionHistory(target,prdKey,target)).section.currentContent).toBe('Reviewed replacement');
  expect(mapped.LiveDocComment![0]!.lineageJson).toEqual({__lineage:await sealShared(destination,target,target,witness)});
  for(const variation of ['text','anchor','dropped passage','missing section','duplicated passage','stale digest']){
   const bad=structuredClone(data), inputs=(bad.records.LiveDocComment![0]!.lineageJson as any).__lineage;
   const passage=inputs.refs.find((pin:any)=>pin.kind==='document_passage');
   if(variation==='text')bad.records.DocumentSection![1]!.normalizedText='Other source';
   if(variation==='anchor')bad.records.DocumentSection![1]!.anchorId='other';
   if(variation==='dropped passage')inputs.refs=inputs.refs.filter((pin:any)=>pin!==passage);
   if(variation==='missing section')inputs.refs=inputs.refs.filter((pin:any)=>pin.kind!=='document_section');
   if(variation==='duplicated passage')inputs.refs.push({...passage});
   if(variation==='stale digest')passage.hash=hash;
   expect(()=>planFor(bad),variation).toThrow(/non-portable/);
  }
 });

 it('retains a rejected edit as history without making it the approved section',async()=>{
  const {data}=await stageHistory('rejected');
  const db=historyDb(planFor(data).records,target);
  const history=await liveDocs(db).getSectionHistory(target,prdKey,target);
  expect(history.section.currentContent).toBe('Synthetic requirements');
  expect(history.revisions).toContainEqual(expect.objectContaining({eventType:'proposal_rejected',nextContent:'Approved edit'}));
 });
 it('withholds old comment and previous edit text after the same draft moves to different evidence',async()=>{
  const {source,db,acceptedRevision}=await stagedExport(),r=source.records;
  const current=r.LiveDocSectionDraft![0]!.lineageJson as any;
  const prior=await sealShared(db,project,actor,[...current.__lineage.refs,{kind:'document_section',id:section}]);
  const previous={__lineage:prior};
  r.LiveDocSectionDraft![0]!.lineageJson=previous;
  r.LiveDocComment!.push({...r.LiveDocComment![0]!,id:recordId(39),lineageJson:previous,bodyText:'Revoked old comment'});
  expect(await visibleComments(db,project,actor,r.LiveDocComment as any)).toHaveLength(3);
  r.LiveDocSectionDraft![0]!.lineageJson=current;
  r.LiveDocSectionRevision!.push({...r.LiveDocSectionRevision![0]!,id:recordId(40),eventType:'draft_updated',
   previousContent:'Revoked previous edit',lineageJson:previous});
  // Current draft, its proposal and section are all still valid. An older
  // version of that draft relied on a separate, now reparsed source.
  r.DocumentVersion![0]!.parseRevision=2;
  expect(await visibleComments(db,project,actor,r.LiveDocComment as any)).toHaveLength(2);
  const archive=await source.service.exportProject(project,login,passphrase);
  const {transfer}=openProjectTransfer(archive,passphrase);
  expect(transfer.withheld).toMatchObject({LiveDocComment:1,LiveDocSectionRevision:1});
  expect(JSON.stringify(transfer)).not.toContain('Revoked');
  expect(transfer.records.LiveDocSectionDraft).toHaveLength(1);
  expect(transfer.records.LiveDocSectionRevision!.map(row=>row.id)).toContain(acceptedRevision);
  expect(transfer.records.LiveDocComment).toHaveLength(2);
 });
 it('keeps independently sealed history after the mutable draft gains a restricted input',async()=>{
  const {source,pins,acceptedRevision}=await stagedExport(),r=source.records;
  const restricted={kind:'message',id:recordId(44),hash};
  const current=(r.LiveDocSectionDraft![0]!.lineageJson as any).__lineage;
  r.LiveDocSectionDraft![0]!.lineageJson={__lineage:{v:1,refs:[...current.refs,restricted]}};
  // A linked comment still requires that draft. An independent comment on
  // the approval can survive only if its typed revision seal is refreshed.
  r.LiveDocComment![1]!.draftId=null;
  r.LiveDocComment!.push({...structuredClone(r.LiveDocComment![1]!),id:recordId(42)});
  (r.LiveDocComment![2]!.lineageJson as any).__lineage.refs.find((ref:any)=>ref.kind==='revision').hash=hash;
  const archive=await source.service.exportProject(project,login,passphrase);
  const {transfer}=openProjectTransfer(archive,passphrase);
  expect(transfer.withheld).toEqual({LiveDocSectionDraft:1,LiveDocComment:2});
  const preview=await source.service.previewImport(archive,passphrase,target,{userId:target,orgId:target});
  expect(preview.counts).toMatchObject({LiveDocSectionDraft:0,LiveDocComment:1,LiveDocSectionRevision:3});
  expect(transfer.records.LiveDocSectionDraft).toEqual([]);
  expect(transfer.records.LiveDocSectionRevision).toHaveLength(3);
  expect(transfer.records.LiveDocSectionRevision!.every(row=>row.draftId===null)).toBe(true);
  const db=historyDb(transfer.records,project);
  const expected=await sealShared(db,project,actor,[{kind:'revision',id:acceptedRevision},{kind:'decision_record',id:decision}]);
  expect(expected).not.toEqual(pins);
  expect(expected.refs.map(ref=>ref.id)).toEqual(pins.refs.map(ref=>ref.id));
  expect(transfer.records.LiveDocComment).toMatchObject([{id:recordId(38),lineageJson:{__lineage:expected}}]);
  const dest=historyDb(planFor(transfer).records,target);
  expect((await liveDocs(dest).getSectionHistory(target,prdKey,target)).section.currentContent).toBe('Approved edit');
 });
 it('detaches only a superseded publication pointer, never an actual Live Doc source or citation',async()=>{
  const data=graphFixture(),r=data.records;
  const earlier=recordId(51),current=recordId(52);
  const inputs=await sealShared(historyDb(r,project),project,actor,[{kind:'artifact',id:artifact}]);
  const oldPayload={sections:[{sectionKey:'overview',content:'Private previous version'}],
   __lineage:{v:1,refs:[{kind:'message',id:recordId(54),hash}]}};
  const newPayload={sections:[{sectionKey:'overview',content:'Fresh section'}],generatedFromProductBrainId:artifact,__lineage:inputs};
  r.ArtifactVersion!.push({...r.ArtifactVersion![0]!,id:earlier,artifactType:'live_doc',status:'superseded',payloadJson:oldPayload},
   {...r.ArtifactVersion![0]!,id:current,artifactType:'live_doc',versionNumber:2,parentVersionId:earlier,payloadJson:newPayload});
  const snapshot=(rows:SyntheticRows)=>portableProjectRows(rows,data.source,{withheld:new Set()});
  const portable=snapshot(structuredClone(r));
  expect(portable.withheld).toEqual({ArtifactVersion:1});
  const retained=portable.records.ArtifactVersion!.find(row=>row.id===current)!;
  expect(retained).toMatchObject({parentVersionId:null,payloadJson:newPayload});
  expect(JSON.stringify(portable.records)).not.toContain('Private previous version');
  expect(()=>planFor({...data,records:portable.records})).not.toThrow();
  retained.parentVersionId=earlier;
  expect(()=>planFor({...data,records:portable.records})).toThrow(/Dangling/);
  for(const failure of ['parent-pin','citation','foreign-parent','missing-product-brain','missing-pin','wrong-type']){
   const copy=structuredClone(r),rows=copy.ArtifactVersion!;
   const payload=rows[3]!.payloadJson as typeof newPayload;
   if(failure==='parent-pin')payload.__lineage.refs.push({kind:'artifact',id:earlier,hash:lineageDigest(oldPayload)});
   if(failure==='citation')rows[3]!.sourceRefsJson=[{refType:'artifact',refId:earlier}];
   if(failure==='foreign-parent')rows[2]!.projectId=target;
   if(failure==='missing-product-brain')Reflect.deleteProperty(payload,'generatedFromProductBrainId');
   if(failure==='missing-pin')payload.__lineage.refs=payload.__lineage.refs.filter(ref=>ref.id!==artifact);
   if(failure==='wrong-type')rows[2]!.artifactType='product_brain';
   expect(snapshot(copy).records.ArtifactVersion!.map(row=>row.id),failure).not.toContain(current);
  }
 });
 it('requires the specific generated Live Doc artifact, section and all pinned sources',async()=>{
  const data=graphFixture(),r=data.records;
  const liveId=recordId(45),sectionKey='requirements.api';
  const db=historyDb(r,project);
  const inputs=await sealShared(db,project,actor,[{kind:'artifact',id:artifact}]);
  r.ArtifactVersion!.push({...r.ArtifactVersion![0]!,id:liveId,artifactType:'live_doc',
   payloadJson:{sections:[{sectionKey,content:'Generated section'}],generatedFromProductBrainId:artifact,__lineage:inputs}});
  const lineageJson={__lineage:await sealShared(db,project,actor,[{kind:'artifact',id:liveId}])};
  const binding={sectionKey,sourceDocumentId:null,sourceDocumentVersionId:null,documentSectionId:null,
   anchorId:null,artifactVersionId:liveId,lineageJson};
  Object.assign(r.LiveDocSectionDraft![0]!,binding);
  r.LiveDocSectionRevision![0]=bindRevision({
   ...binding,id:revision,projectId:project,eventType:'published_refresh',draftId:null,proposalId:null,actorUserId:actor,
   previousContent:null,nextContent:'Generated section',changeSummary:'Published current truth for Requirements',
   eventKey:'live-doc-published:'+liveId+':'+sectionKey,createdAt:date
  });
  const stripped=structuredClone(data);
  delete (stripped.records.LiveDocSectionRevision![0]!.lineageJson as any).__revision;
  expect(()=>planFor(stripped)).toThrow(/non-portable/);
  r.LiveDocComment=[{id:recordId(46),projectId:project,sectionKey,draftId:draft,commentType:'review',
   bodyText:'Generated review',authorUserId:actor,sourceLabel:null,lineageJson,createdAt:date,updatedAt:date}];
  expect(()=>planFor(data)).not.toThrow();
  for(const name of ['LiveDocSectionDraft','LiveDocSectionRevision','LiveDocComment']){
   const missing=structuredClone(data);
   missing.records[name]![0]!.lineageJson=null;
   expect(()=>planFor(missing)).toThrow(/non-portable/);
   const wrong=structuredClone(data);
   wrong.records[name]![0]!.sectionKey='other.section';
   expect(()=>planFor(wrong)).toThrow(/non-portable/);
  }
  r.ArtifactVersion![2]!.status='superseded';
  expect(()=>planFor(data)).toThrow(/non-portable/);
 });
 it('rejects an earlier proposal fingerprint that omitted the approved content',async()=>{
  const {data}=await stageHistory(),rows=data.records;
  const {id,updatedAt,sourceMessageCount,lineageJson}=rows.SpecChangeProposal![0]!;
  const links=rows.SpecChangeLink!.map(({linkType,linkRefId,projectId})=>({linkType,linkRefId,projectId}));
  const earlier=lineageDigest({id,updatedAt,sourceMessageCount,lineageJson,links});
  const refs=(rows.LiveDocComment![1]!.lineageJson as any).__lineage.refs;
  const proposalPin=refs.find((ref:any)=>ref.kind==='change_proposal');
  expect(proposalPin.hash).not.toBe(earlier);
  proposalPin.hash=earlier;
  expect(()=>planFor(data)).toThrow(/non-portable/);
 });
 it('rejects missing or incomplete seals, stale revision pins and inconsistent PRD bindings',async()=>{
  const {data}=await stageHistory();
  for(const model of ['LiveDocComment','LiveDocSectionDraft','LiveDocSectionRevision']){
   const changed=structuredClone(data);
   delete changed.records[model]![0]!.lineageJson;
   expect(()=>planFor(changed)).toThrow(/non-portable/);
   const incomplete=structuredClone(data);
   const seal=(incomplete.records[model]![0]!.lineageJson as any).__lineage;
   seal.refs=seal.refs.filter((ref:any)=>ref.id!==secondSection);
   expect(()=>planFor(incomplete)).toThrow(/non-portable/);
  }
  const stale=structuredClone(data);
  (stale.records.LiveDocComment![1]!.lineageJson as any).__lineage.refs.find((ref:any)=>ref.kind==='revision').hash=hash;
  expect(()=>planFor(stale)).toThrow(/non-portable/);
  const mismatch=structuredClone(data);
  mismatch.records.LiveDocSectionRevision![0]!.anchorId='wrong-anchor';
  expect(()=>planFor(mismatch)).toThrow(/non-portable/);
  const legacy=graphFixture();
  legacy.records.LiveDocSectionRevision![0]!.eventType='draft_updated';
  expect(()=>planFor(legacy)).toThrow(/non-portable/);
 });
 it('withholds bound sources and all consumers before reads but keeps the separate authorized decision',async()=>{
  const x=setup(),data=approvalFixture();
  Object.assign(x.records,data.records);
  x.records.DocumentVersion![0]!.fileKey=sourceKey(version);
  x.records.DocumentVersion!.splice(2,1);
  x.records.DocumentVersion![1]!.sourceLabel=null;
  x.bindings.add(secondVersion);
  const archive=await x.service.exportProject(project,login,passphrase);
  const {transfer}=openProjectTransfer(archive,passphrase);
  expect(x.storage.getObject).toHaveBeenCalledTimes(1);
  expect(x.storage.getObject).toHaveBeenCalledWith(sourceKey(version));
  expect(transfer.records.Document!.map(r=>r.id)).toEqual([document]);
  expect(transfer.records.DecisionRecord![0]).toMatchObject({id:decision,statement:acceptedDecision().statement,sourceSummary:null});
  expect(transfer.records.ArtifactVersion).toEqual([]);
  expect(transfer.records.SpecChangeProposal).toEqual([]);
  expect(transfer.records.SpecChangeLink).toEqual([]);
  expect(transfer.withheld).toMatchObject({Document:1,DocumentVersion:1,ArtifactVersion:2,SpecChangeProposal:1});
  expect(JSON.stringify(transfer)).not.toContain('Private communications excerpt');
  const preview=await x.service.previewImport(archive,passphrase,target,{userId:target,orgId:target});
  expect(preview.exclusions).toContainEqual(expect.stringMatching(/2 ArtifactVersion records withheld/));
 });
 it('denies manager, session, source and metadata changes while acquiring bytes',async()=>{
  for(const change of ['role','session','binding','archived','metadata']){
   const x=setup();
   x.storage.getObject.mockImplementationOnce(async()=>{
    if(change==='role')x.prisma.projectMember.findFirst.mockResolvedValue(null);
    if(change==='session')x.prisma.refreshToken.findFirst.mockResolvedValue(null);
    if(change==='binding')x.bindings.add(document);
    if(change==='archived')x.records.Document![0]!.archivedAt=date;
    if(change==='metadata')x.records.Document![0]!.title='Changed';
    return bytes;
   });
   await expect(x.service.exportProject(project,{...login,sessionId:target},passphrase)).rejects.toThrow(/authority|portable|changed/);
   expect(x.storage.putObject).not.toHaveBeenCalled();
  }
 });
 it.each(['stable','second session','second manager','archive','membership','withdrawn','new bind','expired'] as const)(
  'authorizes the final export release only for the exact reviewed authority and snapshot (%s)',async scenario=>{
   const x=setup(),actorA={...login,sessionId:target};
   const {archive,release}=await x.service.prepareExport(project,actorA,passphrase);
   expect(release.archiveSha256).toBe(createHash('sha256').update(archive).digest('hex'));
   const actorB={...actorA};
   if(scenario==='second session')actorB.sessionId=secondVersion;
   if(scenario==='second manager')actorB.userId=secondDocument;
   if(scenario==='archive')release.archiveSha256='c'.repeat(64);
   if(scenario==='membership')x.prisma.projectMember.findFirst.mockResolvedValue({project:{name:'Synthetic'},id:secondDocument});
   if(scenario==='withdrawn')x.records.Document![0]!.archivedAt=date;
   if(scenario==='new bind')x.bindings.add(version);
   const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now+(scenario==='expired'?300001:0));
   try{
    const attempt=x.service.verifyExport(project,actorB,release);
    if(scenario==='stable')await expect(attempt).resolves.toEqual({verified:true,digest:release.digest});
    else await expect(attempt).rejects.toThrow(/authority|changed|portable/);
   }finally{clock.mockRestore();}
  });
 it.each(['missing','replaced','withdrawn during read'] as const)(
  'requires a live matching original at final save even when the snapshot initially matches (%s)',async change=>{
   const x=setup(),{release}=await x.service.prepareExport(project,login,passphrase);
   x.storage.getObject.mockImplementationOnce(async()=>{
    if(change==='missing')throw new Error('Source missing');
    if(change==='replaced')return Buffer.alloc(bytes.length);
    x.records.Document![0]!.archivedAt=date;
    return bytes;
   });
   await expect(x.service.verifyExport(project,login,release)).rejects.toThrow(/missing|bytes|changed|portable/);
   expect(x.storage.getObject.mock.calls).toEqual([[sourceKey(version)],[sourceKey(version)]]);
  });
 it.each(['bytes','identity'] as const)('aborts a staged transfer if its %s changes during the final audit',async fault=>{
  const x=setup();
  x.prisma.auditEvent.create.mockImplementationOnce(async()=>{
   if(fault==='bytes')x.storage.getObject.mockResolvedValue(Buffer.alloc(bytes.length));
   else x.storage.isObjectCurrent.mockResolvedValue(false);
  });
  await expect(x.service.importProject(input())).rejects.toThrow(/cleanup incomplete/);
  expect(x.storage.getObject).toHaveBeenCalledTimes(2);
  expect(x.storage.deleted).not.toHaveBeenCalled();expect(x.storage.deleteObject).not.toHaveBeenCalled();
 });
 it.each(['unversioned','replacement'] as const)('preserves %s objects when safe cleanup cannot be proved',async cause=>{
  const x=setup();
  x.prisma.document.count.mockResolvedValueOnce(1);
  if(cause==='unversioned')x.storage.putObject.mockImplementationOnce(async({key,body})=>({key,size:body.length}));
  else x.storage.deleteObjectIfCurrent.mockResolvedValueOnce(false);
  await expect(x.service.importProject(input())).rejects.toThrow(/cleanup incomplete/);
  expect(x.storage.deleted).not.toHaveBeenCalled();expect(x.storage.deleteObject).not.toHaveBeenCalled();
  expect(x.storage.deleteObjectIfCurrent).toHaveBeenCalledTimes(cause==='replacement'?1:0);
 });
 it('rejects cross-project storage keys before reading any object',async()=>{
  for(const key of [sourceKey(version).replace(project,target),'transfers/'+target+'/'+actor+'/'+hash,project+'/documents/../'+hash+'.txt']){
   const x=setup();
   x.records.DocumentVersion![0]!.fileKey=key;
   await expect(x.service.exportProject(project,login,passphrase)).rejects.toThrow(/namespace/);
   expect(x.storage.getObject).not.toHaveBeenCalled();
  }
 });
 it('checks every version even when two stored keys claim the same digest',async()=>{
  const x=setup();
  Object.assign(x.records,sourceFixture().records);
  x.records.DocumentVersion![0]!.fileKey=sourceKey(version);
  x.records.DocumentVersion![1]!.fileKey=sourceKey(secondVersion);
  x.storage.getObject.mockResolvedValueOnce(bytes).mockResolvedValueOnce(Buffer.alloc(bytes.length));
  await expect(x.service.exportProject(project,login,passphrase)).rejects.toThrow(/bytes changed/);
  expect(x.storage.getObject).toHaveBeenCalledTimes(2);
 });
 it('rejects a forged private dependency in an encrypted external archive before staging',async()=>{
  const x=setup(),data=approvalFixture();
  data.records.SpecChangeLink![0]!.linkType='thread';
  const archive=encryptBackup(Buffer.from(JSON.stringify(data)),passphrase);
  await expect(x.service.previewImport(archive,passphrase,target,{userId:target,orgId:target})).rejects.toThrow(/lineage/);
  await expect(x.service.importProject({...input(),archive})).rejects.toThrow(/lineage/);
  expect(x.storage.putObject).not.toHaveBeenCalled();
  expect(x.prisma.$transaction).not.toHaveBeenCalled();
 });
 it('checks signed access expiry on preview, export, import and after staging',async()=>{
  const x=setup(),data=input();
  const expired={...data.actor,accessExpiresAt:Math.floor(Date.now()/1000)-1};
  await withAuthenticatedRequest(expired,async()=>{
   await expect(x.service.previewImport(data.archive,passphrase,target,data.actor)).rejects.toThrow(/authority/);
   await expect(x.service.exportProject(target,data.actor,passphrase)).rejects.toThrow(/authority/);
   await expect(x.service.importProject(data)).rejects.toThrow(/authority/);
  });
  expect(x.storage.putObject).not.toHaveBeenCalled();
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
   x.storage.getObject.mockImplementationOnce(async()=>{clock.mockReturnValue(now+5000);return bytes;});
   await withAuthenticatedRequest({...data.actor,accessExpiresAt:(now+1000)/1000},async()=>{
    await expect(x.service.importProject(data)).rejects.toThrow(/authority/);
   });
   expect(x.storage.deleted).toHaveBeenCalledWith(x.storage.putObject.mock.calls[0]![0].key);
   expect(x.prisma.auditEvent.create).not.toHaveBeenCalled();
  }finally{clock.mockRestore();}
 });
 it.each([false,true])('refuses changed mappings on replay after staging=%s',async(staged)=>{
  const x=setup(),data=input();
  x.prisma.projectMember.findMany.mockResolvedValue([{userId:target},{userId:secondDocument}]);
  if(staged)x.prisma.auditEvent.findFirst.mockResolvedValueOnce(null);
  x.prisma.auditEvent.findFirst.mockResolvedValue({payloadJson:{identityMap:{[actor]:secondDocument}}});
  await expect(x.service.importProject(data)).rejects.toThrow(/different or unverifiable identity mapping/);
  expect(x.storage.putObject).toHaveBeenCalledTimes(staged?1:0);
  expect(x.storage.deleted).toHaveBeenCalledTimes(staged?1:0);
  expect(x.storage.deleteObject).not.toHaveBeenCalled();
  expect(x.prisma.document.create).not.toHaveBeenCalled();
  expect(x.prisma.auditEvent.create).not.toHaveBeenCalled();
 });
 it('requires exact storage receipts and byte readback before any database mutation',async()=>{
  for(const failure of ['key','size','bytes']){
   const x=setup();
   if(failure==='bytes')x.storage.getObject.mockResolvedValue(Buffer.alloc(bytes.length));
   else x.storage.putObject.mockImplementationOnce(async({key})=>({key:failure==='key'?'foreign':key,size:failure==='size'?0:bytes.length}));
   await expect(x.service.importProject(input())).rejects.toThrow(/Staged source bytes/);
   expect(x.prisma.$transaction).not.toHaveBeenCalled();
   expect(x.storage.deleteObject).not.toHaveBeenCalled();
   expect(x.storage.deleted).not.toHaveBeenCalled();
  }
 });
 it.each(["stable", "changed on recheck", "absent"] as const)(
  "reconciles a transient staging read failure only for twice-confirmed attempt bytes (%s)", async outcome=>{
   const x=setup();
   x.storage.getObject.mockRejectedValueOnce(new Error("Temporary staging interruption"));
   if(outcome==="absent") x.storage.getObject.mockRejectedValue(new Error("Unavailable"));
   else {
    x.storage.getObject.mockResolvedValueOnce(bytes);
    x.storage.getObject.mockResolvedValueOnce(outcome==="stable"?bytes:Buffer.alloc(bytes.length));
   }
   await expect(x.service.importProject(input())).rejects.toThrow(outcome==="stable"?/staging interruption/:/cleanup incomplete/);
   const key=x.storage.putObject.mock.calls[0]![0].key;
   expect(x.storage.getObject.mock.calls.map(([id])=>id)).toEqual(Array(outcome==="absent"?2:3).fill(key));
   if(outcome==="stable")expect(x.storage.deleted.mock.calls).toEqual([[key]]);
   else expect(x.storage.deleted).not.toHaveBeenCalled();
   expect(x.storage.deleteObject).not.toHaveBeenCalled();
   expect(x.prisma.$transaction).not.toHaveBeenCalled();
  }
 );
 it.each(['write','readback','mismatch','changed first'])('cleans only verified precommit originals after a second object %s failure',async failure=>{
  const x=setup(),data=sourceFixture(),extra=Buffer.from('The second synthetic original');
  const secondHash=createHash('sha256').update(extra).digest('hex');
  Object.assign(data.records.DocumentVersion[1]!,{fileKey:'sha256/'+secondHash,checksumSha256:secondHash,fileSize:String(extra.length)});
  data.files.push({sha256:secondHash,base64:extra.toString('base64')});
  const archive=sealProjectTransfer(data,passphrase),digest=openProjectTransfer(archive,passphrase).digest;
  const staged=new Map<string,Buffer>();
  x.storage.putObject.mockImplementation(async({key,body})=>{
   if(staged.size===1&&failure==='write')throw new Error('Synthetic failed second write');
   staged.set(key,body);
   return {key,size:body.length,version:'created:'+key};
  });
  x.storage.getObject.mockImplementation(async key=>{
   if(key.endsWith(secondHash)){
    if(failure==='readback')throw new Error('Synthetic failed second read');
    if(failure==='changed first')staged.set(staged.keys().next().value!,extra);
    return bytes;
   }
   return staged.get(key)!;
  });
  x.storage.deleted.mockImplementation(async key=>{staged.delete(key);});
  await expect(x.service.importProject({...input(),archive,digest})).rejects.toThrow(/second|verified|cleanup/);
  expect(x.prisma.$transaction).not.toHaveBeenCalled();
  expect(x.storage.putObject).toHaveBeenCalledTimes(2);
  const [first,second]=x.storage.putObject.mock.calls.map(([{key}])=>key);
  expect(staged.has(first)).toBe(failure==='changed first');
  expect(x.storage.deleted).not.toHaveBeenCalledWith(second);
  expect(x.storage.deleteObject).not.toHaveBeenCalled();
  expect(staged.has(second)).toBe(failure!=='write');
 });
 it('retains verified objects if the database acknowledgement is lost after a possible commit',async()=>{
  const x=setup();
  x.prisma.$transaction.mockImplementationOnce(async(run:any)=>{
   await run(x.prisma);
   throw new Error('Synthetic lost commit acknowledgement');
  });
  await expect(x.service.importProject(input())).rejects.toThrow(/lost commit/);
  expect(x.prisma.auditEvent.create).toHaveBeenCalledOnce();
  expect(x.storage.deleteObject).not.toHaveBeenCalled();
  expect(x.storage.deleted).not.toHaveBeenCalled();
 });
 it('checks membership again after staging and commits only verified bytes under the new namespace',async()=>{
  const revoked=setup();
  revoked.storage.getObject.mockImplementationOnce(async()=>{revoked.prisma.projectMember.findFirst.mockResolvedValue(null);return bytes;});
  await expect(revoked.service.importProject(input())).rejects.toThrow(/authority/);
  expect(revoked.prisma.document.create).not.toHaveBeenCalled();
  const x=setup();
  await expect(x.service.importProject(input())).resolves.toMatchObject({replayed:false});
  const key=x.storage.putObject.mock.calls[0]![0].key;
  expect(key).toMatch(new RegExp('^transfers/'+target+'/[a-f0-9-]{36}/'+hash+'$'));
  expect(x.storage.getObject).toHaveBeenCalledWith(key);
  expect(x.prisma.documentVersion.create).toHaveBeenCalledWith({data:expect.objectContaining({fileKey:key,projectId:target,uploadedBy:target,id:version,status:"partial"})});
  expect(x.prisma.auditEvent.create).toHaveBeenCalledTimes(1);
 });
});
