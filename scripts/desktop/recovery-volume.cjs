// This dependency-free helper also runs inside the backed-up Node image.
// Keep it independent of newer application code for older-image recovery.
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

async function readOriginal(file,stat){
 const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const check=async()=>{
   const current=await handle.stat();
   if(!current.isFile()||current.dev!==stat.dev||current.ino!==stat.ino||current.size!==stat.size||
      current.ctimeMs!==stat.ctimeMs||current.mtimeMs!==stat.mtimeMs)throw Error('File changed');
  };
  await check();
  const body=Buffer.alloc(stat.size);
  let offset=0;
  while(offset<body.length){
   const {bytesRead}=await handle.read(body,offset,body.length-offset,offset);
   if(!bytesRead)throw Error('Short read');
   offset+=bytesRead;
  }
  await check();
  return {body,hash:crypto.createHash('sha256').update(body).digest('hex')};
 }finally{await handle.close();}
}

function checkEncoded(limits,dumpBytes,wireBytes){
 if(!Number.isSafeInteger(dumpBytes)||dumpBytes<0||!Number.isSafeInteger(wireBytes)||wireBytes<0||
     wireBytes>limits.helperBytes||wireBytes+Math.ceil(dumpBytes/3)*4+limits.headerBytes>limits.archiveBytes){
  throw Error('Recovery metadata capacity');
 }
}

async function recoverySnapshot({root,limits,dumpBytes,capture},redis){
 // Identical admission checks for the live estimate and the fenced snapshot.
 // The estimate never materializes originals or returns database/Redis data.
 let decodedBytes=0,wireBytes=Buffer.byteLength('{"files":[],"keys":[]}'),fileCount=0,keyCount=0;
 const files=[],keys=[];
 const charge=(bytes,record,comma)=>{
  if(!Number.isSafeInteger(bytes)||bytes<0||(decodedBytes+=bytes)>limits.decodedBytes)throw Error('Recovery capacity');
  if(record){
   wireBytes+=Buffer.byteLength(JSON.stringify(record))+Math.ceil(bytes/3)*4+(comma?1:0);
   checkEncoded(limits,dumpBytes,wireBytes);
  }
 };
 charge(dumpBytes);
 checkEncoded(limits,dumpBytes,wireBytes);
 async function walk(dir,prefix=''){
  const directory=await fs.lstat(dir);
  if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('Invalid storage directory');
  for await(const {name} of await fs.opendir(dir)){
   const file=path.join(dir,name),key=prefix+name,stat=await fs.lstat(file);
   if(name.length>200||key.length>1024||name.includes(':')||name.includes('\\')||stat.isSymbolicLink())throw Error('Unsafe recovery path');
   if(stat.isDirectory()){await walk(file,key+'/');continue;}
   if(!stat.isFile()||stat.size>limits.objectBytes||++fileCount>limits.files)throw Error('Recovery file capacity');
   charge(stat.size,{key,body:'',hash:'0'.repeat(64)},fileCount>1);
   if(capture){
    const {body,hash}=await readOriginal(file,stat);
    files.push({key,body:body.toString('base64'),hash});
   }
  }
 }
 await walk(root);
 if(redis){
  if(await redis.dbsize()>limits.keys)throw Error('Recovery key capacity');
  const seen=new Set();
  let cursor='0';
  do{
   const page=await redis.scan(cursor,'COUNT',1000);
   cursor=page[0];
   for(const key of page[1]){
    if(seen.has(key))continue; // SCAN can return the same key twice.
    if(!key||key.length>4096||seen.size>=limits.keys)throw Error('Recovery key capacity');
    seen.add(key);
    const dump=await redis.dumpBuffer(key),ttl=await redis.pttl(key);
    if(ttl===-2)continue;
    if(!dump||!Number.isSafeInteger(ttl)||ttl< -1)throw Error('Invalid queue record');
    const expires=ttl===-1?null:Date.now()+ttl;
    charge(dump.length,{key,dump:'',expires},keyCount++>0);
    if(capture)keys.push({key,dump:dump.toString('base64'),expires});
   }
  }while(cursor!=='0');
 }
 return capture?{files,keys}:{fileCount,keyCount,decodedBytes,wireBytes};
}

// The caller has already stopped all writers, verified the durable encrypted
// copy and selected only unreferenced attempt keys. Recheck every current
// byte before moving anything. Preserve the original path in place of a
// manifest that could make the next backup exceed its file-count limit.
async function quarantineTransfers({root,attempt,files,limits,wireBytes,dumpBytes}){
 if(!files.length)return;
 const uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
 const keyPattern=new RegExp('^files/transfers/'+uuid+'/'+uuid+'/[a-f0-9]{64}(?:\\.'+uuid+'\\.pending)?$');
 const prefix='transfer-quarantine/'+attempt+'/';
 if(!new RegExp('^'+uuid+'$').test(attempt)||files.length>limits.files||
    !Number.isSafeInteger(wireBytes)||wireBytes<0)throw Error('Quarantine capacity');
 checkEncoded(limits,dumpBytes,wireBytes+prefix.length*files.length);
 async function directory(dir,create=false){
  if(create)await fs.mkdir(dir,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  const stat=await fs.lstat(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(create&&(stat.mode&0o077)!==0))throw Error('Unsafe quarantine directory');
 }
 await directory(root);
 const plans=[],seen=new Set();
 for(const {key,hash} of files){
  if(!keyPattern.test(key)||seen.has(key))throw Error('Invalid orphan key');
  seen.add(key);
  let parent=root;
  for(const name of key.split('/').slice(0,-1)){
   parent=path.join(parent,name);
   await directory(parent);
  }
  const from=path.join(root,key),stat=await fs.lstat(from);
  if(!stat.isFile()||stat.nlink!==1||stat.size>limits.objectBytes||(await readOriginal(from,stat)).hash!==hash)throw Error('Orphan changed');
  plans.push({key,from,stat});
 }
 const base=path.join(root,'transfer-quarantine'),target=path.join(base,attempt);
 await directory(base,true);
 await fs.mkdir(target,{mode:0o700}); // Exclusive attempt directory, never reuse or overwrite a prior quarantine.
 for(const {key,from,stat} of plans){
  let parent=target;
  for(const name of key.split('/').slice(0,-1)){
   parent=path.join(parent,name);
   await directory(parent,true);
  }
  const current=await fs.lstat(from);
  if(!current.isFile()||current.ino!==stat.ino||current.dev!==stat.dev||current.ctimeMs!==stat.ctimeMs)throw Error('Orphan changed');
  await fs.rename(from,path.join(target,key));
 }
}
module.exports={recoverySnapshot,quarantineTransfers};
