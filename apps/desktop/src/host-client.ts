import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import type {Command,OperationResult,RuntimeStatus,StartupTiming} from './contracts.js';
import type {Vault} from './vault.js';
import type {ProtectedSettings} from './protected-settings.js';
import type {DesktopMcpInspection} from '../../../src/desktop/mcp-inspection.js';
import {desktopSourceAccessSchema,type DesktopSourceAccess} from '../../../src/desktop/source-access-contract.js';
import type {DesktopSlackBatch,DesktopSlackDisconnect} from '../../../src/desktop/slack-contract.js';
import type {DesktopGitHubBatch} from '../../../src/desktop/github-contract.js';
import type {DesktopDriveFile,DesktopDriveRevision} from '../../../src/desktop/drive-contract.js';

export type HostCloseOutcome='exited'|'failed'|'deadline';
type Control='source-access'|'revoke-ai';

export class HostClient {
 private authority?:{port:number;token:string;bearer:string};
 credentials(){return this.status.state==='ready'?this.authority:undefined;}
 private child?:ChildProcess;
 private observedExit?:Promise<void>;
 get launched(){return this.observedExit!==undefined;}
 // close() reports an unmet deadline even if the process exits later. Keep
 // observing the owned child independently so the app can retain its lock.
 waitForExit(){return this.observedExit??Promise.resolve();}
 private readonly shutdown=new AbortController();
 private closing?:Promise<HostCloseOutcome>;
 private unsafeClose=false;
 private controls=new Map<string,{type:Control;finish:(result?:unknown)=>void}>();
 private shutdownStages:Partial<Record<'mcp'|'engine'|'postgres',number>>={};
 get shutdownSignal():AbortSignal{return this.shutdown.signal;}
 private pending=new Map<string,{resolve:(value:OperationResult)=>void;timer:NodeJS.Timeout}>();
 private currentStatus:RuntimeStatus;
 private startupWait?:{result:Promise<RuntimeStatus>;finish:()=>void};
 get status(){return this.currentStatus;}
 set status(next:RuntimeStatus){
  this.currentStatus=next;
  if(next.state!=='starting')this.startupWait?.finish();
 }
 constructor(private readonly delta:(value:{requestId:string;delta:string})=>void,private readonly startup:StartupTiming={}){
  this.currentStatus={state:'starting',message:'Starting private local runtime',startup};
 }
 // Check and subscribe in one main-process turn. Concurrent renderers share
 // one waiter. A stalled launch still returns a status before the UI deadline.
 waitForRuntime():Promise<RuntimeStatus>{
  if(this.status.state!=='starting')return Promise.resolve(this.status);
  if(this.startupWait)return this.startupWait.result;
  let resolve!:(value:RuntimeStatus)=>void;
  const result=new Promise<RuntimeStatus>(done=>{resolve=done;});
  const finish=()=>{
   clearTimeout(timer);
   this.startupWait=undefined;
   resolve(this.status);
  };
  const timer=setTimeout(finish,5000);
  this.startupWait={result,finish};
  return result;
 }
 start(node:string,entry:string,config:{root:string;bundle:string;vault:Vault;pendingSourceAccess?:DesktopSourceAccess;ai?:NonNullable<ProtectedSettings['ai']>}){
  if(this.child||this.shutdown.signal.aborted||this.status.state==='failed')throw new Error('Runtime already started or stopped');
  const env:NodeJS.ProcessEnv={PATH:'',TMPDIR:process.env.TMPDIR??'',SystemRoot:process.env.SystemRoot??'',NODE_ENV:'production'};
  this.startup.hostSpawnedMs=Math.round(process.uptime()*1000);
  const child=this.child=spawn(node,[entry],{env,stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
  child.on('message',(message:unknown)=>{
   if(!message||typeof message!=='object')return;
   const event=message as Record<string,unknown>;
   if(this.status.state==='failed')return;
   if(this.status.state==='stopping'){
    if(event.type==='failed')this.unsafeClose=true;
    const {stage,elapsedMs}=event;
    if(event.type==='shutdown-progress'&&(stage==='mcp'||stage==='engine'||stage==='postgres')&&
       typeof elapsedMs==='number'&&Number.isSafeInteger(elapsedMs)&&elapsedMs>=0)this.shutdownStages[stage]=elapsedMs;
    return;
   }
   if(event.type==='authority')this.authority=event.value as typeof this.authority;
   if(event.type==='ready'){
    const timing=event.startup&&typeof event.startup==='object'?event.startup as Record<string,unknown>:{};
    for(const key of ['databaseReadyMs','migrationsReadyMs','grantsReadyMs','engineModulesLoadedMs','engineReadyMs'] as const){
     const value=timing[key];
     if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)this.startup[key]=value;
    }
    if(typeof timing.usedMigrationFastPath==='boolean')this.startup.usedMigrationFastPath=timing.usedMigrationFastPath;
    this.startup.runtimeReadyMs=Math.round(process.uptime()*1000);
    this.status={state:'ready',message:'Local runtime ready',startup:this.startup};
   }
   if(event.type==='failed')this.fail();
   if(event.type==='result'&&typeof event.id==='string'){
    const control=this.controls.get(event.id);
    if(control){control.finish(event.result);return;}
    const pending=this.pending.get(event.id);if(pending){clearTimeout(pending.timer);this.pending.delete(event.id);pending.resolve(event.result as OperationResult);}
   }
   if(event.type==='delta'&&typeof event.requestId==='string'&&typeof event.delta==='string')this.delta({requestId:event.requestId,delta:event.delta});
  });
  child.on('error',()=>{this.unsafeClose=true;this.fail();});
  child.once('disconnect',()=>{if(this.status.state!=='stopping')this.fail();});
  this.observedExit=new Promise(resolve=>{
   child.once('exit',()=>{this.child=undefined;this.fail();resolve();});
   // A failed spawn may have no exit event and no process to supervise.
   child.once('close',()=>{if(child.pid===undefined){this.child=undefined;resolve();}});
  });
  child.send({type:'initialize',config});
 }
 private fail(){
  this.authority=undefined;
  if(this.status.state!=='stopping'){
   this.unsafeClose=true;
   this.status={state:'failed',message:'Local runtime stopped. Quit and reopen Orchestra to recover.'};
  }
  for(const value of this.pending.values()){clearTimeout(value.timer);value.resolve({ok:false,error:{code:'runtime_unavailable',message:this.status.message}});}this.pending.clear();
  for(const control of this.controls.values())control.finish();
 }
 private unconfirmed():OperationResult{
  this.unsafeClose=true;
  if(this.status.state!=='stopping')void this.close();
  return {ok:false,error:{code:'access_change_unconfirmed',message:'The runtime could not confirm the access change. Automatic restart is disabled.'}};
 }
 // Private main-to-host transitions are independent of renderer saturation.
 // Permit one of each at a time. An ambiguous result cannot keep serving
 // the old authority even if the receiver later emits a stale success.
 private control(type:Control,command?:DesktopSourceAccess):Promise<OperationResult>{
  const child=this.child;
  if(this.status.state!=='ready'||!child?.connected||[...this.controls.values()].some(item=>item.type===type))
   return Promise.resolve(this.unconfirmed());
  const id=randomUUID(),key=type==='revoke-ai'?'revoked':'updated';
  return new Promise(resolve=>{
   const finish=(value?:unknown)=>{
    if(!this.controls.delete(id))return;
    clearTimeout(timer);
    const result=value as {ok?:unknown;data?:Record<string,unknown>}|undefined;
    if(result?.ok===true&&result.data?.[key]===true)resolve({ok:true,data:{[key]:true}});
    else resolve(this.unconfirmed());
   };
   const timer=setTimeout(finish,type==='revoke-ai'?5000:30000);
   this.controls.set(id,{type,finish});
   try{child.send(command?{type,id,command}:{type,id},error=>{if(error)finish();});}
   catch{finish();}
  });
 }
 revokeAi(){return this.control('revoke-ai');}
 sourceAccess(pending:DesktopSourceAccess):Promise<OperationResult>{
  const parsed=desktopSourceAccessSchema.safeParse(pending);
  return parsed.success?this.control('source-access',parsed.data):Promise.resolve(this.unconfirmed());
 }
 request(command:Command|DesktopMcpInspection|DesktopSourceAccess|DesktopSlackBatch|DesktopSlackDisconnect|DesktopGitHubBatch|DesktopDriveFile|DesktopDriveRevision,selection?:{fileName:string;contentType:string;base64:string}):Promise<OperationResult>{
  if(command.operation==='desktop.source.access')return this.sourceAccess(command);
  if(this.status.state!=='ready'||!this.child?.connected)return Promise.resolve({ok:false,error:{code:'runtime_unavailable',message:this.status.message}});
  if(this.pending.size>=16)return Promise.resolve({ok:false,error:{code:'busy',message:'Too many pending operations'}});
  const id=randomUUID();
  return new Promise(resolve=>{
   const timer=setTimeout(()=>{this.pending.delete(id);resolve({ok:false,error:{code:'operation_timeout',message:'Operation timed out; reload before retrying a mutation.'}});},120000);
   this.pending.set(id,{resolve,timer});this.child!.send({type:'command',id,command,selection},error=>{if(error){clearTimeout(timer);this.pending.delete(id);resolve({ok:false,error:{code:'runtime_unavailable',message:'Runtime communication failed'}});}});
  });
 }
 close(){return this.closing??=this.stop();}
 private async stop():Promise<HostCloseOutcome>{
  this.status={state:'stopping',message:'Saving and stopping the local runtime'};this.fail();
  this.shutdown.abort();
  const child=this.child;if(!child)return 'failed';
  const start=performance.now();
  const outcome=await new Promise<HostCloseOutcome>(resolve=>{
   const onExit=(code:number|null,signal:NodeJS.Signals|null)=>{
    clearTimeout(timer);
    resolve(!this.unsafeClose&&code===0&&signal===null?'exited':'failed');
   };
   const disconnect=()=>{if(child.connected)try{child.disconnect();}catch{this.unsafeClose=true;}};
   const timer=setTimeout(()=>{
    child.off('exit',onExit);
    disconnect();
    resolve('deadline');
   },30000);
   child.once('exit',onExit);
   if(!child.connected){this.unsafeClose=true;return;}
   try{child.send({type:'shutdown'},error=>{
    if(error){this.unsafeClose=true;disconnect();}
   });}catch{this.unsafeClose=true;disconnect();}
  });
  // Timing only. The stdio MCP relay never constructs this client.
  console.warn('[orchestra-host-close] '+JSON.stringify({outcome,elapsedMs:Math.round(performance.now()-start),stages:this.shutdownStages}));
  return outcome;
 }
}
