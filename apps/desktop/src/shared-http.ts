import {z} from 'zod';
import {assertSharedCompatibility,sharedConnectionSchema} from '../../../src/desktop/shared-contract.js';
import {isLocalRoute} from './local-http.js';
import {createHash} from 'node:crypto';
import {SharedReadCache,isSharedDocumentMetadata} from './shared-cache.js';
import {isNativeTransferRoute,verifiedExportProtocol} from '../../../src/desktop/transfer-contract.js';

export const sharedGrantSchema=z.object({accessToken:z.string().min(1).max(16384),refreshToken:z.string().min(1).max(16384)}).strict();
// Only the encrypted desktop registry can make a grant retry-only.
// Never accept this field from a login or refresh response.
export const savedGrantSchema=sharedGrantSchema.extend({logoutPending:z.literal(true).optional()});
export type SharedGrant=z.infer<typeof savedGrantSchema>;
export const savedConnectionSchema=sharedConnectionSchema.extend({serverId:z.string().guid()});
export type SavedConnection=z.infer<typeof savedConnectionSchema>;
type GrantStore={
 read():Promise<SharedGrant|null>;
 write(value:SharedGrant|null):Promise<void>;
 replace?(expected:SharedGrant|null,value:SharedGrant|null,guard:()=>boolean):Promise<void>;
 revision?():number;
};
const sameGrant=(a:SharedGrant|null,b:SharedGrant|null)=>a?.accessToken===b?.accessToken&&a?.refreshToken===b?.refreshToken&&a?.logoutPending===b?.logoutPending;
const grantIdentity=(grant:SharedGrant|null)=>grant?createHash('sha256').update(JSON.stringify([grant.accessToken,grant.refreshToken])).digest('hex'):null;
class SharedSessionChanged extends Error{}
type Network=(url:string,init:RequestInit)=>Promise<Response>;
class SharedNetworkUnavailable extends Error{}
type CacheEvents={invalidateView():void;onOffline(value:boolean):void};
const failure=(status:number,code:string,message:string)=>Response.json({data:null,error:{code,message}},{status,headers:{'cache-control':'no-store'}});
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
const loginPaths=new Set(['/v1/auth/login','/v1/auth/signup','/v1/auth/invitations/redeem','/v1/auth/join-workspace']);
const publicPosts=new Set([...loginPaths,'/v1/auth/email-verification/confirm']);
const authorityPaths=new Set([...loginPaths,'/v1/auth/refresh','/v1/auth/logout','/v1/auth/password/change','/v1/me/workspaces/switch','/v1/me/sessions/revoke-all']);
const authPosts=new Set([...publicPosts,'/v1/auth/bootstrap','/v1/auth/refresh','/v1/auth/logout','/v1/auth/email-verification/request','/v1/auth/password/change']);
const uuid='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const deleteSession=new RegExp(`^/v1/me/sessions/(${uuid})$`);
// Deliberately no generic URL proxy, OAuth callbacks, native ingestion or token administration.
export function isSharedRoute(method:string,path:string){
 if(path.includes('\\'))return false;
 if(path.includes('%')){
  // The UI encodes the colon in typed Inbox IDs. Permit only that reviewed
  // segment; never encoded separators, authority routes or double encoding.
  const encoded=path.split('/').filter(part=>part.includes('%'));
  if(encoded.length!==1||! /^(suggestion|proposal|fde|agent_drift|connector):[A-Za-z0-9_.:-]{1,280}$/.test(encoded[0]!.replace(/%3a/gi,':')))return false;
  return isLocalRoute(method,path);
 }
 if(/^\/v1\/mcp\/tokens(?:\/|$)/.test(path))return false;
 if(isLocalRoute(method,path))return true;
 if(method==='POST'&&authPosts.has(path))return true;
 if(method==='GET'&&['/v1/auth/csrf','/v1/auth/me','/v1/me/workspaces','/v1/me/sessions'].includes(path))return true;
 if(method==='POST'&&['/v1/me/workspaces/switch','/v1/me/sessions/revoke-all','/v1/me/web-vitals'].includes(path))return true;
 if(method==='DELETE'&&deleteSession.test(path))return true;
 // Shared provider setup is server-authorized. Local native provider routes
 // intentionally omit these; never widen local mode or forward OAuth callbacks.
 if(method==='GET'&&['/v1/github/install-url','/v1/github/installations'].includes(path))return true;
 if(method==='GET'&&new RegExp(`^/v1/github/installations/${uuid}/repositories$`).test(path))return true;
 if(method==='GET'&&new RegExp(`^/v1/projects/${uuid}/github(?:/status)?$`).test(path))return true;
 if(method==='POST'&&new RegExp(`^/v1/projects/${uuid}/github/(?:backfill|repositories/link|repositories/${uuid}/archive)$`).test(path))return true;
 if(method==='POST'&&new RegExp(`^/v1/projects/${uuid}/connectors/(?:slack|gmail|google-drive)/connect$`).test(path))return true;
 if(method==='POST'&&new RegExp(`^/v1/projects/${uuid}/connectors/(?:${uuid}/(?:sync|revoke)|google-drive/(?:sync|disconnect))$`).test(path))return true;
 if(method==='GET'&&new RegExp(`^/v1/projects/${uuid}/connectors/google-drive/(?:status|files|sync-roots(?:/candidates)?)$`).test(path))return true;
 if(method==='PATCH'&&new RegExp(`^/v1/projects/${uuid}/connectors/google-drive/sync-roots$`).test(path))return true;
 if(new RegExp(`^/v1/projects/${uuid}/members(?:/${uuid})?$`).test(path))return ['GET','POST','PATCH','DELETE'].includes(method);
 if(new RegExp(`^/v1/projects/${uuid}/join-codes(?:/${uuid}/revoke)?$`).test(path))return ['GET','POST'].includes(method);
 if(new RegExp(`^/v1/projects/${uuid}/truth-approvers(?:/${uuid})?$`).test(path))return ['GET','POST','DELETE'].includes(method);
 return false;
}
const maxTransferBytes=55*1024*1024;
const maxCacheEntryBytes=1024*1024;
async function boundedBody(body:ReadableStream<Uint8Array>|null,max:number){
 if(!body)return new Uint8Array();
 const reader=body.getReader();
 // Keep one growing buffer rather than retaining a JS object per network chunk.
 let bytes=new Uint8Array(),size=0;
 try{
  for(;;){
   const {value,done}=await reader.read();
   if(done)break;
   const end=size+value.byteLength;
   if(end>max)throw new Error('Body limit');
   if(end>bytes.length){
    const next=new Uint8Array(Math.min(max,Math.max(end,bytes.length*2,4096)));
    next.set(bytes);bytes=next;
   }
   bytes.set(value,size);size=end;
  }
  return bytes.subarray(0,size);
 }catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
}
async function responseJson(response:Response){return JSON.parse(new TextDecoder().decode(await boundedBody(response.body,1024*1024))) as Record<string,unknown>;}

