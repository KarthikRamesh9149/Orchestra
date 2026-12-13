import {it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeProjectTransfer, publishTransfer, type TransferSession} from '../apps/desktop/src/project-transfer.js';
import {isSharedRoute} from '../apps/desktop/src/shared-http.js';
import {isLocalRoute} from '../apps/desktop/src/local-http.js';
const project='11111111-1111-4111-8111-111111111111';
it('does not expose transfer transport to renderer fetch',()=>{const path=`/v1/desktop/projects/${project}/transfer/export`;expect(isSharedRoute('POST',path)).toBe(false);expect(isLocalRoute('POST',path)).toBe(false);});
it('permits encoded Truth Inbox IDs but not encoded route separators or authority paths',()=>{
 const path=`/v1/projects/${project}/truth-inbox/proposal%3A${project}`;
 expect(isSharedRoute('GET',path+'/packet')).toBe(true);
 expect(isSharedRoute('POST',path+'/actions/accept')).toBe(true);
 expect(isSharedRoute('GET',`/v1/projects/${project}/delivery/traces/proposal%3A${project}`)).toBe(true);
 expect(isSharedRoute('POST',`/v1/projects/${project}/delivery/receipts/proposal%3A${project}`)).toBe(true);
 expect(isSharedRoute('GET',path.replace('%3A','%2F')+'/packet')).toBe(false);
 expect(isSharedRoute('GET','/v1/mcp%2Ftokens')).toBe(false);
});
function session(controller=new AbortController()):TransferSession {
 const check=()=>{if(controller.signal.aborted)throw new Error('Session changed');};
 return {signal:controller.signal,check,verify:async()=>check()};
}
const localSession=async()=>session();
const projected={digest:'a'.repeat(64),actors:[],targetIdentities:[],counts:{},exclusions:[],source:{name:'Test'}};
function setup(){
 const send=vi.fn(async(action:string)=>action==='preview'?projected:{projectId:project});
 const controller=new NativeProjectTransfer({session:localSession,send,choose:async()=>Buffer.from('encrypted fixture'),passphrase:async()=> 'synthetic-passphrase',destination:async()=>undefined,confirm:async()=>true});
 return {send,controller};
}
it('returns only an opaque review ID, never archive bytes or its passphrase',async()=>{
 const {controller}=setup(),result=await controller.preview(project);
 expect(result).toHaveProperty('previewId');expect(JSON.stringify(result)).not.toContain('encrypted fixture');expect(JSON.stringify(result)).not.toContain('synthetic-passphrase');controller.close();
});
it('rejects another destination, unknown preview, and missing consent without writing',async()=>{
 const {controller,send}=setup(),preview=await controller.preview(project);
 await expect(controller.commit({projectId:project,previewId:'22222222-2222-4222-8222-222222222222',identityMap:{},acknowledgeHistoricalTruth:true})).rejects.toThrow();
 await expect(controller.commit({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:false})).rejects.toThrow();
 expect(send).toHaveBeenCalledTimes(1);controller.close();
});
it('drops pending authority on close and rejects subsequent commit',async()=>{
 const {controller}=setup(),preview=await controller.preview(project);controller.close();
 await expect(controller.commit({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:true})).rejects.toThrow();
});
it.each(['export','preview'] as const)('does not send %s after the window closes during its passphrase dialog',async(action)=>{
 let resolve!:(value:string)=>void;
 const send=vi.fn();
 const controller=new NativeProjectTransfer({session:localSession,send,choose:async()=>Buffer.from('fixture'),passphrase:()=>new Promise(r=>{resolve=r;}),destination:vi.fn(),confirm:async()=>true});
 const operation=controller[action](project);
 await vi.waitFor(()=>expect(resolve).toBeTypeOf('function'));
 controller.close();resolve('synthetic-passphrase');
 await expect(operation).rejects.toThrow('Window closed');
 expect(send).not.toHaveBeenCalled();
});
it('expires a preview without allowing an import',async()=>{
 vi.useFakeTimers();
 const {controller,send}=setup();
 try{
  const preview=await controller.preview(project);
  await vi.advanceTimersByTimeAsync(300001);
  await expect(controller.commit({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:true})).rejects.toThrow('expired');
  expect(send).toHaveBeenCalledTimes(1);
 }finally{controller.close();vi.useRealTimers();}
});
it('does not import if confirmation is cancelled',async()=>{
 const send=vi.fn(async()=>projected);
 const controller=new NativeProjectTransfer({session:localSession,send,choose:async()=>Buffer.from('fixture'),passphrase:async()=> 'synthetic-passphrase',destination:vi.fn(),confirm:async()=>false});
 try{
  const preview=await controller.preview(project);
  expect(await controller.commit({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:true})).toEqual({cancelled:true});
  expect(send).toHaveBeenCalledTimes(1);
 }finally{controller.close();}
});
it('does not import when the preview expires during confirmation',async()=>{
 vi.useFakeTimers();
 const send=vi.fn(async()=>projected);
 const controller=new NativeProjectTransfer({session:localSession,send,choose:async()=>Buffer.from('fixture'),passphrase:async()=> 'synthetic-passphrase',destination:vi.fn(),confirm:async()=>{await vi.advanceTimersByTimeAsync(300001);return true;}});
 try{
  const preview=await controller.preview(project);
  await expect(controller.commit({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:true})).rejects.toThrow('expired');
  expect(send).toHaveBeenCalledTimes(1);
 }finally{controller.close();vi.useRealTimers();}
});

