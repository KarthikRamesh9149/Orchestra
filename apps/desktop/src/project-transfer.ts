import {randomUUID,createHash} from 'node:crypto';
import {constants,type BigIntStats} from 'node:fs';
import {open,link,unlink,lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {z} from 'zod';
import {nativeArchiveLimit,transferCommit,verifiedExportProtocol,type TransferAction} from '../../../src/desktop/transfer-contract.js';

export type TransferSession={signal:AbortSignal;check():void;verify():Promise<void>};
type Publish=(bytes:Buffer,verify:()=>Promise<void>,check:()=>void)=>Promise<void>;
type Dependencies={
 session():Promise<TransferSession>;
 retired?(id:string):void;
 send(action:TransferAction,projectId:string,body:unknown,session:TransferSession):Promise<any>;
 choose(check:()=>void):Promise<Buffer|undefined>;
 passphrase(exporting:boolean,check:()=>void):Promise<string|undefined>;
 destination():Promise<Publish|undefined>;
 confirm(projectId:string):Promise<boolean>;
};
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const identity=z.object({id:z.string().guid(),displayName:z.string().max(200)});
const previewSchema=z.object({
 digest,source:z.object({name:z.string().min(1).max(200)}),
 actors:z.array(identity).max(1000),targetIdentities:z.array(identity),
 counts:z.record(z.string().max(100),z.number().int().nonnegative()),
 exclusions:z.array(z.string().max(1024))
});
type PreviewResult={cancelled:true;previewId?:never}|({previewId:string;cancelled?:false}&Omit<z.infer<typeof previewSchema>,'digest'>);
const releaseSchema=z.object({digest,archiveSha256:digest,exportedAt:z.string().datetime()}).strict();
const sameFile=(a:BigIntStats,b:BigIntStats)=>a.isFile()&&b.isFile()&&a.dev===b.dev&&a.ino===b.ino;
const changed=()=>new Error('Transfer file or account changed. Select the archive again.');

// Select the destination before requesting sensitive bytes. Stage privately,
// then recheck the server's exact snapshot and local inode before publication.
export async function publishTransfer(path:string,bytes:Buffer,verify:()=>Promise<void>,check:()=>void){
 check();
 const temp=join(dirname(path),'.orchestra-transfer-'+randomUUID());
 const file=await open(temp,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 let owned:BigIntStats|undefined;
 try{
  owned=await file.stat({bigint:true});
  check();
  await file.writeFile(bytes);await file.sync();
  const before=await file.stat({bigint:true});
  const buffer=Buffer.alloc(65536);
  for(let offset=0;offset<bytes.length;){
   check();
   const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,bytes.length-offset),offset);
   if(!bytesRead||!buffer.subarray(0,bytesRead).equals(bytes.subarray(offset,offset+bytesRead)))throw changed();
   offset+=bytesRead;
  }
  const staged=await file.stat({bigint:true});
  if(staged.ctimeNs!==before.ctimeNs)throw changed();
  if(!sameFile(owned,staged)||staged.nlink!==1n||staged.size!==BigInt(bytes.length))throw changed();
  await file.close();
  check();
  await verify();
  const current=await lstat(temp,{bigint:true});
  if(!sameFile(staged,current)||staged.ctimeNs!==current.ctimeNs||current.nlink!==1n)throw changed();
  check();
  await link(temp,path);
 }finally{
  await file.close().catch(()=>{});
  const current=await lstat(temp,{bigint:true}).catch(()=>undefined);
  if(owned&&current&&sameFile(owned,current))await unlink(temp);
 }
}

