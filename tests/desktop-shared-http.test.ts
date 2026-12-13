import {describe,it,expect,vi} from 'vitest';
import {SharedHttp,isSharedRoute,type SharedGrant} from '../apps/desktop/src/shared-http.js';
const id='11111111-1111-4111-8111-111111111111';
it('admits only scoped shared provider operations, not OAuth callbacks or token administration',()=>{
 for(const [method,path] of [
  ['GET','/v1/github/install-url'],['GET','/v1/github/installations'],
  ['GET',`/v1/github/installations/${id}/repositories`],
  ['GET',`/v1/projects/${id}/github`],['GET',`/v1/projects/${id}/github/status`],
  ['POST',`/v1/projects/${id}/github/repositories/link`],
  ['POST',`/v1/projects/${id}/github/repositories/${id}/archive`],
  ['POST',`/v1/projects/${id}/github/backfill`],
  ['POST',`/v1/projects/${id}/connectors/slack/connect`],
  ['POST',`/v1/projects/${id}/connectors/gmail/connect`],
  ['POST',`/v1/projects/${id}/connectors/google-drive/connect`],
  ['POST',`/v1/projects/${id}/connectors/google-drive/disconnect`],
  ['POST',`/v1/projects/${id}/connectors/google-drive/sync`],
  ['GET',`/v1/projects/${id}/connectors/google-drive/status`],
  ['GET',`/v1/projects/${id}/connectors/google-drive/files`],
  ['GET',`/v1/projects/${id}/connectors/google-drive/sync-roots/candidates`],
  ['PATCH',`/v1/projects/${id}/connectors/google-drive/sync-roots`],
  ['POST',`/v1/projects/${id}/connectors/${id}/sync`],
  ['POST',`/v1/projects/${id}/connectors/${id}/revoke`],
 ])expect(isSharedRoute(method!,path!),`${method} ${path}`).toBe(true);
 for(const [method,path] of [
  ['POST','/v1/github/installations'],['GET','/v1/github/callback'],
  ['GET','/v1/oauth/slack/callback'],['POST','/v1/mcp/tokens'],
  ['POST',`/v1/projects/${id}/connectors/unknown/connect`],
  ['POST',`/v1/projects/not-a-uuid/github/backfill`],
  ['GET',`/v1/github/installations/${id}/tokens`],
  ['DELETE',`/v1/github/installations/${id}/repositories`],
 ])expect(isSharedRoute(method!,path!),`${method} ${path}`).toBe(false);
});
const manifest={product:'orchestra',protocol:1,minClientProtocol:1,maxClientProtocol:1,serverId:id,mode:'self-hosted',capabilities:['bearer-sessions-v1'],offlineCache:{enabled:false}};
const connection={id,name:'Synthetic team',origin:'https://team.invalid',serverId:id};
function setup(initial:SharedGrant|null=null){
 let saved=initial;const calls:{url:string;init:RequestInit}[]=[];
 const response=vi.fn(async(url:string,init:RequestInit)=>{
  calls.push({url,init});
  if(url.endsWith('/manifest'))return Response.json({data:manifest});
  if(url.endsWith('/login')||url.endsWith('/refresh'))return Response.json({data:{accessToken:'synthetic-access',refreshToken:'synthetic-refresh',user:{id}},error:null},{headers:{'set-cookie':'secret=must-not-forward'}});
  return Response.json({data:{ok:true},error:null});
 });
 const transport=new SharedHttp(connection,{read:async()=>saved,write:async grant=>{saved=grant;}},response);
 return {transport,calls,response,saved:()=>saved};
}
const request=(path:string,method='GET',body?:unknown,headers?:Record<string,string>)=>new Request('orchestra://app'+path,{method,headers:body?{'content-type':'application/json',...headers}:headers,body:body?JSON.stringify(body):undefined});
function deferred<T>(){
 let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}
