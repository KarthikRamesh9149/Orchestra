import {Prisma,type PrismaClient} from '@prisma/client';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {currentAuthenticatedRequest} from '../lib/auth/request-context.js';
import {transactionClient} from '../lib/jobs/postgres-worker.js';
import {drainSparseChunkIndex} from '../lib/retrieval/sparse/ingestion.js';
import {transferIndexSql} from './project-transfer-index.js';
import {lineageDigest} from '../lib/retrieval/lineage-digest.js';
import {portableProjectRows} from './project-transfer-lineage.js';
import type {StorageDriver,StoredFile} from '../lib/storage/types.js';
import {transferFields,transferModels,type TransferModel,prepareProjectImport,sealProjectTransfer,openProjectTransfer} from './project-transfer.js';

type Row=Record<string,unknown>;
type Actor={userId:string;orgId:string;sessionId?:string;organizationMembershipId?:string};
type DB=Prisma.TransactionClient;
type Delegate={findMany(args:unknown):Promise<Row[]>;count(args:unknown):Promise<number>;create(args:unknown):Promise<unknown>};
const delegate=(db:DB,name:TransferModel)=>(db as unknown as Record<string,Delegate>)[name[0]!.toLowerCase()+name.slice(1)]!;
const metadata=new Map(Prisma.dmmf.datamodel.models.map(model=>[model.name,model]));
const serialise=(input:unknown)=>JSON.parse(JSON.stringify(input,(_key,value)=>typeof value==='bigint'?String(value):value)) as Row;
function requireUnexpiredAccess(){
 const expires=currentAuthenticatedRequest()?.accessExpiresAt;
 if(expires!==undefined&&!(expires*1000>Date.now()))throw new Error('Live access authority required');
}

// The project row serializes competing imports. In a Serializable transaction
// the snapshot may predate a lock wait, so also lock the exact rows granting
// this actor and every mapped user access. A concurrent change must abort the
// import, even if the project row itself was never updated.
async function lockImportAuthority(db:DB,projectId:string,actor:Actor,mapped:readonly string[]){
 const auth=currentAuthenticatedRequest();
 const membershipId=auth?.organizationMembershipId??actor.organizationMembershipId??null;
 const ids=[...new Set([actor.userId,...mapped])].sort();
 const grants=await db.$queryRaw<Array<{userId:string}>>`
   SELECT pm.user_id AS "userId" FROM project_members pm
    JOIN users u ON u.id=pm.user_id
    JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=${actor.orgId}::uuid
   WHERE pm.project_id=${projectId}::uuid AND pm.user_id=ANY(${ids}::uuid[])
    AND pm.is_active AND u.is_active AND m.is_active
    AND (pm.project_role='client' OR m.workspace_role_default<>'client')
    AND (pm.user_id<>${actor.userId}::uuid OR (pm.project_role='manager'
      AND (${membershipId}::uuid IS NULL OR m.id=${membershipId}::uuid)))
   ORDER BY pm.user_id FOR SHARE OF pm,u,m`;
 const active=new Set(grants.map(row=>row.userId));
 if(ids.some(id=>!active.has(id)))throw new Error('Live destination authority required');
 const sessionId=auth?.sessionId??actor.sessionId;
 if(sessionId){
  const sessions=await db.$queryRaw<Array<{id:string}>>`
   SELECT id FROM refresh_tokens WHERE session_id=${sessionId}::uuid
    AND user_id=${actor.userId}::uuid AND org_id=${actor.orgId}::uuid
    AND revoked_at IS NULL AND replaced_at IS NULL AND reuse_detected_at IS NULL
    AND expires_at>clock_timestamp() FOR SHARE`;
  if(!sessions.length)throw new Error('Live session authority required');
 }
 requireUnexpiredAccess();
}

