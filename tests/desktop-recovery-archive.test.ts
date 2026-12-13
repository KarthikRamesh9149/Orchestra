import {it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {validateRecoveryArchive,unreferencedTransferFiles,recoveryLimits,verifyRecoveryCopy,withRecoveryWindow} from '../src/desktop/recovery-archive.js';
import {recoverySnapshot,quarantineTransfers} from '../scripts/desktop/recovery-volume.cjs';
import {mkdtemp,open,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {PrivateLocalStorageDriver} from '../src/lib/storage/private-local.js';
import {encryptBackup,decryptBackup} from '../src/lib/storage/encrypted-backup.js';
const body=Buffer.from('synthetic');
const fixture=()=>({version:1,serverId:'11111111-1111-4111-8111-111111111111',configurationHash:'c'.repeat(64),image:'sha256:'+'a'.repeat(64),createdAt:new Date().toISOString(),dump:body.toString('base64'),dumpHash:createHash('sha256').update(body).digest('hex'),files:[{key:'files/synthetic.txt',body:body.toString('base64'),hash:createHash('sha256').update(body).digest('hex')}],keys:[]});
it('accepts a bounded authenticated recovery payload',()=>{expect(validateRecoveryArchive(fixture()).files).toHaveLength(1);});
it.each(['../secret','/absolute','files/../secret','files\\secret','files//secret'])('rejects unsafe archive path %s',key=>{const data=fixture();data.files[0]!.key=key;expect(()=>validateRecoveryArchive(data)).toThrow();});
it('rejects duplicate paths, corrupt bytes and unexpected fields',()=>{
 const duplicate=fixture();duplicate.files.push(duplicate.files[0]!);expect(()=>validateRecoveryArchive(duplicate)).toThrow();
 const corrupt=fixture();corrupt.files[0]!.body='YQ==';expect(()=>validateRecoveryArchive(corrupt)).toThrow();
 expect(()=>validateRecoveryArchive({...fixture(),command:'anything'})).toThrow();
});
it('rejects noncanonical encoding and invalid queue expiry',()=>{
 const data=fixture();data.dump+='\n';expect(()=>validateRecoveryArchive(data)).toThrow();
 expect(()=>validateRecoveryArchive({...fixture(),keys:[{key:'job',dump:'YQ==',expires:-1}]})).toThrow();
});
it('reconciles only unreferenced immutable transfer files, preserving committed and unrelated data',()=>{
 const prefix='files/transfers/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/';
 const committed=prefix+'a'.repeat(64),orphan=prefix+'b'.repeat(64);
 expect(unreferencedTransferFiles([committed,orphan,'files/customer.pdf',prefix+'../secret'],[committed.slice(6)])).toEqual([orphan]);
});

async function isolated(test:(root:string)=>Promise<void>){
 const directory=await mkdtemp(join(tmpdir(),'orch-recovery-inventory-'));
 try{await test(directory);}finally{await rm(directory,{recursive:true,force:true});}
}

it('preflights every supported transfer boundary and accounts for the database before pausing',()=>isolated(async root=>{
 const input={root,limits:recoveryLimits,dumpBytes:1,capture:false as const};
 for(const sizes of [[64_000_000],[64_000_001],[21,21,21].map(size=>size*1024*1024),[22,21,21].map(size=>size*1024*1024)]){
  for(const [index,size] of sizes.entries()){
   const file=await open(join(root,String(index)),'w',0o600);
   try{await file.truncate(size);}finally{await file.close();}
  }
  const sum=sizes.reduce((a,b)=>a+b,0);
  expect(await recoverySnapshot(input)).toMatchObject({decodedBytes:sum+1,fileCount:sizes.length});
  await expect(recoverySnapshot({...input,dumpBytes:recoveryLimits.decodedBytes-sum+1})).rejects.toThrow(/capacity/);
 }
 const large=await open(join(root,'large'),'wx',0o600);
 try{await large.truncate(recoveryLimits.objectBytes+1);}finally{await large.close();}
 await expect(recoverySnapshot(input)).rejects.toThrow(/file capacity/);
}));

it('preflights queue counts and bytes, including duplicate scan entries, with the same bounds at capture',()=>isolated(async root=>{
 const queue={
  dbsize:async()=>2,
  scan:async():Promise<[string,string[]]>=>['0',['job-one','job-two','job-one']],
  dumpBuffer:async()=>body,pttl:async()=>-1
 };
 const input={root,limits:recoveryLimits,dumpBytes:7};
 const usage=await recoverySnapshot({...input,capture:false},queue);
 const actual=await recoverySnapshot({...input,capture:true},queue);
 expect(usage).toEqual({decodedBytes:7+2*body.length,fileCount:0,keyCount:2,wireBytes:Buffer.byteLength(JSON.stringify(actual))});
 for(const limits of [{...recoveryLimits,keys:1},{...recoveryLimits,decodedBytes:usage.decodedBytes-1},
     {...recoveryLimits,helperBytes:usage.wireBytes-1},{...recoveryLimits,archiveBytes:usage.wireBytes+recoveryLimits.headerBytes+11}]){
  await expect(recoverySnapshot({...input,capture:false,limits},queue)).rejects.toThrow(/capacity/);
  await expect(recoverySnapshot({...input,capture:true,limits},queue)).rejects.toThrow(/capacity/);
 }
}));

it.each(['before','during','stop'])('keeps services available when capacity or pause fails %s',phase=>isolated(async root=>{
 const input={root,dumpBytes:0,limits:{...recoveryLimits,files:1}};
 const grow=()=>writeFile(join(root,'extra'),body);
 await writeFile(join(root,'first'),body);
 if(phase==='before')await grow();
 const calls:string[]=[];
 await expect(withRecoveryWindow({
  async preflight(){
   calls.push('preflight');
   await recoverySnapshot({...input,capture:false});
   if(phase==='during')await grow();
  },
  async stop(){calls.push('stop');if(phase==='stop')throw Error('partial stop');},
  async capture(){calls.push('capture');await recoverySnapshot({...input,capture:true});},
  async resume(){calls.push('resume');}
 })).rejects.toThrow(/capacity|partial stop/);
 expect(calls).toEqual(phase==='before'?['preflight']:phase==='during'?
  ['preflight','stop','capture','resume']:['preflight','stop','resume']);
}));

it('verifies external bytes and refuses changed or symlinked backups',()=>isolated(async root=>{
 const file=join(root,'copy');
 await writeFile(file,body,{mode:0o600});
 await verifyRecoveryCopy(file,body);
 await writeFile(file,Buffer.alloc(body.length));
 await expect(verifyRecoveryCopy(file,body)).rejects.toThrow(/mismatch/);
 await writeFile(file,body);
 const link=join(root,'link');
 await symlink(file,link);
 await expect(verifyRecoveryCopy(link,body)).rejects.toThrow();
}));

it('preserves uncertain transfers, including pending siblings of referenced files',()=>{
 const committed='files/transfers/'+randomUUID()+'/'+randomUUID()+'/'+'a'.repeat(64);
 const pending=committed+'.'+randomUUID()+'.pending';
 expect(unreferencedTransferFiles([committed,pending],[committed.slice(6)])).toEqual([]);
 expect(unreferencedTransferFiles([committed,pending],[committed])).toEqual([]);
 expect(()=>unreferencedTransferFiles([committed],[''])).toThrow();
});

it('backs up a full-count quarantine a second time and restores all originals from each archive',()=>isolated(async base=>{
 const root=join(base,'source');
 const owner=new PrivateLocalStorageDriver(root);
 const prefix='files/transfers/'+randomUUID()+'/'+randomUUID()+'/';
 const committed=prefix+'a'.repeat(64),orphan=prefix+'b'.repeat(64);
 const original=new Map([[committed,body],[orphan,Buffer.from('Private orphan candidate')]]);
 for(const [key,bytes] of original)await owner.putObject({key,body:bytes,contentType:'text/plain'});
 const attempt=randomUUID(),password=randomUUID(),limits={...recoveryLimits,files:2};
 const quarantine='transfer-quarantine/'+attempt+'/';
 for(const step of [1,2]){
  const input={root,limits,dumpBytes:body.length};
  const inventory=await recoverySnapshot({...input,capture:false});
  const captured=await recoverySnapshot({...input,capture:true});
  expect(inventory.fileCount).toEqual(2);
  const archive=encryptBackup(Buffer.from(JSON.stringify(validateRecoveryArchive({...fixture(),...captured}))),password);
  const file=join(base,'copy-'+step);
  await writeFile(file,archive,{flag:'wx',mode:0o600});
  await verifyRecoveryCopy(file,archive);
  const restored=validateRecoveryArchive(JSON.parse(decryptBackup(await readFile(file),password).toString()));
  const fresh=new PrivateLocalStorageDriver(join(base,'restore-'+step));
  for(const row of restored.files)await fresh.putObject({key:row.key,body:Buffer.from(row.body,'base64'),contentType:'text/plain'});
  for(const [key,bytes] of original)expect(await fresh.getObject(step===2&&key===orphan?quarantine+key:key)).toEqual(bytes);
  const keys=unreferencedTransferFiles(captured.files.map(row=>row.key),[committed.slice(6)]);
  expect(keys).toEqual(step===1?[orphan]:[]);
  const files=captured.files.filter(row=>keys.includes(row.key));
  await quarantineTransfers({root,limits,attempt,files,dumpBytes:body.length,wireBytes:inventory.wireBytes});
  expect(await owner.getObject(committed)).toEqual(body);
 }
}));

it('leaves originals in place on changed bytes, a linked parent or insufficient space for the next backup',()=>isolated(async base=>{
 const root=join(base,'workspace');
 const key='files/transfers/'+randomUUID()+'/'+randomUUID()+'/'+'b'.repeat(64);
 const storage=new PrivateLocalStorageDriver(root);
 await storage.putObject({key,body,contentType:'text/plain'});
 const files=[{key,hash:createHash('sha256').update(body).digest('hex')}];
 const input={root,files,limits:recoveryLimits,wireBytes:1,dumpBytes:2,attempt:randomUUID()};
 await expect(quarantineTransfers({...input,wireBytes:recoveryLimits.helperBytes})).rejects.toThrow(/capacity/);
 await expect(quarantineTransfers({...input,files:[{key,hash:'0'.repeat(64)}]})).rejects.toThrow(/changed/);
 await symlink(base,join(root,'transfer-quarantine'));
 await expect(quarantineTransfers(input)).rejects.toThrow(/directory/);
 await expect(recoverySnapshot({root,limits:recoveryLimits,dumpBytes:1,capture:false})).rejects.toThrow(/path/);
 expect(await storage.getObject(key)).toEqual(body);
}));