describe('shared main-process session boundary',()=>{
 it('serves only opted-in, same-session document snapshots on connection loss, then purges on reconnect',async()=>{
  let offline=false;const invalidated=vi.fn(),state=vi.fn();
  const network=vi.fn(async(url:string)=>{
   if(offline)throw new Error('offline');
   if(url.endsWith('/manifest'))return Response.json({data:{...manifest,offlineCache:{enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096}}});
   const body=JSON.stringify({data:[{id,title:'Synthetic evidence'}]});return new Response(body,{headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body))}});
  });
  const transport=new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},network,{invalidateView:invalidated,onOffline:state});
  const path=`/v1/projects/${id}/documents`;
  expect((await transport.handle(request(path))).status).toBe(200);offline=true;
  const cached=await transport.handle(request(path));expect(cached.status).toBe(200);expect(cached.headers.get('x-orchestra-offline')).toBe('read-only');expect(await cached.json()).toMatchObject({data:[{title:'Synthetic evidence'}]});expect(state).toHaveBeenCalledWith(true);
  expect((await transport.handle(request('/v1/auth/bootstrap','POST',{}))).status).toBe(503);
  expect((await transport.handle(request(path,'POST',{}))).status).toBe(403);
  offline=false;expect((await transport.handle(request(path))).status).toBe(409);expect(invalidated).toHaveBeenCalledOnce();
  expect((await transport.handle(request(path))).status).toBe(200);transport.close();
 });
 it.each(['wake','failed wake','close'] as const)('retires a delayed manifest on %s before dispatch or policy changes',async action=>{
  const first=deferred<Response>();
  const started=deferred<void>();
  let offline=false,handshakes=0,dispatched=0,firstSignal:AbortSignal|null=null;
  const write=vi.fn(async()=>{});
  const http=new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write},async(url,init)=>{
   if(url.endsWith('/manifest')){
    if(++handshakes===1){firstSignal=init.signal??null;started.resolve();return first.promise;}
    return Response.json({data:manifest});
   }
   dispatched++;
   if(offline)throw new Error('offline fixture');
   return new Response('{"data":[]}',{headers:{'content-type':'application/json','content-length':'11'}});
  },{invalidateView:vi.fn(),onOffline:vi.fn()});
  try{
   const path=`/v1/projects/${id}/documents`;
   const pending=http.handle(action==='close'?request('/v1/auth/logout','POST',{}):request('/v1/me/profile'));
   await started.promise;
   if(action==='close'){http.close();http.revalidate();}
   else{
    http.revalidate();
    expect((await http.handle(request(path))).status).toBe(200);
    expect(handshakes).toBe(2);
   }
   if(action==='failed wake')first.reject(new Error('late network failure'));
   else first.resolve(Response.json({data:{...manifest,offlineCache:{enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096}}}));
   expect((await pending).status).toBe(409);
   expect((firstSignal as AbortSignal|null)?.aborted).toBe(true);
   expect(dispatched).toBe(action==='close'?0:1);
   expect(write).not.toHaveBeenCalled();
   if(action==='close'){
    expect((await http.handle(request('/v1/auth/refresh','POST',{}))).status).toBe(409);
    expect(handshakes).toBe(1);
   }else{
    expect((await http.handle(request(path))).status).toBe(200);
    expect(handshakes).toBe(2);
    offline=true;
    expect((await http.handle(request(path))).status).toBe(503);
   }
  }finally{http.close();}
 });
 it('checks again after the grant read and before sending a queued write',async()=>{
  const started=deferred<void>(),release=deferred<void>();
  const network=vi.fn(async()=>Response.json({data:manifest}));
  let reads=0;
  const http=new SharedHttp(connection,{read:async()=>{
   if(++reads===2){started.resolve();await release.promise;}
   return {accessToken:'a',refreshToken:'r'};
  },write:vi.fn()},network);
  try{
   const pending=http.handle(request('/v1/auth/logout','POST',{}));
   await started.promise;http.revalidate();release.resolve();
   expect((await pending).status).toBe(409);
   expect(network).toHaveBeenCalledTimes(1);
  }finally{http.close();}
 });
 it('never caches a disabled policy',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});const path=`/v1/projects/${id}/documents`;
  await s.transport.handle(request(path));s.response.mockRejectedValue(new Error('offline'));
  expect((await s.transport.handle(request(path))).status).toBe(503);s.transport.close();
 });
 it('drops snapshots and requires another handshake after native wake/revalidation',async()=>{
  let offline=false;const network=vi.fn(async(url:string)=>{
   if(offline)throw new Error('offline');
   if(url.endsWith('/manifest'))return Response.json({data:{...manifest,offlineCache:{enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096}}});
   return new Response('{"data":[]}',{headers:{'content-type':'application/json','content-length':'11'}});
  });
  const invalidateView=vi.fn();const transport=new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},network,{invalidateView,onOffline:()=>{}});
  const path=`/v1/projects/${id}/documents`;await transport.handle(request(path));offline=true;expect((await transport.handle(request(path))).status).toBe(200);
  transport.revalidate();expect(invalidateView).toHaveBeenCalledOnce();expect((await transport.handle(request(path))).status).toBe(503);
  offline=false;expect((await transport.handle(request(path))).status).toBe(200);transport.close();
 });
 it.each([401,403,404,409])('purges on a live %s, including after an offline snapshot was displayed',async status=>{
  let mode='live';const invalidateView=vi.fn();
  const transport=new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},async url=>{
   if(mode==='offline')throw new Error('offline');
   if(url.endsWith('/manifest'))return Response.json({data:{...manifest,offlineCache:{enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096}}});
   return new Response('{"data":[]}',{status:mode==='denied'?status:200,headers:{'content-type':'application/json','content-length':'11'}});
  },{invalidateView,onOffline:()=>{}});
  const path=`/v1/projects/${id}/documents`;await transport.handle(request(path));mode='offline';expect((await transport.handle(request(path))).status).toBe(200);
  mode='denied';expect((await transport.handle(request(path))).status).toBe(status);expect(invalidateView).toHaveBeenCalledOnce();
  mode='offline';expect((await transport.handle(request(path))).status).toBe(503);transport.close();
 });
 it.each([401,403,404,409,200])('retires a delayed metadata response after a live %s invalidation',async status=>{
  const path=`/v1/projects/${id}/documents`;
  const text=JSON.stringify({data:[{id,title:'Superseded fixture'}]});
  const headers={'content-type':'application/json','content-length':String(Buffer.byteLength(text))};
  let delayed=false,offline=false;
  let release!:()=>void,started!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const reading=new Promise<void>(resolve=>{started=resolve;});
  const transport=new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},async url=>{
   if(offline)throw new Error('offline');
   if(url.endsWith('/manifest'))return Response.json({data:{...manifest,offlineCache:{enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096}}});
   if(!url.endsWith(path))return Response.json({data:null},{status});
   if(!delayed)return new Response(text,{headers});
   if(status===404||status===401){
    started();await gate;
    return new Response(text,{headers});
   }
   // Hold the body after response headers and the initial generation check.
   return new Response(new ReadableStream({
    async pull(controller){started();await gate;controller.enqueue(new TextEncoder().encode(text));controller.close();}
   },{highWaterMark:0}),{headers});
  },{invalidateView:vi.fn(),onOffline:vi.fn()});
  try{
   expect((await transport.handle(request(path))).status).toBe(200);
   delayed=true;
   const pending=transport.handle(request(path));
   await reading;
   const other=status===200?request(`/v1/projects/${id}/connectors/google-drive/disconnect`,'POST',{}):request(path+'/'+id);
   expect((await transport.handle(other)).status).toBe(status);
   release();
   const stale=await pending;
   expect(stale.status).toBe(409);
   expect(await stale.text()).not.toContain('Superseded fixture');
   offline=true;
   const cached=await transport.handle(request(path));
   expect(cached.status).toBe(503);
   expect(cached.headers.get('x-orchestra-offline')).toBeNull();
  }finally{release();transport.close();}
 });
 const documents=`/v1/projects/${id}/documents`;
 const enabled={enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096};
 const live=(network:(url:string)=>Promise<Response>,cache=true)=>new SharedHttp(connection,
  {read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},
  async url=>url.endsWith('/manifest')?Response.json({data:{...manifest,offlineCache:cache?enabled:{enabled:false}}}):network(url),
  {invalidateView:vi.fn(),onOffline:vi.fn()});
 const metadata=(text:string)=>new Response(text,{headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(text))}});

 for(const mode of ['disabled','chunked','uncacheable'] as const){
  it.each([403,404,409,200])('withholds a delayed '+mode+' metadata body after a live %s',async status=>{
   const path=mode==='disabled'?documents:documents+'/'+id;
   const body=JSON.stringify({data:{title:'Superseded metadata'}});
   let release!:()=>void,reading!:()=>void;
   const gate=new Promise<void>(resolve=>{release=resolve;});
   const started=new Promise<void>(resolve=>{reading=resolve;});
   const http=live(async url=>{
    if(!url.endsWith(path))return Response.json({data:null},{status});
    const headers=new Headers({'content-type':mode==='uncacheable'?'text/plain':'application/json'});
    if(mode!=='chunked')headers.set('content-length',String(Buffer.byteLength(body)));
    return new Response(new ReadableStream<Uint8Array>({
     async pull(controller){reading();await gate;controller.enqueue(new TextEncoder().encode(body));controller.close();}
    },{highWaterMark:0}),{headers});
   },mode!=='disabled');
   try{
    // Consume as a renderer would, including if the transport hands back
    // a raw stream immediately after receiving response headers.
    const pending=http.handle(request(path)).then(async result=>({status:result.status,text:await result.text()}));
    await started;
    const change=status===200?request(`/v1/projects/${id}/connectors/google-drive/disconnect`,'POST',{}):
     request(path===documents?documents+'/'+id:documents);
    expect((await http.handle(change)).status).toBe(status);
    release();
    const result=await pending;
    expect(result.text).not.toContain('Superseded metadata');
    expect(result.status).toBe(409);
   }finally{release();http.close();}
  });
 }
 it.each(['chunked','non-JSON','over-limit','invalid-length'])('evicts only the replaced URL when its newer 200 is %s',async mode=>{
  let offline=false,replace=false;
  const previous=JSON.stringify({data:{title:'Old document'}});
  const current=JSON.stringify({data:{title:mode==='over-limit'?'x'.repeat(1024*1024):'Current document'}});
  const http=live(async url=>{
   if(offline)throw new Error('offline');
   if(!url.endsWith(documents))return metadata('{"data":"other page"}');
   if(!replace)return metadata(previous);
   const headers=new Headers({'content-type':mode==='non-JSON'?'text/plain':'application/json'});
   if(mode!=='chunked')headers.set('content-length',mode==='invalid-length'?'0':String(Buffer.byteLength(current)));
   return new Response(current,{headers});
  });
  try{
   expect(await (await http.handle(request(documents))).text()).toBe(previous);
   const other=documents+'?page=2';
   expect((await http.handle(request(other))).status).toBe(200);
   replace=true;
   expect(await (await http.handle(request(documents))).text()).toBe(current);
   offline=true;
   const stale=await http.handle(request(documents));
   expect(stale.status).toBe(503);
   expect(await stale.text()).not.toContain('Old document');
   const retained=await http.handle(request(other));
   expect(retained.headers.get('x-orchestra-offline')).toBe('read-only');
   expect(await retained.json()).toEqual({data:'other page'});
  }finally{http.close();}
 });
 it('cannot put an earlier delayed response back after an uncacheable replacement',async()=>{
  let release!:()=>void,reading!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{reading=resolve;});
  let call=0;
  const http=live(async()=>{
   if(++call===1){
    const bytes=new TextEncoder().encode('{"data":"old"}');
    return new Response(new ReadableStream<Uint8Array>({
     async pull(controller){reading();await gate;controller.enqueue(bytes);controller.close();}
    },{highWaterMark:0}),{headers:{'content-type':'application/json','content-length':String(bytes.byteLength)}});
   }
   if(call===2)return Response.json({data:'new'});
   throw new Error('offline');
  });
  try{
   const earlier=http.handle(request(documents));
   await started;
   expect(await (await http.handle(request(documents))).json()).toEqual({data:'new'});
   release();
   const superseded=await earlier;
   expect(superseded.status).toBe(409);
   expect((await http.handle(request(documents))).status).toBe(503);
  }finally{release();http.close();}
 });
 it('accepts a chunked document well over the cache entry limit without retaining it',async()=>{
  const body=JSON.stringify({data:'e'.repeat(1024*1024+100)});
  let offline=false;
  const http=live(async()=>{
   if(offline)throw new Error('offline');
   return new Response(body,{headers:{'content-type':'application/json'}});
  });
  try{
   expect(await (await http.handle(request(documents))).text()).toBe(body);
   offline=true;
   expect((await http.handle(request(documents))).status).toBe(503);
  }finally{http.close();}
 });
 it('cancels an oversized metadata response despite a misleading Content-Length',async()=>{
  const cancel=vi.fn();
  const http=live(async()=>new Response(new ReadableStream<Uint8Array>({
   pull(controller){controller.enqueue(new Uint8Array(55*1024*1024+1));},cancel
  },{highWaterMark:0}),{headers:{'content-type':'application/json','content-length':'1'}}),false);
  try{
   const response=await http.handle(request(documents));
   expect(response.status).toBe(503);
   expect(cancel).toHaveBeenCalledOnce();
  }finally{http.close();}
 });
 it('forwards the exact bytes and operation ID of a signed multipart upload once',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});
  const raw=Buffer.from('--example\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\ntext\r\n--example--\r\n');
  const req=new Request('orchestra://app'+documents+'/upload',{method:'POST',
   headers:{'content-type':'multipart/form-data; boundary=example','x-idempotency-key':id},body:raw});
  try{
   expect((await s.transport.handle(req)).status).toBe(200);
   const posts=s.calls.filter(call=>call.init.method==='POST');
   expect(posts).toHaveLength(1);
   expect(Buffer.from(posts[0]!.init.body as Uint8Array)).toEqual(raw);
   expect(new Headers(posts[0]!.init.headers).get('x-idempotency-key')).toBe(id);
  }finally{s.transport.close();}
 });
 it('leaves file downloads streaming without collecting their bodies as metadata',async()=>{
  let pulls=0;
  const http=live(async()=>new Response(new ReadableStream<Uint8Array>({
   pull(controller){controller.enqueue(Uint8Array.of(++pulls));if(pulls===2)controller.close();}
  },{highWaterMark:0}),{headers:{'content-type':'application/octet-stream'}}));
  try{
   const download=await http.handle(request(documents+'/'+id+'/file'));
   expect(download.status).toBe(200);
   expect(pulls).toBe(0);
   const reader=download.body!.getReader();
   expect((await reader.read()).value).toEqual(Uint8Array.of(1));
   expect((await reader.read()).value).toEqual(Uint8Array.of(2));
  }finally{http.close();}
 });
 it('handshakes before login, forces bearer and removes grants and cookies from renderer responses',async()=>{
  const s=setup();const result=await s.transport.handle(request('/v1/auth/login','POST',{email:'test@example.invalid',password:'synthetic-test-password',sessionMode:'browser'},{cookie:'local=secret',authorization:'Bearer local-owner','x-orchestra-local-token':'local-token'}));
  expect(result.status).toBe(200);expect(await result.json()).toEqual({data:{user:{id}},error:null});
  expect(result.headers.get('set-cookie')).toBeNull();expect(result.headers.get('cache-control')).toBe('no-store');
  expect(s.calls.map(c=>c.url)).toEqual([connection.origin+'/v1/desktop/manifest',connection.origin+'/v1/auth/login']);
  const sent=s.calls[1]!.init;expect(JSON.parse(String(sent.body)).sessionMode).toBe('bearer');
  expect(new Headers(sent.headers).get('authorization')).toBeNull();expect(new Headers(sent.headers).has('cookie')).toBe(false);expect(new Headers(sent.headers).has('x-orchestra-local-token')).toBe(false);
  expect(sent.redirect).toBe('error');expect(sent.credentials).toBe('omit');expect(s.saved()?.accessToken).toBe('synthetic-access');
 });
 it('will not send an existing grant when the server identity changes',async()=>{
  const s=setup({accessToken:'synthetic-access',refreshToken:'synthetic-refresh'});s.response.mockImplementationOnce(async()=>Response.json({data:{...manifest,serverId:'22222222-2222-4222-8222-222222222222'}}));
  expect((await s.transport.handle(request('/v1/auth/bootstrap','POST',{sessionMode:'browser'}))).status).toBe(503);expect(s.response).toHaveBeenCalledTimes(1);
 });
 it('maps browser bootstrap to the authorized native bootstrap without sending browser tokens',async()=>{
  const s=setup({accessToken:'synthetic-access',refreshToken:'synthetic-refresh'});const result=await s.transport.handle(request('/v1/auth/bootstrap','POST',{sessionMode:'browser'}));
  expect(result.status).toBe(200);expect(s.calls[1]!.url).toBe(connection.origin+'/v1/desktop/session/bootstrap');expect(s.calls[1]!.init.method).toBe('GET');expect(new Headers(s.calls[1]!.init.headers).get('authorization')).toBe('Bearer synthetic-access');
 });
 it('serializes refresh and supplies only its own saved grant',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});
  const [a,b]=await Promise.all([s.transport.handle(request('/v1/auth/refresh','POST',{refreshToken:'injected'})),s.transport.handle(request('/v1/auth/refresh','POST',{}))]);
  expect(a.status).toBe(200);expect(b.status).toBe(200);expect(s.calls.filter(c=>c.url.endsWith('/refresh')).map(c=>JSON.parse(String(c.init.body)).refreshToken)).toEqual(['r','synthetic-refresh']);
  expect(JSON.stringify(await a.json())).not.toContain('synthetic-refresh');
 });
 it('requires authentication, denies arbitrary network paths and local native authority',async()=>{
  const s=setup();expect((await s.transport.handle(request('/v1/me/profile'))).status).toBe(401);
  for(const path of ['/v1/admin/export','/v1/mcp/tokens','/v1/projects/'+id+'/native/import','/v1/auth/unknown','/v1/auth/login/extra'])expect((await s.transport.handle(request(path,'POST',{}))).status).toBe(403);
  expect((await s.transport.handle(new Request('https://evil.invalid/v1/auth/login',{method:'POST'}))).status).toBe(403);
 });
 it('does not clear a grant or report logout success during an outage',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});s.response.mockImplementation(async url=>{if(url.endsWith('/manifest'))return Response.json({data:manifest});throw new Error('offline');});
  expect((await s.transport.handle(request('/v1/auth/logout','POST',{}))).status).toBe(503);expect(s.saved()).not.toBeNull();
 });
 it('retains the current grant when revoking only other sessions',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});
  expect((await s.transport.handle(request('/v1/me/sessions/revoke-all','POST',{includeCurrent:false}))).status).toBe(200);
  expect(s.saved()).toEqual({accessToken:'a',refreshToken:'r'});
 });
 it('revokes an expired session by refreshing after an explicit authorization rejection',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});let attempts=0;
  s.response.mockImplementation(async(url,init)=>{
   s.calls.push({url,init});
   if(url.endsWith('/manifest'))return Response.json({data:manifest});
   if(url.endsWith('/refresh'))return Response.json({data:{accessToken:'new-access',refreshToken:'new-refresh'}});
   if(url.endsWith('/logout'))return ++attempts===1?Response.json({error:{code:'expired'}},{status:401}):Response.json({data:{ok:true}});
   throw new Error('Unexpected request');
  });
  expect((await s.transport.handle(request('/v1/auth/logout','POST',{}))).status).toBe(200);
  expect(attempts).toBe(2);expect(s.saved()).toBeNull();
  const logout=s.calls.filter(c=>c.url.endsWith('/logout'))[1]!;
  expect(JSON.parse(String(logout.init.body))).toEqual({refreshToken:'new-refresh'});
  expect(new Headers(logout.init.headers).get('authorization')).toBe('Bearer new-access');
 });
 it('clears revoked refresh grants and preserves server authorization failures',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});s.response.mockImplementation(async url=>url.endsWith('/manifest')?Response.json({data:manifest}):Response.json({error:{code:'session_revoked',message:'Sign in again'}},{status:401}));
  expect((await s.transport.handle(request('/v1/auth/refresh','POST',{}))).status).toBe(401);expect(s.saved()).toBeNull();
 });
 it('passes SSE incrementally and never treats transport errors as empty data',async()=>{
  const s=setup({accessToken:'a',refreshToken:'r'});s.response.mockImplementation(async url=>url.endsWith('/manifest')?Response.json({data:manifest}):new Response('data: first\n\ndata: second\n\n',{headers:{'content-type':'text/event-stream'}}));
  const result=await s.transport.handle(request('/v1/projects/'+id+'/socrates/messages/stream/v1','POST',{question:'test'}));
  expect(result.status).toBe(200);expect(result.headers.get('content-type')).toContain('text/event-stream');expect(await result.text()).toContain('data: second');
 });
});

