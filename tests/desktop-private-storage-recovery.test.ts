import {afterEach,describe,expect,it,vi} from 'vitest';
import {appendFile,chmod,mkdtemp,rm,truncate,readFile,writeFile,rename,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {S3StorageDriver} from '../src/lib/storage/s3.js';
import {PrivateLocalStorageDriver} from '../src/lib/storage/private-local.js';
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
describe('private storage read bounds',()=>{
 it('closes a stream destroyed before its first read',async()=>{
  const root=await mkdtemp(join(tmpdir(),'orchestra-storage-recovery-'));roots.push(root);
  const storage=new PrivateLocalStorageDriver(root,16);
  await storage.putObject({key:'evidence',body:Buffer.from('synthetic'),contentType:'text/plain'});
  // Observe the real opened descriptor, without substituting filesystem I/O.
  const observed=vi.spyOn(storage as any,'readHandle');
  const result=await storage.getObjectStream('evidence');
  const {handle}=await observed.mock.results[0]!.value;
  try{result.stream.destroy();await vi.waitFor(()=>expect(handle.fd).toBe(-1),{timeout:500});}
  finally{await handle.close();observed.mockRestore();}
 });
 it('does not return a non-private object through buffered or streamed reads',async()=>{
  const root=await mkdtemp(join(tmpdir(),'orchestra-storage-recovery-'));roots.push(root);
  const storage=new PrivateLocalStorageDriver(root,16);
  await storage.putObject({key:'evidence',body:Buffer.from('synthetic'),contentType:'text/plain'});
  await chmod(join(root,'evidence'),0o644);
  await expect(storage.getObject('evidence')).rejects.toThrow(/private|Invalid/);
  await expect(storage.getObjectStream('evidence')).rejects.toThrow(/private|Invalid/);
 });
 it('returns exact bounded bytes and rejects oversized replacement without losing the old object',async()=>{
  const root=await mkdtemp(join(tmpdir(),'orchestra-storage-recovery-'));roots.push(root);
  const storage=new PrivateLocalStorageDriver(root,16),body=Buffer.alloc(16,65);
  await storage.putObject({key:'evidence',body,contentType:'text/plain'});
  await expect(storage.putObject({key:'evidence',body:Buffer.alloc(17),contentType:'text/plain'})).rejects.toThrow('limit');
  expect(await storage.getObject('evidence')).toEqual(body);
 });
 it.each(['growth','truncation'])('rejects concurrent %s rather than returning a successful mismatched stream',async change=>{
  const root=await mkdtemp(join(tmpdir(),'orchestra-storage-recovery-'));roots.push(root);
  const storage=new PrivateLocalStorageDriver(root,16);
  await storage.putObject({key:'evidence',body:Buffer.alloc(16),contentType:'text/plain'});
  const result=await storage.getObjectStream('evidence');
  if(change==='growth')await appendFile(join(root,'evidence'),Buffer.alloc(4096));
  else await truncate(join(root,'evidence'),4);
  await expect((async()=>{for await(const _chunk of result.stream){/* consume */}})()).rejects.toThrow('changed during read');
 });
});

describe('immutable transfer attempts',()=>{
 const body=Buffer.from('staged file'),sha=createHash('sha256').update(body).digest('hex');
 const key='transfers/'+randomUUID()+'/'+randomUUID()+'/'+sha;
 const put={key,body,contentType:'application/octet-stream'};
 it.each(['original','different bytes','same bytes','mutated inode','changed during discard'] as const)(
  'removes only the recorded original with %s',async condition=>{
   const root=await mkdtemp(join(tmpdir(),'orchestra-storage-recovery-'));roots.push(root);
   const storage=new PrivateLocalStorageDriver(root,128);
   const receipt=await storage.putObject(put);
   const file=join(root,key),other=Buffer.alloc(body.length,88);
   expect(receipt.version).toBeTruthy();
   await expect(storage.putObject({...put,body:other})).rejects.toMatchObject({code:'EEXIST'});
   await expect(storage.deleteObject(key)).rejects.toThrow('original version');
   expect(await storage.isObjectCurrent(receipt)).toBe(true);
   const replace=async(data:Buffer)=>{
    await writeFile(file+'.replacement',data,{mode:0o600,flag:'wx'});
    await rename(file+'.replacement',file);
   };
   if(condition==='same bytes')await replace(body);
   if(condition==='different bytes')await replace(other);
   if(condition==='mutated inode')await writeFile(file,other);
   if(condition==='changed during discard'){
    const actual=storage.isObjectCurrent.bind(storage);
    vi.spyOn(storage,'isObjectCurrent').mockImplementationOnce(async input=>{
     const observed=await actual(input);await replace(other);return observed;
    });
   }
   const removed=await storage.deleteObjectIfCurrent(receipt,sha);
   expect(removed).toBe(condition==='original');
   if(removed)await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'});
   else expect(await readFile(file)).toEqual(condition==='same bytes'?body:other);
   expect(await readdir(join(file,'..'))).toEqual(removed?[]:[sha]);
  });
 it.each(['owned','missing','null','replaced'] as const)('requires a unique current S3 version to delete a staged object (%s)',async condition=>{
  const storage=new S3StorageDriver({S3_BUCKET:'fixture',S3_REGION:'us-east-1',
   S3_ACCESS_KEY_ID:'synthetic',S3_SECRET_ACCESS_KEY:'synthetic'} as never);
  const version=condition==='missing'?undefined:condition==='null'?'null':'own-v1';
  const calls:Array<{op:string;input:Record<string,unknown>}>=[];
  (storage as any).client.send=vi.fn(async(command:any)=>{
   const op=command.constructor.name;calls.push({op,input:command.input});
   switch(op){
    case 'PutObjectCommand':return {VersionId:version};
    case 'HeadObjectCommand':return {VersionId:condition==='replaced'?'new-v2':version,ContentLength:body.length};
    case 'DeleteObjectCommand':return {VersionId:version};
    default:throw new Error('Unexpected simulated storage command');
   }
  });
  const receipt=await storage.putObject(put);
  expect(calls[0]?.input).toMatchObject({IfNoneMatch:'*',Key:key});
  await expect(storage.deleteObject(key)).rejects.toThrow('original version');
  expect(await storage.deleteObjectIfCurrent(receipt,sha)).toBe(condition==='owned');
  const removed=calls.filter(call=>call.op==='DeleteObjectCommand');
  expect(removed).toHaveLength(condition==='owned'?1:0);
  if(condition==='owned')expect(removed[0]?.input).toMatchObject({VersionId:'own-v1',Key:key});
 });
});
