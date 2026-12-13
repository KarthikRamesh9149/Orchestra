// Offline large-file drill. Run one case per process to bound peak memory.
// Database and Redis bytes are synthetic. The private storage, encryption,
// file verification, quarantine and independent restores use the real code.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recoverySnapshot,quarantineTransfers} from './recovery-volume.cjs';
import {PrivateLocalStorageDriver} from '../../src/lib/storage/private-local.js';
import {encryptBackup,decryptBackup} from '../../src/lib/storage/encrypted-backup.js';
import {recoveryLimits,unreferencedTransferFiles,validateRecoveryArchive,verifyRecoveryCopy,withRecoveryWindow} from '../../src/desktop/recovery-archive.js';

const MiB=1024*1024;
const cases=new Map<string,number[]>([
 ['decimal',[21*MiB,21*MiB,64_000_000-42*MiB]],
 ['plus-one',[21*MiB,21*MiB,64_000_001-42*MiB]],
 ['three',[21*MiB,21*MiB,21*MiB]],
 ['maximum',[22*MiB,21*MiB,21*MiB]]
]);
const sizes=cases.get(process.argv[2]??'');
if(!sizes)throw Error('Choose decimal, plus-one, three or maximum');
const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const directory=await mkdtemp(join(tmpdir(),'orch-capacity-'));
try{
 const root=join(directory,'source');
 const storage=new PrivateLocalStorageDriver(root);
 const project=randomUUID(),attempt=randomUUID(),password=randomUUID();
 const originals=new Map<string,string>();
 for(const [index,size] of sizes.entries()){
  const body=Buffer.alloc(size,index+1);
  const hash=sha(body),key='files/transfers/'+project+'/'+attempt+'/'+hash;
  await storage.putObject({key,body,contentType:'application/octet-stream'});
  originals.set(key,hash);
 }
 const keys=Array.from(originals.keys()),references=keys.slice(0,2).map(key=>key.slice(6));
 const quarantineId=randomUUID();
 const dump=Buffer.from(JSON.stringify({references}));
 const queue={
  dbsize:async()=>1,scan:async():Promise<[string,string[]]>=>['0',['synthetic-job']],
  dumpBuffer:async()=>Buffer.from('synthetic queue bytes'),pttl:async()=>-1
 };
 const metadata={version:1,serverId:randomUUID(),configurationHash:sha(dump),image:'sha256:'+sha(dump),
  createdAt:new Date().toISOString(),dump:dump.toString('base64'),dumpHash:sha(dump)};
 const input={root,dumpBytes:dump.length,limits:recoveryLimits};
 let available=true;
 async function capture(index:number){
  const copy=join(directory,'archive-'+index);
  await withRecoveryWindow({
   async preflight(){
    assert(available);
    const preflight=await recoverySnapshot({...input,capture:false},queue);
    assert.equal(preflight.fileCount,3);
    assert.equal(preflight.decodedBytes,sizes!.reduce((a,b)=>a+b,0)+dump.length+(await queue.dumpBuffer()).length);
   },
   async stop(){available=false;},
   async capture(){
    assert(!available);
    const snapshot=await recoverySnapshot({...input,capture:true},queue);
    const payload=validateRecoveryArchive({...metadata,...snapshot});
    const encrypted=encryptBackup(Buffer.from(JSON.stringify(payload)),password);
    await writeFile(copy,encrypted,{mode:0o600,flag:'wx',flush:true});
    await verifyRecoveryCopy(copy,encrypted);
    const orphans=unreferencedTransferFiles(snapshot.files.map(row=>row.key),references);
    assert.deepEqual(orphans,index===1?[keys[2]]:[]);
    if(orphans.length){
     const usage=await recoverySnapshot({...input,capture:false},queue);
     await quarantineTransfers({root,limits:recoveryLimits,attempt:quarantineId,dumpBytes:dump.length,wireBytes:usage.wireBytes,
      files:snapshot.files.filter(row=>orphans.includes(row.key))});
    }
   },
   async resume(){available=true;}
  });
  assert(available);
  return copy;
 }
 async function restore(index:number,copy:string){
  const payload=validateRecoveryArchive(JSON.parse(decryptBackup(await readFile(copy),password).toString()));
  const fresh=new PrivateLocalStorageDriver(join(directory,'restore-'+index));
  assert.equal(payload.dump,metadata.dump);
  assert.equal(payload.files.length,3);
  assert.equal(payload.keys[0]!.dump,(await queue.dumpBuffer()).toString('base64'));
  for(const row of payload.files){
   await fresh.putObject({key:row.key,body:Buffer.from(row.body,'base64'),contentType:'application/octet-stream'});
  }
  for(const [key,hash] of originals){
   const destination=index===2&&key===keys[2]?'transfer-quarantine/'+quarantineId+'/'+key:key;
   assert.equal(sha(await fresh.getObject(destination)),hash);
  }
 }
 for(const index of [1,2])await restore(index,await capture(index));
 console.log('PASS',sizes.reduce((a,b)=>a+b,0),'original bytes, two encrypted backups, one quarantine and two fresh exact restores');
}finally{
 await rm(directory,{recursive:true,force:true});
}