it('exposes version and checksum only on successful shared file reads, never the native grant', async () => {
 const path = `/v1/projects/${id}/documents/${id}/file?versionId=${id}`;
 let denied = false;
 const network = vi.fn(async (url: string) => {
  if(url.endsWith('/manifest')) return Response.json({data:manifest});
  return new Response('synthetic',{status:denied?403:200,headers:{
   'x-orchestra-document-version':id,'x-orchestra-document-sha256':'a'.repeat(64),
   'x-orchestra-document-grant':'b'.repeat(64),'set-cookie':'never=forward'
  }});
 });
 const transport = new SharedHttp(connection,{read:async()=>({accessToken:'a',refreshToken:'r'}),write:async()=>{}},network);
 try {
  const response = await transport.handle(request(path));
  expect(response.status).toBe(200);
  expect(response.headers.get('x-orchestra-document-version')).toBe(id);
  expect(response.headers.get('x-orchestra-document-sha256')).toBe('a'.repeat(64));
  expect(response.headers.has('x-orchestra-document-grant')).toBe(false);
  expect(response.headers.has('set-cookie')).toBe(false);
  const other = await transport.handle(request('/v1/me/profile'));
  denied=true;
  const refused = await transport.handle(request(path));
  for(const result of [other,refused]) for(const name of ['version','sha256','grant'])
   expect(result.headers.has('x-orchestra-document-'+name)).toBe(false);
 } finally {transport.close();}
});

