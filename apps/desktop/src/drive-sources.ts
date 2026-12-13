import {ProviderAccessDenied} from './source-access.js';
import {z} from 'zod';
import {boundedGoogleBody,driveCredentialSchema,type DriveCredential} from './drive-oauth.js';
const MAX_BYTES=10*1024*1024;
const metadataSchema=z.object({id:z.string(),name:z.string().min(1).max(512),mimeType:z.string(),modifiedTime:z.string().datetime(),version:z.string().regex(/^\d+$/),trashed:z.boolean(),size:z.string().regex(/^\d+$/).optional(),capabilities:z.object({canDownload:z.boolean()})});
const blobTypes:Record<string,string>={'text/plain':'.txt','text/markdown':'.md','application/pdf':'.pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'.docx'};
const exportTypes:Record<string,{type:string;extension:string}>={
 'application/vnd.google-apps.document':{type:'text/plain',extension:'.txt'},
 'application/vnd.google-apps.presentation':{type:'text/plain',extension:'.txt'},
 'application/vnd.google-apps.spreadsheet':{type:'application/pdf',extension:'.pdf'}
};
/** Main-process only. Selected file IDs are taken from the encrypted OAuth grant,
 * never a renderer URL. No provider-supplied download links are followed. */
async function openSelectedDriveFile(value:DriveCredential,fileId:string,signal?:AbortSignal,fetcher:typeof fetch=fetch){
 const credential=driveCredentialSchema.parse(value);
 if(!credential.fileIds.includes(fileId))throw new Error('Drive file was not explicitly selected');
 signal?.throwIfAborted();
 const base=`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
 const read=async(url:string,limit:number)=>{
  signal?.throwIfAborted();
  const response=await fetcher(url,{method:'GET',headers:{Authorization:`Bearer ${credential.accessToken}`},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
  if(response.status===404||response.status===410){
   await response.body?.cancel();throw new ProviderAccessDenied('resource','Selected Drive file is unavailable');
  }
  if(response.status===403){
   const body=await boundedGoogleBody(new Response(response.body),32768).then(bytes=>JSON.parse(bytes.toString('utf8'))).catch(()=>null);
   const reason=body?.error?.errors?.[0]?.reason;
   if(['insufficientFilePermissions','appNotAuthorizedToFile','forbidden'].includes(reason))
    throw new ProviderAccessDenied('resource','Selected Drive file is unavailable for download');
   throw new Error('Google rejected the request; check file access or retry later.');
  }
  return boundedGoogleBody(response,limit);
 };
 const metadataUrl=base+'?supportsAllDrives=true&fields='+encodeURIComponent('id,name,mimeType,modifiedTime,version,trashed,size,capabilities(canDownload)');
 const inspect=async()=>{
  const metadata=metadataSchema.parse(JSON.parse((await read(metadataUrl,32768)).toString('utf8')));
  if(metadata.id!==fileId)throw new Error('Selected Drive file is unavailable for download');
  if(metadata.trashed||!metadata.capabilities.canDownload)
   throw new ProviderAccessDenied(metadata.trashed?'trash':'resource','Selected Drive file is unavailable for download');
  return metadata;
 };
 const metadata=await inspect();
 if(metadata.size&&BigInt(metadata.size)>BigInt(MAX_BYTES))throw new Error('Selected Drive file exceeds the size limit');
 const exported=exportTypes[metadata.mimeType];
 const contentType=exported?.type??metadata.mimeType,extension=exported?.extension??blobTypes[metadata.mimeType];
 if(!extension)throw new Error('Selected Drive file type is not supported');
 return {revision:{fileId,version:metadata.version,modifiedTime:metadata.modifiedTime},download:async()=>{
  const bytes=await read(exported?base+'/export?mimeType='+encodeURIComponent(contentType):base+'?alt=media&supportsAllDrives=true',MAX_BYTES);
  if(!bytes.length)throw new Error('Selected Drive file is empty');
  const after=await inspect();
  if(after.version!==metadata.version||after.modifiedTime!==metadata.modifiedTime)throw new Error('Drive file changed during download; retry to capture a consistent version');
  const stem=metadata.name.replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,160);
  return {fileId,name:metadata.name,mimeType:metadata.mimeType,modifiedTime:metadata.modifiedTime,version:metadata.version,sourceUrl:`https://drive.google.com/file/d/${fileId}/view`,contentType,fileName:stem.endsWith(extension)?stem:stem+extension,bytes};
 }};
}

export async function readSelectedDriveFile(value:DriveCredential,fileId:string,signal?:AbortSignal,fetcher:typeof fetch=fetch){
 return (await openSelectedDriveFile(value,fileId,signal,fetcher)).download();
}

export async function refreshSelectedDriveFile<T>(
 value:DriveCredential,fileId:string,lookup:(revision:{fileId:string;version:string;modifiedTime:string})=>Promise<T|null>,
 store:(file:Awaited<ReturnType<typeof readSelectedDriveFile>>)=>Promise<T>,signal?:AbortSignal,fetcher:typeof fetch=fetch
){
 // The metadata read is an authorization check; a cached local revision can
 // never turn a denied, trashed or otherwise unavailable provider file green.
 const source=await openSelectedDriveFile(value,fileId,signal,fetcher);
 const current=await lookup(source.revision);
 signal?.throwIfAborted();
 return current??store(await source.download());
}