const archive=Buffer.from("synthetic encrypted transfer");
const release={exportedAt:new Date().toISOString(),digest:'b'.repeat(64),archiveSha256:createHash('sha256').update(archive).digest('hex')};
function controlled(){
 let active=new AbortController();
 const rotate=()=>{active.abort();active=new AbortController();};
 const send=vi.fn(async(action:string,_project:string,body:unknown):Promise<any>=>{
  if(action==='export')return Object.hasOwn(body as object,'verify')?{verified:true,digest:release.digest}:{archiveBase64:archive.toString('base64'),release};
  if(action==='preview')return {...projected,source:{name:'Visible only to A'}};
  return {projectId:project,replayed:false};
 });
 const confirm=vi.fn(async()=>true);
 const destination=vi.fn(async()=>async(_bytes:Buffer,verify:()=>Promise<void>,check:()=>void)=>{await verify();check();});
 const retired=vi.fn();
 const controller=new NativeProjectTransfer({session:async()=>session(active),send,confirm,destination,retired,
  choose:async()=>archive,passphrase:async()=> 'synthetic-passphrase'});
 return {controller,send,confirm,destination,rotate,retired};
}
const commit=(preview:{previewId?:string})=>({projectId:project,previewId:preview.previewId,identityMap:{},acknowledgeHistoricalTruth:true});
it.each(['after preview','during confirmation'] as const)('does not carry one manager’s archive into a different live manager session %s',async when=>{
 const t=controlled();
 try{
  const preview=await t.controller.preview(project);
  if(when==='after preview')t.rotate();
  else t.confirm.mockImplementationOnce(async()=>{t.rotate();return true;});
  await expect(t.controller.commit(commit(preview))).rejects.toThrow();
  expect(t.send.mock.calls.map(args=>args[0])).toEqual(['preview']);
  expect(t.retired.mock.calls).toEqual([[preview.previewId]]);
  const again=await t.controller.preview(project);
  await expect(t.controller.commit(commit(again))).resolves.toEqual({projectId:project,replayed:false});
 }finally{t.controller.close();}
});
it('does not return a delayed preview after an actor switch',async()=>{
 const t=controlled();
 try{
  t.send.mockImplementationOnce(async()=>{t.rotate();return {digest:'a'.repeat(64),actors:[],source:{name:'Private'}};});
  await expect(t.controller.preview(project)).rejects.toThrow();
 }finally{t.controller.close();}
});
it('chooses the destination before requesting source bytes and never publishes with a new session',async()=>{
 const t=controlled();
 try{
  const publish=vi.fn();
  t.destination.mockImplementationOnce(async()=>{t.rotate();return publish;});
  await expect(t.controller.export(project)).rejects.toThrow();
  expect(t.send).not.toHaveBeenCalled();expect(publish).not.toHaveBeenCalled();
 }finally{t.controller.close();}
});
it.each(['unchanged','denied','changed actor','bad binding','different archive'] as const)(
 'checks authorization again after staging the exact selected file with %s',async condition=>{
  const t=controlled(),root=await mkdtemp(join(tmpdir(),'orchestra-native-transfer-')),path=join(root,'output.orchestra-transfer');
  try{
   t.destination.mockResolvedValueOnce((bytes,verify,check)=>publishTransfer(path,bytes,verify,check));
   t.send.mockImplementationOnce(async()=>({archiveBase64:archive.toString('base64'),release:condition==='different archive'?{...release,archiveSha256:'c'.repeat(64)}:release}));
   t.send.mockImplementationOnce(async(action,id,body)=>{
    expect(action).toBe('export');expect(id).toBe(project);expect(body).toEqual({verify:release});
    const entries=await readdir(root);expect(entries).toHaveLength(1);expect(entries[0]).toMatch(/^\.orchestra-transfer-/);
    expect(await readFile(join(root,entries[0]!))).toEqual(archive);
    if(condition==='denied')throw new Error('Source access withdrawn');
    if(condition==='changed actor')t.rotate();
    return {verified:true,digest:condition==='bad binding'?'c'.repeat(64):release.digest};
   });
   if(condition==='unchanged'){
    await expect(t.controller.export(project)).resolves.toEqual({saved:true});
    expect(await readFile(path)).toEqual(archive);
   }else{
    await expect(t.controller.export(project)).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
   }
   expect(t.send).toHaveBeenCalledTimes(condition==='different archive'?1:2);
   expect(t.send.mock.calls[0]?.[2]).toEqual({protocol:'project-export-verify-v1',passphrase:'synthetic-passphrase'});
  }finally{t.controller.close();await rm(root,{recursive:true,force:true});}
 });
