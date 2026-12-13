import {afterEach,describe,it,expect,vi} from 'vitest';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import sensible from '@fastify/sensible';
import {registerSharedDesktopRoutes} from '../src/desktop/shared-routes.js';
import {ProjectTransferService} from '../src/desktop/project-transfer-service.js';
import {transferPath,verifiedExportProtocol} from '../src/desktop/transfer-contract.js';
import {isAllowedBetaRoute} from '../src/app/build-app.js';
import type {AppContext} from '../src/types/index.js';
const id='11111111-1111-4111-8111-111111111111';
const apps:ReturnType<typeof Fastify>[]=[];
async function setup(profile='self-hosted',serverId:string|undefined=id){
 const app=Fastify(),profileValue={id,email:'synthetic@example.invalid'};
 const authorize=vi.fn(async()=>({userId:id,orgId:id,profile:profileValue}));
 const list=vi.fn(async()=>[{id,name:'Synthetic team',projectRole:'manager'}]);
 const context={env:{RUNTIME_PROFILE:profile,DESKTOP_SHARED_SERVER_ID:serverId},services:{authService:{authorizeSessionContext:authorize},meService:{listWorkspaces:list}}} as unknown as AppContext;
 app.decorate('appContext',context);app.addHook('onRequest',async request=>{request.appContext=context;});
 await app.register(jwt,{secret:'synthetic-test-key-not-a-real-secret'});await app.register(sensible);await app.register(registerSharedDesktopRoutes,{prefix:'/v1/desktop'});await app.ready();apps.push(app);
 return {app,authorize,list,token:app.jwt.sign({typ:'access',sessionId:id,userId:id,orgId:id})};
}
afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});
describe('opted-in shared desktop server routes',()=>{
 it('keeps transfer routes out of managed servers and requires bearer authority',async()=>{
  const url=transferPath(id,'export'),payload={protocol:verifiedExportProtocol,passphrase:'synthetic-transfer-passphrase'};
  const managed=await setup('managed');expect((await managed.app.inject({url,method:'POST',payload})).statusCode).toBe(404);
  const shared=await setup();expect((await shared.app.inject({url,method:'POST',payload})).statusCode).toBe(401);
  expect(isAllowedBetaRoute('POST',url,{RUNTIME_PROFILE:'managed',DESKTOP_SHARED_SERVER_ID:id})).toBe(false);
  expect(isAllowedBetaRoute('POST',url,{RUNTIME_PROFILE:'self-hosted',DESKTOP_SHARED_SERVER_ID:id})).toBe(true);
 });
 it.each(['desktop-local','self-hosted'])('rejects legacy export preparation before reading any bytes on %s',async profile=>{
  const {app,token}=await setup(profile);
  const member={id,userId:id,projectId:id,projectRole:'manager',isActive:true};
  Object.assign(app.appContext,{prisma:{projectMember:{findFirst:async()=>member}}});
  const passphrase='synthetic-transfer-passphrase',archive=Buffer.from('fixture');
  const release={digest:'a'.repeat(64),archiveSha256:'b'.repeat(64),exportedAt:new Date().toISOString()};
  const prepare=vi.spyOn(ProjectTransferService.prototype,'prepareExport').mockResolvedValue({archive,release});
  const verify=vi.spyOn(ProjectTransferService.prototype,'verifyExport').mockResolvedValue({verified:true,digest:release.digest});
  const post=(payload:object)=>app.inject({url:transferPath(id,'export'),method:'POST',headers:{authorization:'Bearer '+token},payload});
  try{
   for(const payload of [{passphrase},{passphrase,protocol:'project-export-verify-v0'},{passphrase,verify:release}]){
    const response=await post(payload);
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('archiveBase64');
   }
   expect(prepare).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
   const response=await post({protocol:verifiedExportProtocol,passphrase});
   expect(response.statusCode).toBe(200);
   expect(response.json().data).toEqual({archiveBase64:archive.toString('base64'),release});
   expect(prepare).toHaveBeenCalledWith(id,expect.objectContaining({userId:id,sessionId:id}),passphrase);
   expect((await post({verify:release})).json().data).toEqual({verified:true,digest:release.digest});
   expect(verify).toHaveBeenCalledWith(id,expect.objectContaining({userId:id,sessionId:id}),release);
  }finally{prepare.mockRestore();verify.mockRestore();}
 });
 it('reports only the operator-enabled bounded read-only policy',async()=>{
  const {app}=await setup();Object.assign(app.appContext.env,{DESKTOP_SHARED_CACHE_ENABLED:true,DESKTOP_SHARED_CACHE_TTL_SECONDS:60,DESKTOP_SHARED_CACHE_MAX_BYTES:4096});
  expect((await app.inject('/v1/desktop/manifest')).json().data.offlineCache).toEqual({enabled:true,readOnly:true,ttlSeconds:60,maxBytes:4096});
 });
 it('exposes a compatible manifest with no private configuration',async()=>{const {app}=await setup();const r=await app.inject('/v1/desktop/manifest');expect(r.statusCode).toBe(200);expect(r.json().data).toMatchObject({serverId:id,mode:'self-hosted',capabilities:['bearer-sessions-v1',verifiedExportProtocol],offlineCache:{enabled:false}});expect(r.headers['cache-control']).toBe('no-store');});
 it.each(['managed','desktop-local'])('does not expose new routes in %s',async profile=>{const {app}=await setup(profile);expect((await app.inject('/v1/desktop/manifest')).statusCode).toBe(404);});
 it('requires a real bearer session and rechecks its authority',async()=>{const {app,token,authorize,list}=await setup();expect((await app.inject('/v1/desktop/session/bootstrap')).statusCode).toBe(401);const r=await app.inject({url:'/v1/desktop/session/bootstrap',headers:{authorization:'Bearer '+token}});expect(r.statusCode).toBe(200);expect(r.json().data.workspaces).toHaveLength(1);expect(authorize).toHaveBeenCalledWith(id,id,id);expect(list).toHaveBeenCalledTimes(1);authorize.mockRejectedValueOnce(app.httpErrors.unauthorized('Revoked'));expect((await app.inject({url:'/v1/desktop/session/bootstrap',headers:{authorization:'Bearer '+token}})).statusCode).toBe(401);expect(list).toHaveBeenCalledTimes(1);});
 it('does not allow the new prefix through managed beta routing',()=>{for(const path of ['/v1/desktop/manifest','/v1/desktop/session/bootstrap']){expect(isAllowedBetaRoute('GET',path,{RUNTIME_PROFILE:'managed',DESKTOP_SHARED_SERVER_ID:id})).toBe(false);expect(isAllowedBetaRoute('GET',path,{RUNTIME_PROFILE:'self-hosted',DESKTOP_SHARED_SERVER_ID:id})).toBe(true);expect(isAllowedBetaRoute('POST',path,{RUNTIME_PROFILE:'self-hosted',DESKTOP_SHARED_SERVER_ID:id})).toBe(false);}});
});