export async function inspectSharedServer(origin:string,network:Network=fetch,signal?:AbortSignal){
 const safe=sharedConnectionSchema.shape.origin.parse(origin);
 const result=await network(safe+'/v1/desktop/manifest',{method:'GET',headers:{accept:'application/json'},redirect:'error',credentials:'omit',signal:AbortSignal.any([AbortSignal.timeout(10000),...(signal?[signal]:[])])}).catch(()=>{throw new SharedNetworkUnavailable();});
 if(!result.ok)throw new Error('Server compatibility could not be confirmed');
 return assertSharedCompatibility((await responseJson(result)).data);
}

// Keep downloads and SSE incremental while the window owns this exact
// grant. A transport can supply buffered bytes after its network abort.
function guardedStream(body:ReadableStream<Uint8Array>|null,signal:AbortSignal,valid:()=>boolean){
 if(!body)return null;
 const reader=body.getReader();
 let ended=false;
 const finish=()=>{
  ended=true;
  signal.removeEventListener('abort',abort);
 };
 let stream:ReadableStreamDefaultController<Uint8Array>;
 function abort(){
  if(ended)return;
  finish();
  stream.error(new SharedSessionChanged('Team session changed'));
  void reader.cancel().catch(()=>{});
 }
 return new ReadableStream<Uint8Array>({
  start(controller){stream=controller;signal.addEventListener('abort',abort,{once:true});if(!valid())abort();},
  async pull(controller){
   if(!valid()){abort();return;}
   try{
    const {done,value}=await reader.read();
    if(ended)return;
    if(!valid()){abort();return;}
    if(done){finish();controller.close();return;}
    controller.enqueue(value);
   }catch(error){if(!ended){finish();controller.error(error);}}
  },
  cancel(reason){if(!ended){finish();return reader.cancel(reason);}}
 },{highWaterMark:0});
}

