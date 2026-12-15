import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,lstat,open,link,unlink,readdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
const secret=z.string().regex(/^[a-f0-9]{64}$/);
export const vaultSchema=z.object({version:z.literal(1),admin:secret,runtime:secret,installation:z.object({version:z.literal(1),loopback:secret,access:secret,refresh:secret,connectorEncryption:secret,oauthState:secret,clientShare:secret}).strict()}).strict();
export type Vault=z.infer<typeof vaultSchema>;
// Synthetic recovery fixtures can still supply synchronous stand-ins.
// A raw Electron SafeStorage object cannot satisfy this interface.
export interface CredentialProtection {
 isAsyncEncryptionAvailable?: never;
 isEncryptionAvailable():boolean|Promise<boolean>;
 encryptString(value:string):Buffer|Promise<Buffer>;
 decryptString(value:Buffer):string|Promise<string>;
 assertOpen?():void;
}
// The vault is the first durable object in a new profile. A concurrent
// publisher can have a private temporary envelope or a completed one. Do
// not create an unrelated identity alongside an existing or partial restore.
async function mayPublishFirstVault(root:string){
 const entries=await readdir(root,{withFileTypes:true});
 if(entries.some(entry=>entry.name==='credentials.enc'))return false;
 if(entries.some(entry=>!entry.isFile()||!/^\.vault-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry.name)))
  throw new Error('Incomplete local profile. Restore the matching credentials and database together.');
 return true;
}
// A read-only first-use hint, never authority to create or replace a vault.
// loadVault repeats the directory, restore and publication checks at use.
export async function needsVaultSetup(root:string):Promise<boolean>{
 const directory=await lstat(root).catch(error=>{
  if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;
  throw error;
 });
 if(!directory)return true;
 if(!directory.isDirectory()||(directory.mode&0o077)!==0)throw new Error('Private application directory required');
 return mayPublishFirstVault(root);
}
export async function loadVault(root:string,protection:CredentialProtection):Promise<Vault>{
 if(!await protection.isEncryptionAvailable())throw new Error('OS credential protection unavailable; plaintext fallback is forbidden');
 protection.assertOpen?.();
 await mkdir(root,{recursive:true,mode:0o700});
 const directory=await lstat(root);
 if(directory.isSymbolicLink()||!directory.isDirectory()||(process.platform!=='win32'&&(directory.mode&0o077)!==0))throw new Error('Private application directory required');
 const path=join(root,'credentials.enc');
 // Only an absent file can enter first provisioning. Never treat an ENOENT
 // from the protection service or a failed read as a missing credential.
 const existing=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(error=>{
  if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;
  throw error;
 });
 if(existing){
  try{const stat=await existing.stat();if(!stat.isFile()||!stat.size||stat.size>16384||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Unsafe credential envelope');
   const bytes=Buffer.alloc(16385),{bytesRead}=await existing.read(bytes,0,bytes.length,0);
   if(bytesRead!==stat.size||bytesRead>16384)throw new Error('Unsafe credential envelope');
   return vaultSchema.parse(JSON.parse(await protection.decryptString(bytes.subarray(0,bytesRead))));
  }finally{await existing.close();}
 }
 if(!await mayPublishFirstVault(root))return loadVault(root,protection);
 const fresh=()=>randomBytes(32).toString('hex');
 const value:Vault={version:1,admin:fresh(),runtime:fresh(),installation:{version:1,loopback:fresh(),access:fresh(),refresh:fresh(),connectorEncryption:fresh(),oauthState:fresh(),clientShare:fresh()}};
 const encrypted=await protection.encryptString(JSON.stringify(value));
 protection.assertOpen?.();
 if(!encrypted.length||encrypted.length>16384)throw new Error('Unsafe credential envelope');
 const tmp=join(root,`.vault-${randomUUID()}`);
 const file=await open(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{
  await file.writeFile(encrypted);await file.sync();await file.close();
  // Publish without replacement. Even overlapping processes must converge on
  // the same identity, never overwrite a just-created credential envelope.
  if(!await mayPublishFirstVault(root))return await loadVault(root,protection);
  protection.assertOpen?.();
  try{await link(tmp,path);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;return await loadVault(root,protection);}
  const directory=await open(root,constants.O_RDONLY);try{await directory.sync();}finally{await directory.close();}
 }
 finally{await file.close().catch(()=>{});await unlink(tmp).catch(()=>{});}
 return value;
}