/** Main-process only. A product page sees neither paths, archives nor passwords. */
export class NativeProjectTransfer{
 private pending?:{
  id:string;projectId:string;archiveBase64:string;passphrase:string;digest:string;
  actors:string[];targets:Set<string>;expires:number;session:TransferSession;
 };
 private busy=false;private disposed=false;
 private timer?:NodeJS.Timeout;
 constructor(private readonly deps:Dependencies){}
 close(){this.disposed=true;this.clear();}
 private readonly retire=()=>this.clear(true);
 private clear(retired=false){
  if(this.timer)clearTimeout(this.timer);
  this.timer=undefined;
  const prior=this.pending;
  this.pending=undefined;
  if(!prior)return;
  prior.session.signal.removeEventListener('abort',this.retire);
  // A native confirmation may still hold this object after retirement.
  prior.archiveBase64='';prior.passphrase='';
  if(retired)this.deps.retired?.(prior.id);
 }
 private check(session:TransferSession){
  if(this.disposed)throw new Error('Window closed');
  if(session.signal.aborted)throw changed();
  session.check();
 }
 private async verify(session:TransferSession){
  this.check(session);await session.verify();this.check(session);
 }
 private async exclusive<T>(run:()=>Promise<T>){
  if(this.disposed||this.busy)throw new Error('Finish the current transfer or reopen this window.');
  this.busy=true;try{return await run();}finally{this.busy=false;}
 }
 async export(projectId:string){return this.exclusive(async()=>{
  z.string().guid().parse(projectId);
  const session=await this.deps.session(),check=()=>this.check(session);check();
  const passphrase=await this.deps.passphrase(true,check);if(!passphrase)return {cancelled:true};
  check();
  const publish=await this.deps.destination();if(!publish)return {cancelled:true};
  await this.verify(session);
  const result=await this.deps.send('export',projectId,{protocol:verifiedExportProtocol,passphrase},session);
  await this.verify(session);
  const release=releaseSchema.parse(result.release);
  const base64=z.string().min(1).max(Math.ceil(nativeArchiveLimit/3)*4).parse(result.archiveBase64);
  const bytes=Buffer.from(base64,'base64');
  if(bytes.length>nativeArchiveLimit||bytes.toString('base64')!==base64||
    createHash('sha256').update(bytes).digest('hex')!==release.archiveSha256)throw changed();
  await publish(bytes,async()=>{
   await this.verify(session);
   const receipt=await this.deps.send('export',projectId,{verify:release},session);
   if(receipt.verified!==true||receipt.digest!==release.digest)throw changed();
   await this.verify(session);
  },check);
  check();
  return {saved:true};
 });}
 async preview(projectId:string){return this.exclusive<PreviewResult>(async()=>{
  z.string().guid().parse(projectId);this.clear();
  const session=await this.deps.session(),check=()=>this.check(session);check();
  const bytes=await this.deps.choose(check);if(!bytes)return {cancelled:true};
  if(bytes.length>nativeArchiveLimit)throw new Error('Choose an archive up to 16 MiB.');
  check();
  const passphrase=await this.deps.passphrase(false,check);if(!passphrase)return {cancelled:true};
  await this.verify(session);
  const archiveBase64=bytes.toString('base64');
  const result=await this.deps.send('preview',projectId,{archiveBase64,passphrase},session);
  await this.verify(session);
  // Only reviewed nested fields cross IPC. The archive and its digest
  // stay in main, together with the exact IDs the manager was shown.
  const {digest:approvedDigest,...review}=previewSchema.parse(result);
  const id=randomUUID();
  this.pending={id,projectId,archiveBase64,passphrase,digest:approvedDigest,expires:Date.now()+300000,session,
   actors:review.actors.map(actor=>actor.id),targets:new Set(review.targetIdentities.map(person=>person.id))};
  session.signal.addEventListener('abort',this.retire,{once:true});
  this.timer=setTimeout(this.retire,300000);this.timer.unref();
  return {previewId:id,...review};
 });}
 async commit(value:unknown){return this.exclusive(async()=>{
  const input=transferCommit.parse(value),pending=this.pending;
  if(!pending||pending.id!==input.previewId||pending.projectId!==input.projectId||pending.expires<=Date.now())throw new Error('Preview expired or workspace changed. Select the archive again.');
  const destinations=Object.values(input.identityMap);
  if(destinations.length!==pending.actors.length||new Set(destinations).size!==destinations.length||
     pending.actors.some(actor=>!pending.targets.has(input.identityMap[actor]!)))throw changed();
  const check=async()=>{
   await this.verify(pending.session);
   if(pending!==this.pending||pending.expires<=Date.now())throw new Error('Preview expired.');
  };
  await check();
  if(!await this.deps.confirm(input.projectId))return {cancelled:true};
  await check();
  // Dispatch consumes the review even if the response is lost. A retry
  // reopens the archive and the server checks any prior import mapping.
  const body={archiveBase64:pending.archiveBase64,passphrase:pending.passphrase,digest:pending.digest,
   identityMap:input.identityMap,acknowledgeHistoricalTruth:true};
  this.clear();
  const result=await this.deps.send('import',input.projectId,body,pending.session);
  await this.verify(pending.session);
  return z.object({projectId:z.literal(input.projectId),replayed:z.boolean()}).parse(result);
 });}
}