describe('native owner for pending transfers, revocation and response release',()=>{
 const original={accessToken:'manager-A',refreshToken:'matching-refresh-A'};
 const changed={accessToken:'manager-B',refreshToken:'matching-refresh-B'};
 const other='22222222-2222-4222-8222-222222222222';
 it.each(['login','logout','refresh','switch','wake','close','bootstrap refresh'] as const)(
  'retires native sessions synchronously at %s and never reuses a previous pin',async action=>{
   const s=setup(original),pin=await s.transport.transferSession();
   try{
    const stop=vi.fn();pin.signal.addEventListener('abort',stop);
    if(action==='wake')s.transport.revalidate();
    else if(action==='close')s.transport.close();
    else{
     if(action==='bootstrap refresh'){
      let calls=0;
      s.response.mockImplementation(async url=>{
       if(url.endsWith('/manifest'))return Response.json({data:manifest});
       if(url.endsWith('/bootstrap')&&++calls===1)return Response.json({error:{}},{status:401});
       return Response.json({data:changed});
      });
     }
     const path=action==='switch'?'/v1/me/workspaces/switch':'/v1/auth/'+(action==='bootstrap refresh'?'bootstrap':action);
     if(action==='switch')s.response.mockImplementation(async url=>Response.json({data:url.endsWith('/manifest')?manifest:changed}));
     const result=s.transport.handle(request(path,'POST',{}));
     if(action!=='bootstrap refresh')expect(stop).toHaveBeenCalledOnce();
     expect((await result).status).toBe(200);
    }
    expect(stop).toHaveBeenCalledOnce();
    await expect(pin.verify()).rejects.toThrow();
    if(!['logout','close'].includes(action))expect((await s.transport.transferSession()).signal.aborted).toBe(false);
   }finally{s.transport.close();}
  });
 it.each(['password','current','unknown','other','wrong receipt'] as const)(
  'holds and retires a private read across %s revocation and preserves only a proven different session',async action=>{
   const s=setup(original),read=deferred<Response>(),started=deferred<void>();
   const receipt={revoked:true,sessionId:action==='wrong receipt'?other:id,
    ...(action==='unknown'?{}:{current:action==='current'})};
   s.response.mockImplementation(async url=>{
    if(url.endsWith('/manifest'))return Response.json({data:manifest});
    if(url.endsWith('/profile')){started.resolve();return read.promise;}
    return Response.json({data:action==='password'?{changed:true,sessionsRevoked:true}:receipt});
   });
   try{
    const pending=s.transport.handle(request('/v1/me/profile'));
    await started.promise;
    const path=action==='password'?'/v1/auth/password/change':'/v1/me/sessions/'+id;
    const change=await s.transport.handle(request(path,action==='password'?'POST':'DELETE',action==='password'?{}:undefined));
    expect(change.status).toBe(200);
    read.resolve(Response.json({data:{title:'Private A'}}));
    const result=await pending;
    expect(result.status).toBe(409);expect(await result.text()).not.toContain('Private A');
    expect(s.saved()).toEqual(action==='other'?original:null);
   }finally{s.transport.close();}
  });
 it('preserves the exact prior grant when a password change is rejected',async()=>{
  const s=setup(original);
  s.response.mockImplementation(async url=>url.endsWith('/manifest')?Response.json({data:manifest}):Response.json({error:{code:'denied'}},{status:403}));
  try{
   expect((await s.transport.handle(request('/v1/auth/password/change','POST',{}))).status).toBe(403);
   expect(s.saved()).toEqual(original);
  }finally{s.transport.close();}
 });
 it('withholds a later body chunk after session retirement even if the network ignores cancellation',async()=>{
  const s=setup(original),release=deferred<void>();
  s.response.mockImplementation(async url=>{
   if(url.endsWith('/manifest'))return Response.json({data:manifest});
   if(url.endsWith('/profile'))return new Response(new ReadableStream<Uint8Array>({
    async pull(controller){await release.promise;controller.enqueue(new TextEncoder().encode('Late private body'));controller.close();}
   },{highWaterMark:0}));
   return Response.json({data:{changed:true,sessionsRevoked:true}});
  });
  try{
   const response=await s.transport.handle(request('/v1/me/profile'));
   const text=response.text().catch(()=>null);
   await s.transport.handle(request('/v1/auth/password/change','POST',{}));
   release.resolve();expect(await text).toBeNull();
  }finally{s.transport.close();}
 });
 it('blocks mixed immediate and queued native requests when account B replaces account A',async()=>{
  const s=setup(original),hold=deferred<void>(),started=deferred<void>();
  const sent=vi.fn();
  s.response.mockImplementation(async url=>{
   if(url.endsWith('/manifest'))return Response.json({data:manifest});
   if(url.endsWith('/login')){started.resolve();await hold.promise;return Response.json({data:changed});}
   sent();return Response.json({data:{ok:true}});
  });
  try{
   const pin=await s.transport.transferSession();
   const login=s.transport.handle(request('/v1/auth/login','POST',{}));await started.promise;
   await expect(s.transport.transferSession()).rejects.toThrow();
   const old=new Request('orchestra://app/v1/desktop/projects/'+id+'/transfer/import',{method:'POST',signal:pin.signal,body:'{}'});
   const stale=s.transport.handle(old,true);
   hold.resolve();expect((await login).status).toBe(200);expect(s.saved()).toEqual(changed);
   expect((await stale).ok).toBe(false);expect(sent).not.toHaveBeenCalled();
  }finally{s.transport.close();}
 });
 it('rechecks a native preview against the protected store even if a different transport changes only the refresh token',async()=>{
  let grant=original;
  const transport=new SharedHttp(connection,{read:async()=>grant,write:vi.fn()},vi.fn());
  try{
   const pin=await transport.transferSession();
   grant={...original,refreshToken:changed.refreshToken};
   await expect(pin.verify()).rejects.toThrow();
   expect(pin.signal.aborted).toBe(true);
  }finally{transport.close();}
 });
 it('rejects a delayed login after a new actor replaced the saved grant',async()=>{
  let saved=original;
  const response=deferred<Response>(),started=deferred<void>();
  const transport=new SharedHttp(connection,{read:async()=>saved,write:vi.fn(async value=>{saved=value!;})},async url=>{
   if(url.endsWith('/manifest'))return Response.json({data:manifest});
   started.resolve();return response.promise;
  });
  try{
   const login=transport.handle(request('/v1/auth/login','POST',{}));
   await started.promise;saved=changed;response.resolve(Response.json({data:{...original,user:{id}}}));
   expect((await login).status).toBe(409);
   expect(saved).toBe(changed);
  }finally{transport.close();}
 });
});