async function manager(db:DB,projectId:string,actor:Actor,writing=false){
 requireUnexpiredAccess();
 const auth=currentAuthenticatedRequest();
 if(auth&&(auth.userId!==actor.userId||auth.orgId!==actor.orgId))throw new Error('Request identity changed');
 const sessionId=auth?.sessionId??actor.sessionId;
 if(sessionId&&!await db.refreshToken.findFirst({where:{sessionId,userId:actor.userId,orgId:actor.orgId,revokedAt:null,reuseDetectedAt:null,replacedAt:null,expiresAt:{gt:new Date()}},select:{id:true}}))throw new Error('Live session authority required');
 const member=await db.projectMember.findFirst({where:{projectId,userId:actor.userId,isActive:true,projectRole:'manager',user:{isActive:true},project:{orgId:actor.orgId,status:writing?'active':{not:'archived'},organization:{memberships:{some:{id:auth?.organizationMembershipId??actor.organizationMembershipId,userId:actor.userId,isActive:true,workspaceRoleDefault:{not:'client'}}}}}},include:{project:true}});
 if(!member)throw new Error('Live project manager and truth-approval authority required');
 requireUnexpiredAccess();
 return member;
}

type ExportReceipt={digest:string;archiveSha256:string;exportedAt:string};
function exportAuthority(actor:Actor,member:Awaited<ReturnType<typeof manager>>){
 const auth=currentAuthenticatedRequest();
 return lineageDigest({userId:actor.userId,orgId:actor.orgId,projectMember:member.id,
  organizationMembership:auth?.organizationMembershipId??actor.organizationMembershipId,
  session:auth?.sessionId??actor.sessionId,expires:auth?.accessExpiresAt});
}

// Mapping historical authors must not convert a stale internal assignment
// into effective membership. An actual project client can still be mapped.
function eligibleIdentities(projectId:string,organizationId:string):Prisma.ProjectMemberWhereInput{
 const membership={organizationId,isActive:true};
 return {projectId,isActive:true,user:{isActive:true},OR:[
  {projectRole:'client',user:{organizationMemberships:{some:membership}}},
  {user:{organizationMemberships:{some:{...membership,workspaceRoleDefault:{not:'client'}}}}}
 ]};
}

function requireSameMapping(payload:unknown,expected:Record<string,string>){
 const parsed=z.object({identityMap:z.record(z.string().guid(),z.string().guid())}).safeParse(payload);
 if(!parsed.success||lineageDigest(parsed.data.identityMap)!==lineageDigest(expected))
  throw new Error('This archive was already imported with a different or unverifiable identity mapping');
}

// Record evidence of this installation's verified lexical import. It did not
// run the source's ingestion jobs and cannot assume a compatible vector model.
async function verifyImportedIndexes(db:DB,projectId:string,digest:string,attempt:string,expected:number){
 if(!expected)return undefined;
 // The archive is capped at 10,000 chunks and 64 MiB of exported records.
 // Use the existing bounded batches on the same transaction and timeout.
 await drainSparseChunkIndex(transactionClient(db),{projectId,maxBatches:256});
 const rows=await db.$queryRaw<Array<{id:string;index_digest:string;valid:boolean}>>(Prisma.sql`
  SELECT v.id,c.index_digest,(c.valid_index AND c.chunks>0 AND c.vectors=0 AND v.status='partial') AS valid
  FROM public.documents d
  JOIN public.document_versions v ON v.id=d.current_version_id AND v.document_id=d.id AND v.project_id=d.project_id
  CROSS JOIN LATERAL (${Prisma.raw(transferIndexSql)}) c
  WHERE d.project_id=${projectId}::uuid AND d.archived_at IS NULL`);
 if(rows.length!==expected||rows.some(r=>!r.valid||!/^[a-f0-9]{64}$/.test(r.index_digest)))
  throw new Error('Incomplete transferred search index. Reprocess the source and export again.');
 const versions=Object.fromEntries(rows.map(r=>[r.id,createHash('sha256').update(r.index_digest+':'+digest).digest('hex')]));
 return {version:1,mode:'lexical',attempt,versions};
}