it('never overwrites a destination that appears during the final grant check',async()=>{
 const root=await mkdtemp(join(tmpdir(),'orchestra-native-transfer-')),path=join(root,'output.orchestra-transfer');
 try{
  await expect(publishTransfer(path,archive,async()=>{await writeFile(path,'existing');},()=>{})).rejects.toThrow();
  expect(await readFile(path,'utf8')).toBe('existing');
  expect(await readdir(root)).toEqual(['output.orchestra-transfer']);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('keeps unreviewed nested fields and unknown mapping targets out of the native transfer',async()=>{
 const t=controlled();
 try{
  const other='22222222-2222-4222-8222-222222222222';
  const row={id:other,displayName:'A',passphrase:'must-remain-private'};
  t.send.mockResolvedValueOnce({...projected,actors:[row],targetIdentities:[row],
   source:{name:'Source',archiveBase64:'must-remain-private'}});
  const preview=await t.controller.preview(project);
  expect(JSON.stringify(preview)).not.toContain('must-remain-private');
  await expect(t.controller.commit({...commit(preview),identityMap:{[other]:project}})).rejects.toThrow();
  expect(t.confirm).not.toHaveBeenCalled();
  expect(t.send).toHaveBeenCalledOnce();
  await expect(t.controller.commit({...commit(preview),identityMap:{[other]:other}})).resolves.toMatchObject({projectId:project});
 }finally{t.controller.close();}
});

it('refuses equal-length edits to private staged bytes during the authority check',async()=>{
 const root=await mkdtemp(join(tmpdir(),'orchestra-native-transfer-')),path=join(root,'output.orchestra-transfer');
 try{
  await expect(publishTransfer(path,archive,async()=>{
   const [temp]=await readdir(root);
   await writeFile(join(root,temp!),Buffer.alloc(archive.length,3));
  },()=>{})).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('requires another preview after an unconfirmed import while cancellation keeps the review available',async()=>{
 const t=controlled();
 try{
  const preview=await t.controller.preview(project);
  t.confirm.mockResolvedValueOnce(false);
  await expect(t.controller.commit(commit(preview))).resolves.toEqual({cancelled:true});
  t.send.mockRejectedValueOnce(new Error('Unconfirmed transfer'));
  await expect(t.controller.commit(commit(preview))).rejects.toThrow('Unconfirmed transfer');
  await expect(t.controller.commit(commit(preview))).rejects.toThrow('expired');
  expect(t.send).toHaveBeenCalledTimes(2);
 }finally{t.controller.close();}
});
