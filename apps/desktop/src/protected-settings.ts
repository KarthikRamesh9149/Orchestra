import {constants} from 'node:fs';
import {mkdir,lstat,open,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {CredentialProtection} from './vault.js';
import {slackCredentialSchema} from './slack-oauth.js';
import {githubCredentialSchema} from './github-oauth.js';
import {driveCredentialSchema,driveClientSchema} from './drive-oauth.js';
import {desktopSourceAccessSchema} from '../../../src/desktop/source-access-contract.js';
import {syncTargetSchema} from './connector-sync-state.js';
import {desktopAiSchema,desktopAiPreferencesSchema} from '../../../src/desktop/ai-config.js';

export const aiPreferencesSchema=desktopAiPreferencesSchema;
export const mcpPairingSchema=z.object({bindingVersion:z.literal(1).optional(),id:z.string().guid(),projectId:z.string().guid(),packId:z.string().guid(),tokenId:z.string().guid(),token:z.string().regex(/^mcp_[A-Za-z0-9_-]{43}$/),client:z.enum(['codex','claude','cursor','vscode']),expiresAt:z.string().datetime()}).strict();
export const protectedSettingsSchema=z.object({version:z.literal(1),pendingSourceAccess:desktopSourceAccessSchema.optional(),syncTargets:z.array(syncTargetSchema).max(16).optional(),driveClient:driveClientSchema.optional(),drive:driveCredentialSchema.nullable().optional(),github:githubCredentialSchema.nullable().optional(),slackRevokedTeamId:z.string().regex(/^T[A-Z0-9]+$/).optional(),slack:slackCredentialSchema.nullable().optional(),mcp:z.array(mcpPairingSchema).max(8).optional(),ai:desktopAiSchema.nullable()}).strict();
export type ProtectedSettings=z.infer<typeof protectedSettingsSchema>;
export type AiPreferences=z.infer<typeof aiPreferencesSchema>;
const maxEnvelope=32768;
// A complete Slack inventory may contain 2,000 channel identities. Keep it
// separate so the normal provider and key envelope stays tightly bounded.
const maxReceipt=256*1024;
const receiptName='provider-change.enc';

/** Only Electron main owns this object. Never return it through renderer IPC. */
export class ProtectedSettingsStore {
 private pending:Promise<unknown>=Promise.resolve();
 constructor(private readonly root:string,private readonly protection:CredentialProtection){}
 private async checkDirectory(){
  if(!await this.protection.isEncryptionAvailable())throw new Error('OS credential protection unavailable');
  this.protection.assertOpen?.();
  await mkdir(this.root,{recursive:true,mode:0o700});
  const stat=await lstat(this.root);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Private settings directory required');
 }
 async read():Promise<ProtectedSettings>{
  await this.checkDirectory();
  const receipt=await this.readEnvelope(receiptName,maxReceipt);
  if(receipt){
   if(!receipt.pendingSourceAccess)throw new Error('Invalid source recovery receipt');
   return receipt;
  }
  return await this.readEnvelope('provider-settings.enc',maxEnvelope)??{version:1,ai:null};
 }
 private async readEnvelope(name:string,limit:number):Promise<ProtectedSettings|undefined>{
  let file;
  try{file=await open(join(this.root,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  try{
   const stat=await file.stat();
   if(!stat.isFile()||!stat.size||stat.size>limit||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Unsafe settings envelope');
   // A bounded read, including under concurrent file growth.
   const bytes=Buffer.alloc(Math.max(1,Math.min(limit,stat.size)+1));const result=await file.read(bytes,0,bytes.length,0);
   if(result.bytesRead!==stat.size||result.bytesRead>limit)throw new Error('Settings envelope too large');
   return protectedSettingsSchema.parse(JSON.parse(await this.protection.decryptString(bytes.subarray(0,result.bytesRead))));
  }finally{await file.close();}
 }
 // Fallback when the normal atomic write and database acknowledgement
 // both failed. A partial exclusive receipt cannot be mistaken for success.
 async recordUnconfirmed(input:ProtectedSettings):Promise<void>{
  const next=protectedSettingsSchema.parse(input);
  if(!next.pendingSourceAccess)throw new Error('Expected a pending source change');
  await this.checkDirectory();
  // A denied or timed-out prompt must not strand an empty recovery file.
  const bytes=await this.protection.encryptString(JSON.stringify(next));
  this.protection.assertOpen?.();
  if(!bytes.length||bytes.length>maxReceipt)throw new Error('Recovery receipt too large');
  const file=await open(join(this.root,receiptName),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{
   await file.writeFile(bytes);await file.sync();
  }finally{await file.close();}
  const directory=await open(this.root,constants.O_RDONLY);try{await directory.sync();}finally{await directory.close();}
 }
 write(input:ProtectedSettings):Promise<void>{
  const value=protectedSettingsSchema.parse(input);
  const operation=this.pending.catch(()=>{}).then(async()=>{
   await this.checkDirectory();
   const encrypted=await this.protection.encryptString(JSON.stringify(value));
   this.protection.assertOpen?.();
   if(!encrypted.length||encrypted.length>(value.pendingSourceAccess?maxReceipt:maxEnvelope))throw new Error('Settings envelope too large');
   const destination=join(this.root,value.pendingSourceAccess?receiptName:'provider-settings.enc');
   try{const stat=await lstat(destination);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Unsafe settings destination');}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   this.protection.assertOpen?.();
   const temporary=join(this.root,`.provider-${randomUUID()}`);
   const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await file.writeFile(encrypted);await file.sync();await file.close();this.protection.assertOpen?.();await rename(temporary,destination);
    const directory=await open(this.root,constants.O_RDONLY);
    try{
     await directory.sync();
     // A crash between replacement and unlink causes a harmless replay.
     if(!value.pendingSourceAccess){
      try{await unlink(join(this.root,receiptName));await directory.sync();}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
     }
    }finally{await directory.close();}
   }finally{await file.close().catch(()=>{});await unlink(temporary).catch(()=>{});}
  });
  this.pending=operation;return operation;
 }
}
