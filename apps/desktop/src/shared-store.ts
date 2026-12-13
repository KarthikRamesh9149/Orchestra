import {constants} from 'node:fs';
import {mkdir,lstat,open,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {CredentialProtection} from './vault.js';
import {savedConnectionSchema,savedGrantSchema,type SharedGrant,type SavedConnection} from './shared-http.js';

const schema=z.object({version:z.literal(1),connections:z.array(z.object({connection:savedConnectionSchema,grant:savedGrantSchema.nullable()}).strict()).max(8)}).strict();
type Registry=z.infer<typeof schema>;
const maxEnvelope=512*1024;

/** Dedicated encrypted registry. Never shares the local provider credential file. */
export class SharedConnectionStore{
 private tail:Promise<unknown>=Promise.resolve();
 private readonly revisions=new Map<string,number>();
 constructor(private readonly root:string,private readonly protection:CredentialProtection){}
 private async directory(){
  if(!await this.protection.isEncryptionAvailable())throw new Error('OS credential protection unavailable');
  this.protection.assertOpen?.();
  await mkdir(this.root,{recursive:true,mode:0o700});const stat=await lstat(this.root);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Private shared settings directory required');
 }
 private async read():Promise<Registry>{
  await this.directory();let file;
  try{file=await open(join(this.root,'connections.enc'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {version:1,connections:[]};throw error;}
  try{const stat=await file.stat();if(!stat.isFile()||!stat.size||stat.size>maxEnvelope||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Unsafe shared envelope');
   const bytes=Buffer.alloc(maxEnvelope+1),result=await file.read(bytes,0,bytes.length,0);if(result.bytesRead!==stat.size||result.bytesRead>maxEnvelope)throw new Error('Shared envelope too large');
   return schema.parse(JSON.parse(await this.protection.decryptString(bytes.subarray(0,result.bytesRead))));
  }finally{await file.close();}
 }
 private update(change:(state:Registry)=>void,guard?:()=>boolean,changed?:()=>void):Promise<void>{
  const pending=this.tail.catch(()=>{}).then(async()=>{
   const state=await this.read();change(state);const encrypted=await this.protection.encryptString(JSON.stringify(schema.parse(state)));
   this.protection.assertOpen?.();
   if(!encrypted.length||encrypted.length>maxEnvelope)throw new Error('Shared envelope too large');
   const destination=join(this.root,'connections.enc');
   try{const stat=await lstat(destination);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Unsafe shared destination');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   this.protection.assertOpen?.();
   const temporary=join(this.root,'.shared-'+randomUUID()),file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await file.writeFile(encrypted);await file.sync();await file.close();this.protection.assertOpen?.();
    if(guard&&!guard())throw new Error('Session changed before credential storage');
    await rename(temporary,destination);changed?.();const dir=await open(this.root,constants.O_RDONLY);try{await dir.sync();}finally{await dir.close();}}
   finally{await file.close().catch(()=>{});await unlink(temporary).catch(()=>{});}
  });this.tail=pending;return pending;
 }
 async list(){await this.tail.catch(()=>{});return (await this.read()).connections.map(row=>row.connection);}
 async add(value:SavedConnection){const connection=savedConnectionSchema.parse(value);await this.update(state=>{if(state.connections.some(row=>row.connection.id===connection.id||row.connection.origin===connection.origin))throw new Error('Server already saved');state.connections.push({connection,grant:null});});}
 async remove(id:string){z.string().guid().parse(id);await this.update(state=>{state.connections=state.connections.filter(row=>row.connection.id!==id);},undefined,()=>this.bump(id));}
 private bump(id:string){this.revisions.set(id,(this.revisions.get(id)??0)+1);}
 grants(id:string){
  z.string().guid().parse(id);
  const write=async(value:SharedGrant|null,expected?:SharedGrant|null,guard?:()=>boolean)=>{
   const grant=value===null?null:savedGrantSchema.parse(value);
   await this.update(state=>{
    const row=state.connections.find(item=>item.connection.id===id);
    if(!row)throw new Error('Connection removed');
    if(expected!==undefined&&(row.grant?.accessToken!==expected?.accessToken||row.grant?.refreshToken!==expected?.refreshToken||
      row.grant?.logoutPending!==expected?.logoutPending))
     throw new Error('The saved session changed');
    row.grant=grant;
   },guard,()=>this.bump(id));
  };
  return {
   revision:()=>this.revisions.get(id)??0,
   read:async()=>{await this.tail.catch(()=>{});const row=(await this.read()).connections.find(item=>item.connection.id===id);if(!row)throw new Error('Connection removed');return row.grant;},
   write:(value:SharedGrant|null)=>write(value),
   replace:(expected:SharedGrant|null,value:SharedGrant|null,guard:()=>boolean)=>write(value,expected,guard)
  };
 }
}
