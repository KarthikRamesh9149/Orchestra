import {afterEach,expect,it,vi} from 'vitest';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {constants,readFileSync} from 'node:fs';
import {mkdtemp,open,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {EventEmitter} from 'node:events';
import ts from 'typescript';
import {SharedHttp,type SharedGrant} from '../apps/desktop/src/shared-http.js';
import {NativeProjectTransfer,publishTransfer} from '../apps/desktop/src/project-transfer.js';
import {nativeArchiveLimit,transferPath,verifiedExportProtocol} from '../src/desktop/transfer-contract.js';

// Exercise the actual main/preload bridge with in-memory Electron primitives.
// The clipboard, network and native picker never contact the host or an account.
function load(file:string,name:string){
 const text=readFileSync(new URL('../apps/desktop/src/'+file,import.meta.url),'utf8');
 const declaration='export function '+name;
 const start=text.indexOf(declaration);
 if(start<0)throw new Error('Missing transfer bridge');
 return ts.transpileModule(text.slice(start).replace(declaration,'function '+name)+'\n'+name,
  {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
}
const register=load('project-transfer-ui.ts','registerProjectTransferUI');
const listener=load('project-transfer-events.ts','transferRetirements');
const roots:string[]=[];
afterEach(async()=>{for(const path of roots.splice(0))await rm(path,{recursive:true,force:true});});
const id=randomUUID(),channel='orchestra:shared-transfer';
const actorA={accessToken:'fixture-A',refreshToken:'refresh-A'};
const actorB={accessToken:'fixture-B',refreshToken:'refresh-B'};
const payload=Buffer.from('fixture encrypted bytes');
const release={exportedAt:new Date().toISOString(),digest:'d'.repeat(64),archiveSha256:createHash('sha256').update(payload).digest('hex')};

async function fixture(verifiedExports=true){
 const root=await mkdtemp(join(tmpdir(),'orchestra-transfer-bridge-'));roots.push(root);
 const input=join(root,'input'),output=join(root,'output');
 await writeFile(input,payload,{flag:'wx',mode:0o600});
 let current:SharedGrant|null=actorA,withdrawn=false,clip='synthetic imported password';
 const sent:Array<{path:string;actor:string|null}>=[];
 const network=async(url:string,init:RequestInit)=>{
  const path=new URL(url).pathname;
  if(path.endsWith('/manifest'))return Response.json({data:{product:'orchestra',protocol:1,minClientProtocol:1,maxClientProtocol:1,
   serverId:id,mode:'self-hosted',capabilities:verifiedExports?['bearer-sessions-v1',verifiedExportProtocol]:['bearer-sessions-v1'],offlineCache:{enabled:false}}});
  if(path.endsWith('/login'))return Response.json({data:actorB});
  sent.push({path,actor:new Headers(init.headers).get('authorization')});
  const parsed=JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
  if(withdrawn)return Response.json({error:{message:'private denial'}},{status:403});
  if(path.endsWith('/preview'))return Response.json({data:{...release,source:{name:'Private source',password:clip},
   actors:[],targetIdentities:[],counts:{Document:1},exclusions:['Private chats']}});
  if(path.endsWith('/import'))return Response.json({data:{projectId:id,replayed:false}});
  if(path.endsWith('/export')&&!parsed.verify&&parsed.protocol!==verifiedExportProtocol)return new Response(null,{status:400});
  if(path.endsWith('/export'))return Response.json({data:parsed.verify?{verified:true,digest:release.digest}:
   {release,archiveBase64:payload.toString('base64')}});
  throw new Error('Unexpected route');
 };
 const transport=new SharedHttp({id,name:'Fixture',origin:'https://fixture.invalid',serverId:id},
  {read:async()=>current,write:async value=>{current=value;}},network);
 const ipcRenderer=new EventEmitter(),notice=vi.fn();
 const listen=runInNewContext(listener,{ipcRenderer});
 const unsubscribe=listen(channel+':retired')(notice);
 const handlers=new Map<string,(e:unknown,value:unknown)=>Promise<any>>();
 const ipcMain={handle:(key:string,fn:(e:unknown,value:unknown)=>Promise<any>)=>handlers.set(key,fn)};
 const sender={id:111,mainFrame:{},send:(key:string,value:unknown)=>ipcRenderer.emit(key,{private:true},value)};
 const window=Object.assign(new EventEmitter(),{webContents:sender,isDestroyed:()=>false});
 const dialog={
  showOpenDialog:vi.fn(async()=>({canceled:false,filePaths:[input]})),
  showSaveDialog:vi.fn(async()=>({canceled:false,filePath:output})),
  showMessageBox:vi.fn(async()=>({response:1}))
 };
 const clipboard={readText:vi.fn(async()=>clip),writeText:vi.fn(async(text:string)=>{clip=text;}),clear:vi.fn(async()=>{clip='';})};
 const registration=runInNewContext(register,{ipcMain,dialog,clipboard,open,constants,randomBytes,Buffer,Request,NativeProjectTransfer,
  publishTransfer,nativeArchiveLimit,transferPath});
 registration(channel,({senderFrame}:{senderFrame:object})=>senderFrame===sender.mainFrame?{
  window,session:()=>transport.transferSession(),send:(req:Request)=>transport.handle(req,true)
 }:undefined);
 const invoke=(action:string,value:unknown=id)=>handlers.get(channel+':'+action)!({sender,senderFrame:sender.mainFrame},value);
 const login=()=>transport.handle(new Request('orchestra://app/v1/auth/login',{method:'POST',body:'{}'}));
 const clear=()=>{unsubscribe();window.emit('closed');transport.close();};
 return {root,output,transport,login,invoke,sent,notice,dialog,clipboard,clear,ipcRenderer,withdraw:()=>{withdrawn=true;},
  downgrade:()=>{verifiedExports=false;},resetClipboard:()=>{clip='synthetic imported password';}};
}

it.each(['legacy server','rollback after preview'] as const)('withholds the export passphrase on %s while preserving preview',async mode=>{
 const t=await fixture(mode==='rollback after preview');
 try{
  if(mode==='rollback after preview'){
   expect((await t.invoke('preview')).ok).toBe(true);
   t.downgrade();
  }
  expect((await t.invoke('export')).ok).toBe(false);
  expect(await readdir(t.root)).toEqual(['input']);
  if(mode==='legacy server'){
   t.resetClipboard();
   expect((await t.invoke('preview')).ok).toBe(true);
  }
  expect(t.sent).toEqual([{path:transferPath(id,'preview'),actor:'Bearer fixture-A'}]);
 }finally{t.clear();}
});

it('retires a displayed review with just its opaque ID and lets the next manager start a fresh review',async()=>{
 const t=await fixture();
 try{
  const first=await t.invoke('preview');expect(first.ok).toBe(true);
  expect(JSON.stringify(first.data)).not.toContain('synthetic imported password');
  const commit=(previewId:string)=>t.invoke('commit',{projectId:id,previewId,identityMap:{},acknowledgeHistoricalTruth:true});
  t.ipcRenderer.emit('orchestra:local-transfer:retired',{},first.data.previewId);
  t.ipcRenderer.emit(channel+':retired',{},'invalid');
  expect(t.notice).not.toHaveBeenCalled();
  expect((await t.login()).status).toBe(200);
  expect(t.notice.mock.calls).toEqual([[first.data.previewId]]);
  expect((await commit(first.data.previewId)).ok).toBe(false);
  t.resetClipboard();
  const second=await t.invoke('preview');expect(second.ok).toBe(true);
  expect((await commit(second.data.previewId)).ok).toBe(true);
  expect(t.sent).toEqual([
   {path:transferPath(id,'preview'),actor:'Bearer fixture-A'},
   {path:transferPath(id,'preview'),actor:'Bearer fixture-B'},
   {path:transferPath(id,'import'),actor:'Bearer fixture-B'}
  ]);
 }finally{t.clear();}
 expect(t.ipcRenderer.listenerCount(channel+':retired')).toBe(0);
});
it('prevents a clipboard read when the system resumes during the native question',async()=>{
 const t=await fixture();
 try{
  t.dialog.showMessageBox.mockImplementationOnce(async()=>{t.transport.revalidate();return {response:1};});
  expect((await t.invoke('preview')).ok).toBe(false);
  expect(t.clipboard.readText).not.toHaveBeenCalled();expect(t.sent).toEqual([]);
 }finally{t.clear();}
});
it.each(['same grant','replacement','withdrawal'] as const)('preserves native Save behavior across a delayed dialog with %s',async change=>{
 const t=await fixture();
 try{
  t.dialog.showSaveDialog.mockImplementationOnce(async()=>{
   if(change==='replacement')await t.login();
   if(change==='withdrawal')t.withdraw();
   return {canceled:false,filePath:t.output};
  });
  const result=await t.invoke('export');
  expect(result.ok).toBe(change==='same grant');
  expect(t.sent).toHaveLength(change==='same grant'?2:change==='replacement'?0:1);
  if(change==='same grant')expect(await readFile(t.output)).toEqual(payload);
  else expect(await readdir(t.root)).toEqual(['input']);
  expect(JSON.stringify(result)).not.toContain(t.root);
  expect(JSON.stringify(result)).not.toContain('private denial');
  expect(t.clipboard.clear).toHaveBeenCalledOnce();
 }finally{t.clear();}
});
