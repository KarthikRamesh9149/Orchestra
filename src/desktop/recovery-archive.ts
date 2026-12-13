import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {z} from 'zod';
// Match PrivateLocalStorageDriver's per-object bound. A valid 64 MiB transfer
// must fit along with other app files, within the original v1 total.
export const recoveryLimits=Object.freeze({
 decodedBytes:128*1024*1024,objectBytes:100*1024*1024,files:10_000,keys:100_000,
 // Reserve room for the fixed-width v1 identity, timestamp, hashes and
 // authenticated 52-byte envelope when counting encoded metadata.
 helperBytes:180*1024*1024,headerBytes:512,archiveBytes:256*1024*1024+52
});
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const encoded=z.string().max(recoveryLimits.helperBytes);
const schema=z.object({version:z.literal(1),serverId:z.string().guid(),configurationHash:hash,image:z.string().regex(/^sha256:[a-f0-9]{64}$/),createdAt:z.string().datetime(),dump:encoded,dumpHash:hash,
 files:z.array(z.object({key:z.string().min(1).max(1024),body:encoded,hash}).strict()).max(recoveryLimits.files),
 keys:z.array(z.object({key:z.string().min(1).max(4096),dump:encoded,expires:z.number().int().nonnegative().nullable()}).strict()).max(recoveryLimits.keys)
}).strict();
export function validateRecoveryArchive(value:unknown){
 const result=schema.parse(value);let total=0;
 const decode=(text:string,expected?:string,limit:number=recoveryLimits.decodedBytes)=>{const bytes=Buffer.from(text,'base64');if(bytes.toString('base64')!==text||bytes.length>limit||(total+=bytes.length)>recoveryLimits.decodedBytes)throw Error('Invalid or oversized recovery bytes');if(expected&&createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('Recovery hash mismatch');};
 decode(result.dump,result.dumpHash);
 const paths=new Set<string>();
 for(const file of result.files){
  if(file.key.includes('\\')||file.key.includes(':')||file.key.includes('\0')||file.key.split('/').some(part=>!part||part==='.'||part==='..'||part.length>200)||paths.has(file.key))throw Error('Unsafe recovery path');
  paths.add(file.key);decode(file.body,file.hash,recoveryLimits.objectBytes);
 }
 const keys=new Set<string>();for(const row of result.keys){if(keys.has(row.key))throw Error('Duplicate queue key');keys.add(row.key);decode(row.dump);}
 return result;
}

/** Only immutable transfer-attempt files qualify, never arbitrary storage data. */
export function unreferencedTransferFiles(files:readonly string[],references:readonly string[]){
 const referenced=new Set(references);
 const uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
 const pattern=new RegExp(`^files/transfers/${uuid}/${uuid}/[a-f0-9]{64}(?:\\.${uuid}\\.pending)?$`);
 if(references.some(key=>typeof key!=='string'||!key))throw new Error('Invalid storage reference');
 return files.filter(key=>{
  if(!pattern.test(key))return false;
  const stored=key.slice('files/'.length);
  const original=stored.split('.')[0]!;
  return ![stored,original,'files/'+stored,'files/'+original].some(candidate=>referenced.has(candidate));
 });
}

// Reopen the published ciphertext after directory sync. Never move an
// original on the strength of a successful write call alone.
export async function verifyRecoveryCopy(path:string,expected:Buffer){
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const stat=await file.stat();
  if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size!==expected.length)throw Error('Unverified backup copy');
  const block=Buffer.alloc(65536);
  let offset=0;
  for(;;){
   const {bytesRead}=await file.read(block,0,block.length,offset);
   if(!bytesRead)break;
   if(!block.subarray(0,bytesRead).equals(expected.subarray(offset,offset+bytesRead)))throw Error('Backup readback mismatch');
   offset+=bytesRead;
  }
  const current=await lstat(path);
  if(offset!==expected.length||current.dev!==stat.dev||current.ino!==stat.ino||
    current.ctimeMs!==stat.ctimeMs||current.size!==stat.size)throw Error('Backup copy changed');
 }finally{await file.close();}
}

// A failing preflight must leave the live service set untouched. Even a
// partial stop or a changed inventory at the fence requires resumption.
export async function withRecoveryWindow(actions:{
 preflight:()=>Promise<void>;stop:()=>Promise<void>;capture:()=>Promise<void>;resume:()=>Promise<void>
}){
 await actions.preflight();
 try{await actions.stop();await actions.capture();}
 finally{await actions.resume();}
}
