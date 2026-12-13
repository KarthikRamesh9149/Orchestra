import {createHash} from 'node:crypto';
import type {PrismaClient} from '@prisma/client';
import {jobKeys} from '../lib/jobs/keys.js';
import {JobNames} from '../lib/jobs/types.js';
import type {DocumentService} from '../modules/documents/service.js';
import {lockDesktopImport} from './source-access.js';
import {authorizeActiveProject,requireAuthorizedProjectRole} from '../lib/auth/authorization.js';
import {desktopDriveFileSchema,desktopDriveRevisionSchema} from './drive-contract.js';

export async function findStoredDesktopDriveRevision(prisma:PrismaClient,actor:{id:string;orgId:string},value:unknown){
 const input=desktopDriveRevisionSchema.parse(value);
 requireAuthorizedProjectRole(await authorizeActiveProject(prisma,{userId:actor.id,orgId:actor.orgId,projectId:input.projectId}),['manager']);
 const file=await prisma.projectDriveFile.findFirst({
  where:{projectId:input.projectId,orgId:actor.orgId,driveFileId:input.fileId,version:input.version,modifiedTime:new Date(input.modifiedTime),
   contentHash:{not:null},trashed:false,metadataJson:{path:['desktop'],equals:true},
   connection:{connectedByUserId:actor.id,orgId:actor.orgId,projectId:input.projectId,status:'connected',accessMode:'selected_files',
    credentialRef:null,metadataJson:{path:['desktop'],equals:true},syncRoots:{some:{projectId:input.projectId,orgId:actor.orgId,
     rootType:'selected_file',selected:true,googleFileId:input.fileId,metadataJson:{path:['desktop'],equals:true}}}},
   document:{projectId:input.projectId,archivedAt:null},
   documentVersion:{status:{in:['pending','processing','partial','ready']}}},
  select:{documentId:true,documentVersionId:true,document:{select:{currentVersionId:true}},documentVersion:{select:{status:true,parseRevision:true}}}
 });
 if(!file?.documentId||!file.documentVersionId||file.document?.currentVersionId!==file.documentVersionId||!file.documentVersion)return null;
 // Older builds could commit a pending version and crash before enqueue.
 // A full authorized import will repair its missing parse job.
 if(file.documentVersion.status==='pending'&&!await prisma.desktopJob.findUnique({
  where:{name_idempotencyKey:{name:JobNames.parseDocument,idempotencyKey:jobKeys.parseDocument(file.documentVersionId,file.documentVersion.parseRevision)}},
  select:{id:true}
 }))return null;
 return {documentId:file.documentId,documentVersionId:file.documentVersionId,status:file.documentVersion.status,unchanged:true};
}