function sourceKey(projectId:string,row:Row){
 const key=String(row.fileKey),digest=String(row.checksumSha256);
 const [a,b,attempt,filename,...extra]=key.split('/');
 const upload=a===projectId&&b==='documents'&&filename?.startsWith(digest)&&/^(?:\.[a-z0-9]{1,12})?$/.test(filename.slice(digest.length));
 const imported=a==='transfers'&&b===projectId&&filename===digest;
 if(!/^[a-f0-9]{64}$/.test(digest)||!z.string().guid().safeParse(attempt).success||extra.length||(!upload&&!imported))
  throw new Error('Source file is outside the project transfer namespace');
 return key;
}

/** Private desktop/self-host adapter; no hosted route or renderer authority is added. */
export class ProjectTransferService{
 constructor(private readonly prisma:PrismaClient,private readonly storage:StorageDriver,private readonly installationId:string){}
 private async exportSnapshot(projectId:string,actor:Actor,exportedAt:string){
  return this.prisma.$transaction(async db=>{
   const membership=await manager(db,projectId,actor);const records:Record<string,Row[]>={},bound=new Set<string>();
   let size=0,count=0;
   for(const name of transferModels){
    records[name]=[];let cursor:string|undefined;
    for(;;){
     const bindings=name==='Document'||name==='DocumentVersion';
     const select={...Object.fromEntries(transferFields[name].split(' ').map(key=>[key,true])),...(bindings?{_count:{select:{driveFiles:true,notionResources:true}}}:{})};
     const page=await delegate(db,name).findMany({where:{projectId},orderBy:{id:'asc'},take:100,...(cursor?{cursor:{id:cursor},skip:1}:{}),select});
     for(const raw of page){
      const {_count,...fields}=raw;
      const links=_count as {driveFiles:number;notionResources:number}|undefined;
      // Binding metadata is authoritative even if an upload label is absent.
      if(bindings&&(links?.driveFiles!==0||links?.notionResources!==0))bound.add(String(raw.id));
      const row=serialise(fields);
      size+=Buffer.byteLength(JSON.stringify(row));if(++count>20000||size>64*1024*1024||records[name]!.length>=10000)throw new Error('Project exceeds bounded transfer size');
      records[name]!.push(row);
     }
     if(page.length<100)break;cursor=String(page.at(-1)!.id);
    }
   }
   const source={projectId,orgId:actor.orgId,installationId:this.installationId,name:membership.project.name,exportedAt};
   const portable=portableProjectRows(records,source,{withheld:bound});
   if(count&&!Object.values(portable.records).some(rows=>rows.length))throw new Error('No authorized portable project records');
   for(const row of portable.records.DecisionRecord!)row.sourceSummary=null;
   const identities=await db.user.findMany({where:{id:{in:[...portable.actorIds]}},orderBy:{id:'asc'},select:{id:true,displayName:true}});
   const imports=await db.auditEvent.findMany({where:{projectId,eventType:'desktop.project_transfer.imported'},orderBy:[{createdAt:'asc'},{id:'asc'}],take:101,select:{payloadJson:true}});
   const history=imports.flatMap(event=>{const {history=[],indexReceipt:_local,...receipt}=event.payloadJson as Row;return [...(Array.isArray(history)?history:[]),receipt];});
   const snapshot={format:'orchestra-project-transfer',version:1,source,actors:identities,history,records:portable.records,withheld:portable.withheld};
   return {snapshot,authority:exportAuthority(actor,membership)};
  },{isolationLevel:'RepeatableRead',timeout:30000});
 }
 async exportProject(projectId:string,actor:Actor,passphrase:string){
  return (await this.prepareExport(projectId,actor,passphrase)).archive;
 }
 private async sourceBytes(projectId:string,row:Row){
  if(BigInt(String(row.fileSize))>25n*1024n*1024n)throw new Error('A source exceeds the 25 MiB transfer limit');
  const bytes=await this.storage.getObject(sourceKey(projectId,row));
  if(String(bytes.length)!==row.fileSize||createHash('sha256').update(bytes).digest('hex')!==row.checksumSha256)
   throw new Error('Source bytes changed');
  return bytes;
 }
 async prepareExport(projectId:string,actor:Actor,passphrase:string){
  const exportedAt=new Date().toISOString();
  const {snapshot,authority}=await this.exportSnapshot(projectId,actor,exportedAt);
  const signature=lineageDigest({snapshot,authority});
  const files=new Map<string,{sha256:string;base64:string}>();let total=0;
  for(const row of snapshot.records.DocumentVersion!){
   const bytes=await this.sourceBytes(projectId,row);
   if((total+=bytes.length)>64*1024*1024)throw new Error('Sources exceed the 64 MiB transfer limit');
   files.set(String(row.checksumSha256),{sha256:String(row.checksumSha256),base64:bytes.toString('base64')});
   row.fileKey='sha256/'+String(row.checksumSha256);
  }
  const archive=sealProjectTransfer({...snapshot,files:[...files.values()]},passphrase);
  // Repeat the bounded snapshot after I/O and encryption. Changes to grants,
  // sources, dependencies or actors invalidate the entire in-flight export.
  const archiveSha256=createHash('sha256').update(archive).digest('hex');
  const release={exportedAt,archiveSha256,digest:lineageDigest({signature,archiveSha256})};
  await this.releaseSnapshot(projectId,actor,release);
  return {archive,release};
 }
 // The transfer itself retains its portable format. This short-lived
 // receipt belongs only to the originating native save operation.
 private async releaseSnapshot(projectId:string,actor:Actor,release:ExportReceipt){
  const {exportedAt,archiveSha256,digest}=release;
  const current=await this.exportSnapshot(projectId,actor,exportedAt);
  const signature=lineageDigest(current);
  if(lineageDigest({signature,archiveSha256})!==digest)throw new Error('Project changed during transfer');
  const member=await manager(this.prisma,projectId,actor);
  const age=Date.now()-Date.parse(exportedAt);
  if(!Number.isFinite(age)||age<0||age>300000||exportAuthority(actor,member)!==current.authority)
   throw new Error('Transfer authority expired or changed');
  return current.snapshot;
 }
 async verifyExport(projectId:string,actor:Actor,release:ExportReceipt){
  // Reopen only the originals belonging to this grant and this snapshot.
  // A retained metadata row alone cannot prove an object is still there.
  const snapshot=await this.releaseSnapshot(projectId,actor,release);
  let total=0;
  for(const row of snapshot.records.DocumentVersion!){
   const bytes=await this.sourceBytes(projectId,row);
   if((total+=bytes.length)>64*1024*1024)throw new Error('Sources exceed the 64 MiB transfer limit');
  }
  if(total||snapshot.records.DocumentVersion!.length)await this.releaseSnapshot(projectId,actor,release);
  return {verified:true,digest:release.digest};
 }
 async previewImport(archive:Buffer,passphrase:string,targetProjectId:string,actor:Actor){
  await manager(this.prisma,targetProjectId,actor);const {transfer,digest}=openProjectTransfer(archive,passphrase);
  const members=await this.prisma.projectMember.findMany({where:eligibleIdentities(targetProjectId,actor.orgId),select:{userId:true,user:{select:{displayName:true}}}});
  await manager(this.prisma,targetProjectId,actor);
  const withheld=Object.entries(transfer.withheld??{}).map(([name,count])=>`${count} ${name} records withheld because source access or lineage could not be established`);
  return {digest,source:transfer.source,actors:transfer.actors,targetIdentities:members.map(row=>({id:row.userId,displayName:row.user.displayName})),counts:Object.fromEntries(transferModels.map(name=>[name,transfer.records[name]!.length])),exclusions:['credentials','memberships and permission grants','private chats','connector configuration','embeddings and ingestion history (documents use lexical search after import)','decision evidence summaries','non-core project workflows',...withheld],requiresHistoricalTruthAcknowledgement:true};
 }
 async importProject(input:{archive:Buffer;passphrase:string;targetProjectId:string;actor:Actor;digest:string;identityMap:Record<string,string>;acknowledgeHistoricalTruth:boolean}){
  const {transfer}=openProjectTransfer(input.archive,input.passphrase);
  await manager(this.prisma,input.targetProjectId,input.actor,true);
  const eligible=await this.prisma.projectMember.findMany({where:eligibleIdentities(input.targetProjectId,input.actor.orgId),select:{userId:true}});
  const attempt=randomUUID(),fileKeys=new Map<string,string>();
  // Private, immutable attempt namespace. Interrupted attempts can leave orphan
  // files, never partial DB truth. Do not delete on an uncertain commit outcome.
  const preliminary=prepareProjectImport(transfer,{digest:input.digest,targetProjectId:input.targetProjectId,targetOrgId:input.actor.orgId,identityMap:input.identityMap,allowedTargetUserIds:eligible.map(row=>row.userId),acknowledgeHistoricalTruth:input.acknowledgeHistoricalTruth});
  const completed=await this.prisma.auditEvent.findFirst({where:{projectId:input.targetProjectId,eventType:'desktop.project_transfer.imported',payloadJson:{path:['digest'],equals:input.digest}}});
  if(completed){
   requireSameMapping(completed.payloadJson,input.identityMap);
   await manager(this.prisma,input.targetProjectId,input.actor,true);
   return {projectId:input.targetProjectId,digest:input.digest,replayed:true};
  }
  // Only verified attempt-local keys can be removed, and only while it is
  // certain this transaction never submitted a commit referencing them.
  let commitPossible=false;
  type Attempt={key:string;size:number;receipt?:StoredFile;verified:boolean;changed:boolean};
  const attempts=new Map<string,Attempt>();
  const matches=async(key:string,digest:string,size:number)=>{
   const bytes=await this.storage.getObject(key);
   return bytes.length===size&&createHash('sha256').update(bytes).digest('hex')===digest;
  };
  const verifyStage=async()=>{
   for(const [digest,item] of attempts){
    if(!item.receipt||!await matches(item.key,digest,item.size)||
       (item.receipt.version&&this.storage.isObjectCurrent&&!await this.storage.isObjectCurrent(item.receipt))){
     item.changed=true;
     throw new Error('Staged source bytes changed before publication');
    }
   }
  };
  const discard=async()=>{
   let incomplete=false;
   for(const [digest,item] of attempts){
    // An acknowledgement for a different key, absent receipt or observed
    // corruption never establishes ownership. A transient storage exception
    // may recover, but still requires both successful reads before deletion.
    if(!item.receipt||item.changed){incomplete=true;continue;}
    try{
     if(!item.verified&&!await matches(item.key,digest,item.size)){incomplete=true;continue;}
     if(!await matches(item.key,digest,item.size)){incomplete=true;continue;}
     if(!item.receipt.version||!this.storage.deleteObjectIfCurrent||
        !await this.storage.deleteObjectIfCurrent(item.receipt,digest))incomplete=true;
    }catch{incomplete=true;}
   }
   if(incomplete)throw new Error('Staged source bytes could not be verified or removed. Transfer cleanup incomplete. Reconcile retained objects from a verified backup.');
  };
  try{
   for(const file of preliminary.files){
    const key=`transfers/${input.targetProjectId}/${attempt}/${file.sha256}`;
    const body=Buffer.from(file.base64,'base64');
    const item:Attempt={key,size:body.length,verified:false,changed:false};
    attempts.set(file.sha256,item);
    const receipt=await this.storage.putObject({key,body,contentType:'application/octet-stream'});
    if(receipt.key!==key||receipt.size!==item.size)throw new Error('Staged source bytes could not be verified');
    item.receipt={key,size:item.size,version:receipt.version};
    item.verified=await matches(key,file.sha256,item.size);
    item.changed=!item.verified;
    if(item.changed)throw new Error('Staged source bytes could not be verified');
    fileKeys.set(file.sha256,key);
   }
   const result=await this.prisma.$transaction(async db=>{
   await db.$queryRaw`SELECT id FROM projects WHERE id = ${input.targetProjectId}::uuid FOR UPDATE`;
   await lockImportAuthority(db,input.targetProjectId,input.actor,Object.values(input.identityMap));
   await manager(db,input.targetProjectId,input.actor,true);
   const previous=await db.auditEvent.findFirst({where:{projectId:input.targetProjectId,eventType:'desktop.project_transfer.imported',payloadJson:{path:['digest'],equals:input.digest}}});
   if(previous){
    requireSameMapping(previous.payloadJson,input.identityMap);
    return {projectId:input.targetProjectId,digest:input.digest,replayed:true};
   }
   const members=await db.projectMember.findMany({where:eligibleIdentities(input.targetProjectId,input.actor.orgId),select:{userId:true}});
   const plan=prepareProjectImport(transfer,{digest:input.digest,targetProjectId:input.targetProjectId,targetOrgId:input.actor.orgId,identityMap:input.identityMap,allowedTargetUserIds:members.map(member=>member.userId),acknowledgeHistoricalTruth:input.acknowledgeHistoricalTruth});
   for(const name of transferModels)if(await delegate(db,name).count({where:{projectId:input.targetProjectId}}))throw new Error('Import requires an empty destination core; existing data is never replaced');
   const order:TransferModel[]=['Document','DocumentVersion','DocumentSection','DocumentChunk','ArtifactVersion','BrainNode','BrainEdge','BrainSectionLink','DecisionRecord','SpecChangeProposal','SpecChangeLink','ProjectLiveDocSource','LiveDocSectionDraft','LiveDocComment','LiveDocSectionRevision'];
   for(const name of order){
    let pending=[...plan.records[name]!];const inserted=new Set<string>();
    while(pending.length){
     const ready=name==='ArtifactVersion'?pending.filter(row=>row.parentVersionId===null||inserted.has(String(row.parentVersionId))):pending;
     if(!ready.length)throw new Error('Cyclic artifact ancestry');
     for(const record of ready){
      const data={...record};if(name==='DocumentVersion')data.fileKey=fileKeys.get(String(data.checksumSha256));
      for(const field of metadata.get(name)!.fields){if(!(field.name in data))continue;if(field.type==='Json'&&data[field.name]===null)data[field.name]=Prisma.DbNull;}
      await delegate(db,name).create({data});inserted.add(String(record.id));
     }
     pending=pending.filter(row=>!inserted.has(String(row.id)));
    }
   }
   const indexReceipt=await verifyImportedIndexes(db,input.targetProjectId,plan.digest,attempt,plan.records.Document!.length);
   await db.auditEvent.create({data:{orgId:input.actor.orgId,projectId:input.targetProjectId,actorUserId:input.actor.userId,eventType:'desktop.project_transfer.imported',entityType:'project',entityId:input.targetProjectId,payloadJson:{digest:plan.digest,...plan.provenance,...(indexReceipt?{indexReceipt}:{})} as Prisma.InputJsonValue}});
   // The project lock, index construction and audit can all wait. Verify
   // every exact object again before this transaction can expose a file key.
   await verifyStage();
   await manager(db,input.targetProjectId,input.actor,true);
   commitPossible=true;
   return {projectId:input.targetProjectId,digest:plan.digest,replayed:false};
   },{isolationLevel:'Serializable',timeout:60000});
   if(result.replayed){commitPossible=true;await discard();}
   return result;
  }catch(error){
   if(!commitPossible)await discard();
   throw error;
  }
 }
}