/** One instance per native shared window. Grants never leave Electron main. */
export class SharedHttp{
 private handshake:Promise<unknown>|undefined;
 private authorityTail:Promise<unknown>=Promise.resolve();
 private generation=0;
 private transferScope=new AbortController();
 private authorityPending=0;
 // Also protect volatile transports and a window whose registry write failed.
 private logoutIdentity:string|null=null;
 private retryOnly(grant:SharedGrant|null){
  return this.logoutIdentity!==null||grant?.logoutPending===true;
 }
 // Queued authority operations may survive a refresh, never a closed or revalidated window.
 private lifecycle=0;
 // A document disappearing must also retire in-flight reads, without
 // cancelling unrelated mutations or rotating the session credentials.
 private documentGeneration=0;
 // Only overlapping reads need ordering. A newer success retires earlier
 // responses for its exact URL, including responses still awaiting headers.
 private readonly metadataReads=new Set<{key:string;superseded:boolean}>();
 private cacheIdentity:string|null|undefined;
 private requests=new AbortController();
 private closed=false;
 private offline=false;
 private readonly cache:SharedReadCache;
 private readonly connection:SavedConnection;
 constructor(connection:SavedConnection,private readonly grants:GrantStore,private readonly network:Network=fetch,private readonly cacheEvents?:CacheEvents){
  this.connection=savedConnectionSchema.parse(connection);
  this.cache=new SharedReadCache(()=>{this.documentGeneration++;this.offline=false;this.cacheEvents?.onOffline(false);if(!this.closed)this.cacheEvents?.invalidateView();});
 }
 private invalidateDocuments(){this.documentGeneration++;this.cache.clear();}
 private retireTransfers(){
  const old=this.transferScope;
  this.transferScope=new AbortController();
  old.abort();
 }
 // A native dialog spans multiple IPC calls. Pin both tokens and the
 // actual grant generation, including another transport's registry writes.
 async transferSession():Promise<import("./project-transfer.js").TransferSession>{
  const signal=this.transferScope.signal,revision=this.grants.revision?.();
  const check=()=>{
   if(this.closed||signal.aborted||this.authorityPending||this.offline||this.grants.revision?.()!==revision)
    throw new SharedSessionChanged('The transfer session changed');
  };
  check();
  const grant=await this.grants.read();
  check();
  if(!grant||this.retryOnly(grant))throw new SharedSessionChanged('Sign in again');
  const identity=grantIdentity(grant);
  const verify=async()=>{
   try{
    check();
    const current=await this.grants.read();
    check();
    if(this.retryOnly(current)||grantIdentity(current)!==identity)throw new SharedSessionChanged('The saved grant changed');
   }catch(error){
    if(!signal.aborted)this.retireTransfers();
    throw error;
   }
  };
  return {signal,check,verify};
 }
 private async replaceGrant(expected:SharedGrant|null,value:SharedGrant|null,generation:number){
  const active=()=>!this.closed&&this.generation===generation;
  if(!active()||!sameGrant(await this.grants.read(),expected)||!active())throw new SharedSessionChanged();
  if(this.grants.replace)await this.grants.replace(expected,value,active);
  else await this.grants.write(value);
  if(!active()||!sameGrant(await this.grants.read(),value)||!active())throw new SharedSessionChanged();
  this.logoutIdentity=value?.logoutPending?grantIdentity(value):null;
  this.cacheIdentity=grantIdentity(value);
  this.cache.bind(this.cacheIdentity);
 }
 close(){
  if(this.closed)return;
  this.closed=true;this.lifecycle++;this.generation++;this.retireTransfers();this.handshake=undefined;
  this.requests.abort();this.cache.close();
 }
 revalidate(){
  if(this.closed)return;
  this.lifecycle++;this.generation++;this.retireTransfers();this.handshake=undefined;
  this.requests.abort();this.requests=new AbortController();this.invalidateDocuments();
 }
 private ready(){
  if(this.closed)throw new Error('Shared window closed');
  if(!this.handshake){
   const generation=this.generation;
   const pending:Promise<unknown>=inspectSharedServer(this.connection.origin,this.network,this.requests.signal).then(value=>{
    if(this.closed||generation!==this.generation||this.handshake!==pending)throw new Error('Shared window changed');
    const manifest=assertSharedCompatibility(value,this.connection.serverId);
    this.cache.configure(this.cacheEvents?manifest.offlineCache:{enabled:false});
    return manifest;
   });
   this.handshake=pending;
  }
  return this.handshake;
 }
 private async send(path:string,method:string,body:Uint8Array|string|undefined,source:Request,grant:SharedGrant|null,signal:AbortSignal){
  if(this.closed||signal.aborted||source.signal.aborted||signal!==this.requests.signal)throw new Error('Shared request retired');
  const headers=new Headers({accept:source.headers.get('accept')??'application/json','user-agent':'Orchestra-Desktop/1'});
  for(const name of ['content-type','x-idempotency-key']){const value=source.headers.get(name);if(value)headers.set(name,value);}
  if(grant)headers.set('authorization','Bearer '+grant.accessToken);
  return this.network(this.connection.origin+path,{method,headers,body:body as RequestInit['body'],credentials:'omit',redirect:'error',signal:AbortSignal.any([source.signal,signal,AbortSignal.timeout(180000)])}).catch(()=>{throw new SharedNetworkUnavailable();});
 }
 async handle(request:Request,nativeTransfer=false):Promise<Response>{
  const url=new URL(request.url),path=url.pathname;
  if(url.protocol!=='orchestra:'||url.host!=='app'||url.username||url.password||!(isSharedRoute(request.method,path)||(nativeTransfer&&isNativeTransferRoute(request.method,path))))return failure(403,'shared_scope_denied','This operation is outside the shared desktop contract.');
  if(this.closed)return failure(409,'shared_session_changed','This window has closed.');
  if(path==='/v1/auth/csrf')return json({data:{csrfToken:'native-shared-no-cookie'},error:null});
  // Authority changes are serialized. They invalidate previous in-flight reads and streams.
  const authority=(authorityPaths.has(path)&&request.method==='POST')||
   (request.method==='DELETE'&&deleteSession.test(path));
  if(authority){
   this.authorityPending++;
   this.retireTransfers();
  }
  const lifecycle=this.lifecycle;
  const run=()=>this.closed||lifecycle!==this.lifecycle||request.signal.aborted
   ?Promise.resolve(failure(409,'shared_session_changed','Workspace or session changed. Reload the current view.'))
   :this.perform(request,url,authority);
  if(!authority&&path!=='/v1/auth/bootstrap'){await this.authorityTail.catch(()=>{});return run();}
  const pending=this.authorityTail.catch(()=>{}).then(run).finally(()=>{if(authority)this.authorityPending--;});
  this.authorityTail=pending;return pending;
 }
 private async perform(request:Request,url:URL,authority:boolean):Promise<Response>{
  let generation=this.generation;
  let checked:Promise<unknown>|undefined;
  const retired=()=>this.closed||generation!==this.generation||request.signal.aborted;
  const metadata=request.method==='GET'&&isSharedDocumentMetadata(url.pathname)
   ?{key:url.pathname+url.search,superseded:false}:null;
  if(metadata)this.metadataReads.add(metadata);
  let documentGeneration=this.documentGeneration;
  const staleRead=()=>metadata!==null&&(metadata.superseded||documentGeneration!==this.documentGeneration);
  const logout=request.method==='POST'&&url.pathname==='/v1/auth/logout';
  const startRevision=this.grants.revision?.();
  if(logout){
   // Retire earlier streams before waiting on the registry or network.
   generation=++this.generation;this.requests.abort();this.requests=new AbortController();
   this.handshake=undefined;
  }
  try{
   let currentGrant=await this.grants.read();
   if(retired()||staleRead())return failure(409,'shared_session_changed','Workspace or session changed. Reload the current view.');
   if(logout){
    if(!currentGrant){
     this.logoutIdentity=null;this.invalidateDocuments();this.cache.bind(null);
     return failure(401,'shared_session_required','Sign in to this team server.');
    }
    // Another transport can replace a credential while the retry screen
    // is open. Never transfer this intent to a different saved session.
    const expected=this.logoutIdentity??this.cacheIdentity;
    this.logoutIdentity=expected??grantIdentity(currentGrant);
    if(this.logoutIdentity!==grantIdentity(currentGrant))throw new SharedSessionChanged();
    // Production transports persist intent before any network attempt.
    // A lost reply, failed handshake or restart must not reopen the workspace.
    if(!currentGrant.logoutPending&&this.grants.replace){
     const locked:SharedGrant={...currentGrant,logoutPending:true};
     await this.replaceGrant(currentGrant,locked,generation);
     currentGrant=locked;
    }
   }else if(this.retryOnly(currentGrant)){
    this.logoutIdentity??=grantIdentity(currentGrant);
    this.retireTransfers();this.invalidateDocuments();
    return failure(409,'shared_logout_pending','Sign-out was not confirmed. Retry sign-out.');
   }else if(this.offline&&request.method!=='GET'&&url.pathname!=='/v1/auth/bootstrap'){
    return failure(503,'shared_offline_read_only','Cached evidence is read-only. Reconnect and reload before making changes.');
   }
   const identity=grantIdentity(currentGrant);
   if(identity!==this.cacheIdentity){
    if(this.cacheIdentity!==undefined){
     this.retireTransfers();this.invalidateDocuments();
     generation=++this.generation;this.requests.abort();this.requests=new AbortController();
    }
    this.cacheIdentity=identity;
    this.cache.bind(identity);
    documentGeneration=this.documentGeneration;
   }
   if(authority)this.invalidateDocuments();
   const existingHandshake=this.handshake;
   checked=this.ready();
   const manifest=await checked;
   if(retired()||this.handshake!==checked||staleRead())return failure(409,'shared_session_changed','Workspace or session changed. Reload the current view.');
   if(isNativeTransferRoute(request.method,url.pathname)&&url.pathname.endsWith('/export')){
    // A server may have rolled back since this window opened. Confirm support
    // without credentials before forwarding any export body, including a passphrase.
    const live=existingHandshake
     ?await inspectSharedServer(this.connection.origin,this.network,AbortSignal.any([this.requests.signal,request.signal]))
     :manifest;
    if(retired()||this.handshake!==checked)throw new SharedSessionChanged();
    if(!assertSharedCompatibility(live,this.connection.serverId).capabilities.includes(verifiedExportProtocol))
     return failure(409,'shared_export_incompatible','Update the team server to support verified project exports.');
   }
   if(authority){generation=++this.generation;this.requests.abort();this.requests=new AbortController();}
   let signal=this.requests.signal;
   const path=url.pathname;
   let revision=this.grants.revision?.();
   const current=()=>!retired()&&this.grants.revision?.()===revision;
   let grant=await this.grants.read();
   if(!sameGrant(currentGrant,grant))throw new SharedSessionChanged();
   if(!grant&&!publicPosts.has(path))return failure(401,'shared_session_required','Sign in to this team server.');
   let body:Uint8Array|string|undefined=request.body?await boundedBody(request.body,maxTransferBytes):undefined;
   const revokeCurrent=path==='/v1/me/sessions/revoke-all'&&body!==undefined&&JSON.parse(new TextDecoder().decode(body as Uint8Array)).includeCurrent===true;
   if(loginPaths.has(path)){
    const value=JSON.parse(new TextDecoder().decode(body as Uint8Array));
    if(!value||typeof value!=='object'||Array.isArray(value))return failure(400,'invalid_login','Enter valid account details.');
    body=JSON.stringify({...value,sessionMode:'bearer'});grant=null;
   }
   if(path==='/v1/auth/refresh'||path==='/v1/auth/logout')body=JSON.stringify({refreshToken:grant!.refreshToken});
   if(!current()||checked!==this.handshake||staleRead())throw new SharedSessionChanged();
   const bootstrap=path==='/v1/auth/bootstrap';
   let response=await this.send(bootstrap?'/v1/desktop/session/bootstrap':path+url.search,bootstrap?'GET':request.method,bootstrap?undefined:body,request,grant,signal);
   if(!current()){await response.body?.cancel();throw new SharedSessionChanged();}
   // Retry bootstrap or an explicitly rejected logout only. Never replay a write after a network error.
   if((bootstrap||path==='/v1/auth/logout')&&response.status===401&&grant){
    this.invalidateDocuments();
    await response.body?.cancel();
    if(!current()||!sameGrant(currentGrant,await this.grants.read())||!current())throw new SharedSessionChanged();
    this.retireTransfers();
    generation=++this.generation;this.requests.abort();this.requests=new AbortController();signal=this.requests.signal;
    const refreshed=await this.refreshForBootstrap(grant,request,signal,generation);
    if(!refreshed)return failure(401,'shared_session_expired','Sign in again to this team server.');
    currentGrant=refreshed;
    revision=this.grants.revision?.();
    response=bootstrap
     ?await this.send('/v1/desktop/session/bootstrap','GET',undefined,request,refreshed,signal)
     :await this.send('/v1/auth/logout','POST',JSON.stringify({refreshToken:refreshed.refreshToken}),request,refreshed,signal);
   }
   if(!current()||!sameGrant(currentGrant,await this.grants.read())||!current()){
    await response.body?.cancel();throw new SharedSessionChanged();
   }
   if([401,403,404,409].includes(response.status))this.invalidateDocuments();
   if(response.ok&&staleRead()){
    await response.body?.cancel();
    return failure(409,'shared_session_changed','Document access changed. Reload the current view.');
   }
   if(this.offline&&response.ok){
    // Do not mix an offline snapshot with reconnected data. Reload after live authorization.
    await response.body?.cancel();this.invalidateDocuments();
    return failure(409,'shared_reconnected','Connection restored. Reloading authorised server data.');
   }
   if(authority){
    const removed=request.method==='DELETE'?deleteSession.exec(path)?.[1]:undefined;
    const revocation=response.ok&&(path==='/v1/auth/password/change'||revokeCurrent||Boolean(removed));
    let payload:Record<string,unknown>;
    try{payload=await responseJson(response);}
    catch(error){
     if(revocation)await this.replaceGrant(currentGrant,null,generation);
     throw error;
    }
    if(!current())throw new SharedSessionChanged();
    if(logout){
     // A successful HTTP status alone does not prove remote revocation.
     // Never let an upstream error masquerade as a local missing grant.
     if(!response.ok||payload?.error!=null||!z.object({ok:z.literal(true)}).safeParse(payload?.data).success)
      return failure(response.ok?502:response.status,'shared_logout_pending','Sign-out was not confirmed. Retry sign-out.');
     await this.replaceGrant(currentGrant,null,generation);
     return json({data:{ok:true},meta:null,error:null});
    }
    if(response.ok&&(loginPaths.has(path)||path==='/v1/auth/refresh'||path==='/v1/me/workspaces/switch')){
     const data=z.object({accessToken:z.string(),refreshToken:z.string()}).passthrough().parse(payload.data);
     await this.replaceGrant(currentGrant,sharedGrantSchema.parse({accessToken:data.accessToken,refreshToken:data.refreshToken}),generation);
     const {accessToken:_a,refreshToken:_r,...publicData}=data;payload.data=publicData;
    }else if(revocation||(path==='/v1/auth/refresh'&&[401,403].includes(response.status))){
     // Legacy servers did not distinguish self-revocation. Keep a grant
     // only if this authenticated response identifies a different session.
     const receipt=z.object({sessionId:z.string().guid(),current:z.literal(false),revoked:z.literal(true)}).safeParse(payload?.data);
     if(!removed||!receipt.success||receipt.data.sessionId.toLowerCase()!==removed.toLowerCase())
      await this.replaceGrant(currentGrant,null,generation);
    }
    if(retired())throw new SharedSessionChanged();
    return json(payload,response.status);
   }
   const headers=new Headers({'cache-control':'no-store'});for(const name of ['content-type','content-disposition','retry-after']){const value=response.headers.get(name);if(value)headers.set(name,value);}
   // Only file identity is public to the shared renderer. The local native
   // grant and all unrelated upstream headers stay behind the transport.
   if(response.status===200&&request.method==='GET'&&/^\/v1\/projects\/[0-9a-f-]{36}\/documents\/[0-9a-f-]{36}\/file$/i.test(path)){
    for(const name of ['x-orchestra-document-version','x-orchestra-document-sha256']){
     const value=response.headers.get(name);if(value)headers.set(name,value);
    }
   }
   if(response.ok&&request.method!=='GET'&&!['/v1/auth/bootstrap','/v1/me/web-vitals'].includes(path))this.invalidateDocuments();
   if(metadata&&response.ok){
    for(const earlier of this.metadataReads){
     if(earlier===metadata)break;
     if(earlier.key===metadata.key)earlier.superseded=true;
    }
    // A live replacement retires the old snapshot even if the replacement
    // itself is chunked, too large, interrupted or ineligible for caching.
    this.cache.evict(metadata.key);
    if(!response.body)return new Response(null,{status:response.status,headers});
    // Fence the whole metadata body, independent of cache policy and wire
    // framing. File downloads and event streams stay on the streaming path.
    const bytes=await boundedBody(response.body,maxTransferBytes);
    if(!current()||staleRead())return failure(409,'shared_session_changed','Document access changed. Reload the current view.');
    if(this.offline){
     this.invalidateDocuments();
     return failure(409,'shared_reconnected','Connection restored. Reloading authorised server data.');
    }
    const length=response.headers.get('content-length')??'';
    if(response.status===200&&this.cache.canStore(metadata.key)&&/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')&&
       /^\d+$/.test(length)&&Number(length)===bytes.byteLength&&bytes.byteLength>0&&bytes.byteLength<=maxCacheEntryBytes){
     this.cache.put(metadata.key,new TextDecoder().decode(bytes));
    }
    return new Response(bytes,{status:response.status,headers});
   }
   return new Response(guardedStream(response.body,signal,current),{status:response.status,headers});
  }catch(error){
   if(error instanceof SharedSessionChanged){
    if(!retired()){this.retireTransfers();this.invalidateDocuments();}
    return failure(409,'shared_session_changed','Workspace or session changed. Reload the current view.');
   }
   if(retired()||staleRead()||(checked&&checked!==this.handshake))return failure(409,'shared_session_changed','Workspace or session changed. Reload the current view.');
   if(checked===this.handshake)this.handshake=undefined;
   if(error instanceof SharedNetworkUnavailable&&!request.signal.aborted&&request.method==='GET'&&
      !this.logoutIdentity&&this.grants.revision?.()===startRevision){
    const cached=this.cache.get(url.pathname+url.search);
    if(cached){this.offline=true;this.cacheEvents?.onOffline(true);return new Response(cached.body,{headers:{'content-type':'application/json','cache-control':'no-store','x-orchestra-offline':'read-only'}});}
   }else if(!(error instanceof SharedNetworkUnavailable))this.invalidateDocuments();
   return failure(503,'shared_request_failed','The team server request was not confirmed. Check the connection and saved state before retrying.');
  }finally{
   if(metadata)this.metadataReads.delete(metadata);
  }
 }
 private async refreshForBootstrap(grant:SharedGrant,request:Request,signal:AbortSignal,generation:number){
  const response=await this.send('/v1/auth/refresh','POST',JSON.stringify({refreshToken:grant.refreshToken}),request,null,signal);
  if(this.closed||generation!==this.generation){await response.body?.cancel();throw new Error('Session changed');}
  if([401,403].includes(response.status)){await this.replaceGrant(grant,null,generation);await response.body?.cancel();return null;}
  if(!response.ok)throw new Error('Refresh unavailable');
  const data=z.object({accessToken:z.string(),refreshToken:z.string()}).passthrough().parse((await responseJson(response)).data);
  if(this.closed||generation!==this.generation)throw new Error('Session changed');
  const next:SharedGrant=sharedGrantSchema.parse({accessToken:data.accessToken,refreshToken:data.refreshToken});
  if(this.retryOnly(grant))next.logoutPending=true;
  await this.replaceGrant(grant,next,generation);return next;
 }
}
