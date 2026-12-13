import { constants, type BigIntStats } from "node:fs";
import { mkdir, lstat, open, rename, link, unlink } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { Readable } from 'node:stream';
import type { FileHandle } from 'node:fs/promises';
import { randomUUID, createHash } from "node:crypto";
import type { StorageDriver, UploadInput, StoredFile } from "./types.js";

// Bind an immutable transfer object to the inode we actually created.
// Rename changes ctime. Birth time and modification time survive isolation.
function transferVersion(stat:BigIntStats){
  return [stat.dev,stat.ino,stat.birthtimeNs,stat.mtimeNs,stat.size].join('/');
}

/** Application-owned directory only. API services remain the authorization
 * boundary; no public file URLs or renderer filesystem access are provided. */
export class PrivateLocalStorageDriver implements StorageDriver {
  private readonly root: string;
  constructor(root: string, private readonly maxBytes=100*1024*1024) { this.root=resolve(root); }

  private async file(key:string, create=false) {
    if(key.length>1024||key.includes('\\')||key.includes(':')||key.includes('\0'))throw new Error('Invalid storage key');
    const parts=key.split('/');
    if(parts.some(p=>!p||p==='.'||p==='..'||p.length>200))throw new Error('Invalid storage key');
    if(create)await mkdir(this.root,{recursive:true,mode:0o700});
    let cursor=this.root;
    for(const part of ['',...parts.slice(0,-1)]){
      cursor=part?join(cursor,part):cursor;
      if(create)await mkdir(cursor,{recursive:true,mode:0o700});
      const info=await lstat(cursor);
      if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Unsafe storage directory');
      if(process.platform!=='win32'&&(info.mode&0o077)!==0)throw new Error('Storage directory must be private');
    }
    return join(cursor,parts.at(-1)!);
  }
  async putObject(input:UploadInput):Promise<StoredFile>{
    if(input.body.length>this.maxBytes)throw new Error('Storage object exceeds limit');
    const destination=await this.file(input.key,true);
    const temporary=`${destination}.${randomUUID()}.pending`;
    const handle=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    let version:string|undefined;
    try {
      await handle.writeFile(input.body);await handle.sync();
      if(input.key.startsWith('transfers/')){
        // A second writer can never replace an import's private attempt.
        await link(temporary,destination);
        await unlink(temporary);
        version=transferVersion(await handle.stat({bigint:true}));
        await handle.close();
      }else{
        await handle.close();await rename(temporary,destination);
      }
      const directory=await open(dirname(destination),constants.O_RDONLY);try{await directory.sync();}finally{await directory.close();}
    }
    catch(error){await handle.close().catch(()=>{});await unlink(temporary).catch(()=>{});throw error;}
    return {key:input.key,size:input.body.length,...(version?{version}:{})};
  }
  private async readHandle(key:string){
    const handle=await open(await this.file(key),constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const stat=await handle.stat();if(!stat.isFile()||stat.size>this.maxBytes||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('Invalid private storage object');return {handle,size:stat.size};}
    catch(error){await handle.close();throw error;}
  }
  private async *boundedChunks(handle:FileHandle,size:number){
    let received=0;
    try{
      for(;;){
        const buffer=Buffer.alloc(Math.min(65536,size-received+1));
        const {bytesRead}=await handle.read(buffer,0,buffer.length,null);
        if(!bytesRead)break;
        received+=bytesRead;if(received>size)throw new Error('Storage object changed during read');
        yield buffer.subarray(0,bytesRead);
      }
      if(received!==size)throw new Error('Storage object changed during read');
    }finally{await handle.close();}
  }
  async getObject(key:string){const {handle,size}=await this.readHandle(key);const chunks:Buffer[]=[];for await(const chunk of this.boundedChunks(handle,size))chunks.push(chunk);return Buffer.concat(chunks,size);}
  async getObjectStream(key:string){
    const {handle,size}=await this.readHandle(key),stream=Readable.from(this.boundedChunks(handle,size));
    // An async generator's finally does not run if it is never started. A
    // cancelled HTTP read must still release its already-open file descriptor.
    stream.once('close',()=>{void handle.close().catch(()=>{});});
    return {stream,size};
  }
  async getSignedUrl(_key:string):Promise<string>{throw new Error('Local objects require an authenticated API read');}
  async isObjectCurrent(file:StoredFile){
    if(!file.version||!file.key.startsWith('transfers/'))return false;
    const stat=await lstat(await this.file(file.key),{bigint:true});
    return stat.isFile()&&stat.nlink===1n&&stat.size===BigInt(file.size)&&transferVersion(stat)===file.version;
  }
  async deleteObjectIfCurrent(file:StoredFile,sha256:string){
    if(!/^[a-f0-9]{64}$/.test(sha256)||!file.key.endsWith('/'+sha256)||!await this.isObjectCurrent(file))return false;
    const original=await this.file(file.key);
    const pendingKey=`${file.key}.${randomUUID()}.pending`;
    const pending=await this.file(pendingKey);
    // Move the name away from concurrent publishers before deleting. If a
    // replacement won the race, restore it without overwriting another file.
    await rename(original,pending);
    try{
      const isolated={...file,key:pendingKey};
      if(!await this.isObjectCurrent(isolated))throw new Error('Staged object changed');
      const {handle,size}=await this.readHandle(pendingKey);
      const hash=createHash('sha256');
      for await(const chunk of this.boundedChunks(handle,size))hash.update(chunk);
      if(hash.digest('hex')!==sha256||!await this.isObjectCurrent(isolated))throw new Error('Staged object changed');
      await unlink(pending);
    }catch{
      // A collision preserves both objects for recovery. The pending name
      // follows the existing encrypted-backup quarantine convention.
      await link(pending,original);
      await unlink(pending);
      return false;
    }
    const directory=await open(dirname(original),constants.O_RDONLY);
    try{await directory.sync();}finally{await directory.close();}
    return true;
  }
  async deleteObject(key:string){
    if(key.startsWith('transfers/'))throw new Error('Transfer cleanup requires the original version');
    try{await unlink(await this.file(key));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
}