export function driveIdentity(...parts:string[]){
 const hex=createHash('sha256').update(JSON.stringify(['desktop-drive-v1',...parts])).digest('hex');
 return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
}
// A single installation has exactly one native backend. Serialize a source through
// upload and bind the exact downloaded revision in the upload transaction.
const pending=new Map<string,Promise<unknown>>();
export async function ingestDesktopDrive(prisma:PrismaClient,actor:{id:string;orgId:string},value:unknown,documents:Pick<DocumentService,'uploadFile'>){
 const input=desktopDriveFileSchema.parse(value),key=driveIdentity(input.projectId,input.fileId);
 requireAuthorizedProjectRole(await authorizeActiveProject(prisma,{userId:actor.id,orgId:actor.orgId,projectId:input.projectId}),['manager']);
 const buffer=Buffer.from(input.base64,'base64');if(!buffer.length||buffer.length>10*1024*1024)throw new Error('Invalid Drive content size');
 const operation=(pending.get(key)??Promise.resolve()).catch(()=>{}).then(async()=>{
  const {old,connectionId}=await prisma.$transaction(async tx=>{
   await lockDesktopImport(tx,actor,'drive',input.projectId);
   await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`desktop-drive:${input.projectId}`},0))::text`;
   const existing=await tx.projectDriveFile.findUnique({where:{projectId_driveFileId:{projectId:input.projectId,driveFileId:input.fileId}}});
   if(existing&&(existing.metadataJson as {desktop?:boolean})?.desktop!==true)throw new Error('Existing file is not desktop-managed');
   const bound={projectId:input.projectId,orgId:actor.orgId,connectedByUserId:actor.id,credentialRef:null,
    provider:'google_drive',accessMode:'selected_files' as const,metadataJson:{path:['desktop'],equals:true}};
   if(existing&&!await tx.projectDriveConnection.findFirst({where:{...bound,id:existing.connectionId}})){
    throw new Error('Existing Drive grant belongs to another owner');
   }
   // A local-only connection cannot be reused as a live OAuth grant. A new
   // selection migrates this file alone after its content has been saved.
   let connection=await tx.projectDriveConnection.findFirst({where:{...bound,status:'connected'}});
   if(!connection)connection=await tx.projectDriveConnection.create({data:{orgId:actor.orgId,projectId:input.projectId,connectedByUserId:actor.id,status:'connected',accessMode:'selected_files',connectedAt:new Date(),grantedScopesJson:['https://www.googleapis.com/auth/drive.file'],metadataJson:{desktop:true}}});
   const old=existing??await tx.projectDriveFile.create({data:{orgId:actor.orgId,projectId:input.projectId,connectionId:connection.id,driveFileId:input.fileId,name:input.name,mimeType:input.mimeType,metadataJson:{desktop:true}}});
   return {old,connectionId:connection.id};
  });
  if(old.version&&BigInt(old.version)>BigInt(input.version))return {documentId:old.documentId,documentVersionId:old.documentVersionId,unchanged:true,status:old.indexStatus};
  const hash=createHash('sha256').update(buffer).digest('hex');
  const uploaded=await documents.uploadFile({
   projectId:input.projectId,actorUserId:actor.id,sourceDocumentId:key,operationId:driveIdentity(key,input.version,hash),
   kind:'reference',title:input.name.slice(0,255),visibility:'internal',sourceLabel:'google_drive',makePrimaryLiveDoc:false,
   fileName:input.fileName,contentType:input.contentType,buffer,
   bindSource:async(tx,uploaded)=>{
   const indexStatus=uploaded.status==='ready'?'indexed':['failed','partial'].includes(uploaded.status)?'failed':'pending';
   const lastError=uploaded.status==='partial'?'Semantic indexing is unavailable; parsed text remains readable.':uploaded.status==='failed'?'Document processing failed; retry from Memory.':null;
   await lockDesktopImport(tx,actor,'drive',input.projectId);
   const active=await tx.projectDriveConnection.findFirst({where:{id:connectionId,projectId:input.projectId,orgId:actor.orgId,
    connectedByUserId:actor.id,credentialRef:null,status:'connected',metadataJson:{path:['desktop'],equals:true}}});
   if(!active)throw new Error('Drive access changed during import');
   // Publish the exact selected root and its revision together. Withdrawal
   // changes the file revision and makes the conditional write fail.
   await tx.projectDriveSyncRoot.upsert({where:{id:driveIdentity('root',key)},create:{id:driveIdentity('root',key),orgId:actor.orgId,projectId:input.projectId,connectionId,rootType:'selected_file',googleFileId:input.fileId,name:input.name,selected:true,includeChildren:false,mimeTypeAllowlist:[input.mimeType],metadataJson:{desktop:true}},update:{connectionId,name:input.name,selected:true,mimeTypeAllowlist:[input.mimeType]}});
   await tx.projectDriveFile.update({where:{id:old.id,projectId:input.projectId,orgId:actor.orgId,updatedAt:old.updatedAt,metadataJson:{equals:old.metadataJson!}},
    data:{connectionId,metadataJson:{desktop:true},name:input.name,mimeType:input.mimeType,webViewLink:`https://drive.google.com/file/d/${input.fileId}/view`,modifiedTime:new Date(input.modifiedTime),version:input.version,size:BigInt(buffer.length),contentHash:hash,documentId:uploaded.documentId,documentVersionId:uploaded.documentVersionId,indexStatus,lastIndexedAt:indexStatus==='indexed'?new Date():null,lastError,trashed:false}});
   }
  });
  return {documentId:uploaded.documentId,documentVersionId:uploaded.documentVersionId,status:uploaded.status,unchanged:old.documentVersionId===uploaded.documentVersionId};
 });
 pending.set(key,operation);
 try{return await operation;}finally{if(pending.get(key)===operation)pending.delete(key);}
}