it.each(['body','refresh'] as const)('rejects a grant replacement during the pending %s before another dispatch',async trigger=>{
 const started=deferred<void>(),release=deferred<void>();
 let current:SharedGrant={accessToken:'a',refreshToken:'r'},revision=0;
 const sent:string[]=[];
 const transport=new SharedHttp(connection,{revision:()=>revision,read:async()=>current,write:vi.fn()},
  async url=>{
   if(url.endsWith('/manifest'))return Response.json({data:manifest});
   sent.push(url);
   if(url.endsWith('/bootstrap')){started.resolve();await release.promise;return Response.json({error:{}},{status:401});}
   return Response.json({data:{accessToken:'retired',refreshToken:'retired-refresh'}});
  });
 try{
  const body=new ReadableStream<Uint8Array>({
   async pull(controller){started.resolve();await release.promise;controller.enqueue(new TextEncoder().encode('{}'));controller.close();}
  },{highWaterMark:0});
  const req=trigger==='refresh'?request('/v1/auth/bootstrap','POST',{}):
   new Request('orchestra://app/v1/desktop/projects/'+id+'/transfer/import',{method:'POST',body,duplex:'half'} as RequestInit);
  const pending=transport.handle(req,trigger==='body');
  await started.promise;
  current={accessToken:'b',refreshToken:'s'};revision++;
  release.resolve();
  expect((await pending).status).toBe(409);
  expect(sent).toEqual(trigger==='body'?[]:[connection.origin+'/v1/desktop/session/bootstrap']);
 }finally{transport.close();}
});
