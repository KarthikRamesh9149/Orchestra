import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { HostClient, type HostCloseOutcome } from '../apps/desktop/src/host-client.js';
import { beginDesktopQuit } from '../apps/desktop/src/desktop-quit.js';
import { commandSchema } from '../apps/desktop/src/contracts.js';

const spawn = vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',()=>({spawn}));
const source={operation:'desktop.source.access',provider:'github',action:'withdraw',resourceId:'123'} as const;

function runtime(){
 const messages:Array<{type:string;id?:string;command?:unknown}>=[];
 const child=Object.assign(new EventEmitter(),{
  connected:true,
  send:vi.fn((message:typeof messages[number],done?:(error?:Error)=>void)=>{messages.push(message);done?.();return true;}),
  disconnect:vi.fn(()=>{child.connected=false;child.emit('disconnect');})
 });
 spawn.mockReturnValueOnce(child);
 const host=new HostClient(()=>{});
 host.start('synthetic','synthetic',{root:'synthetic',bundle:'synthetic',vault:{} as Parameters<HostClient['start']>[2]['vault']});
 child.emit('message',{type:'authority',value:{port:1,token:'private',bearer:'private'}});
 child.emit('message',{type:'ready'});
 const answer=(type:string,result:unknown)=>child.emit('message',{type:'result',id:messages.find(m=>m.type===type)?.id,result});
 return {host,child,messages,answer};
}

describe('privileged host changes and observed shutdown',()=>{
 beforeEach(()=>{vi.useFakeTimers();vi.spyOn(console,'warn').mockImplementation(()=>{});});
 afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
 it('sends both authenticated controls outside 16 occupied renderer slots and narrows the acknowledgement',async()=>{
  const {host,messages,child,answer}=runtime();
  const pending=Array.from({length:16},()=>host.request({operation:'workspace.list'}));
  expect(await host.request({operation:'workspace.list'})).toMatchObject({ok:false,error:{code:'busy'}});
  const ai=host.revokeAi(), access=host.sourceAccess(source);
  expect(messages.slice(-2)).toEqual([{type:'revoke-ai',id:expect.any(String)},
   {type:'source-access',id:expect.any(String),command:source}]);
  expect(commandSchema.safeParse(source).success).toBe(false);
  expect(commandSchema.safeParse({operation:'revoke-ai'}).success).toBe(false);
  answer('source-access',{ok:true,data:{updated:true,secret:'must not surface'}});
  answer('revoke-ai',{ok:true,data:{revoked:true,secret:'must not surface'}});
  expect(await access).toEqual({ok:true,data:{updated:true}});
  expect(await ai).toEqual({ok:true,data:{revoked:true}});
  const close=host.close();
  expect(host.close()).toBe(close);
  expect(host.credentials()).toBeUndefined();
  child.emit('exit',0,null);
  expect(await close).toBe('exited');
  expect((await Promise.all(pending)).every(result=>!result.ok)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
 });
 it.each([
  {ok:false,error:{message:'hidden'}},{ok:true,data:{updated:false}},{ok:'yes',data:{updated:true}},
  {ok:true,data:{revoked:true}},null,undefined
 ])('rejects a missing, negative or mismatched source acknowledgement',async result=>{
  const {host,child,answer,messages}=runtime();
  const pending=host.sourceAccess(source);
  answer('source-access',result);
  const response=await pending;
  expect(response.ok).toBe(false);
  expect(JSON.stringify(response)).not.toContain('hidden');
  expect(messages.at(-1)?.type).toBe('shutdown');
  child.emit('message',{type:'authority',value:{token:'late'}});
  child.emit('message',{type:'ready'});
  expect(host.credentials()).toBeUndefined();
  expect(host.status.state).toBe('stopping');
  child.emit('exit',0,null);
  expect(await host.close()).toBe('failed');
 });
 it.each(['source-access','revoke-ai'])('fails closed after a bounded %s wait and ignores a late response',async type=>{
  const {host,child,answer}=runtime();
  const pending=type==='revoke-ai'?host.revokeAi():host.sourceAccess(source);
  await vi.advanceTimersByTimeAsync(type==='revoke-ai'?5000:30000);
  expect(await pending).toMatchObject({ok:false});
  answer(type,{ok:true,data:{updated:true,revoked:true}});
  expect(host.status.state).toBe('stopping');
  child.emit('exit',0,null);
  expect(await host.close()).toBe('failed');
 });
 it('fails closed on invalid private source input without transmitting extra fields',async()=>{
  const {host,child,messages}=runtime();
  expect(await host.sourceAccess({...source,secret:'hidden'} as typeof source)).toMatchObject({ok:false});
  expect(messages.some(m=>m.type==='source-access')).toBe(false);
  child.emit('exit',0,null);
  expect(await host.close()).toBe('failed');
 });
 it.each(['throw','callback','disconnect','shutdown'])('does not acknowledge a lost transport during %s',async way=>{
  const {host,child}=runtime();
  if(way==='throw')child.send.mockImplementationOnce(()=>{throw new Error('broken');});
  if(way==='callback')child.send.mockImplementationOnce((_,done)=>{done?.(new Error('closed'));return false;});
  const request=host.revokeAi();
  if(way==='disconnect')child.disconnect();
  if(way==='shutdown')void host.close();
  expect(await request).toMatchObject({ok:false});
  child.emit('exit',0,null);
  expect(await host.close()).toBe('failed');
 });
 it.each([[1,null],[null,'SIGKILL']])('propagates an abnormal child exit %s %s',async(code,signal)=>{
  const {host,child}=runtime();
  const close=host.close();
  child.emit('exit',code,signal);
  expect(await close).toBe('failed');
 });
 it('distinguishes a deadline and an unexpected exit from an observed normal close',async()=>{
  const {host,child}=runtime();
  const observed=vi.fn();
  void host.waitForExit().then(observed);
  const close=host.close();
  await vi.advanceTimersByTimeAsync(30000);
  expect(await close).toBe('deadline');
  expect(child.disconnect).toHaveBeenCalledOnce();
  expect(observed).not.toHaveBeenCalled();
  child.emit('exit',0,null);
  expect(await host.close()).toBe('deadline');
  expect(observed).toHaveBeenCalledOnce();
  const other=runtime();
  other.child.emit('exit',0,null);
  expect(await other.host.close()).toBe('failed');
  expect(await new HostClient(()=>{}).close()).toBe('failed');
 });
});

const main=readFileSync(new URL('../apps/desktop/src/main.ts',import.meta.url),'utf8');
const quit=main.slice(main.indexOf("app.on('before-quit'"),main.indexOf('void app.whenReady()'));
const settingsHandlers=main.slice(main.indexOf("ipcMain.handle('orchestra:ai-configure'"),main.indexOf("ipcMain.handle('orchestra:status'"));
const handlers=ts.transpileModule(quit+'\n'+settingsHandlers,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function appFixture(){
 const callbacks=new Map<string,(event?:unknown,input?:unknown)=>any>();
 const register=(name:string,fn:(event?:unknown,input?:unknown)=>any)=>callbacks.set(name,fn);
 const events:string[]=[];
 const renderer=Object.assign(new EventEmitter(),{isDestroyed:()=>false,close:()=>{events.push('draft flush');renderer.emit('closed');}});
 let exit!:(value:HostCloseOutcome)=>void;
 const stopped=new Promise<HostCloseOutcome>(resolve=>{exit=resolve;});
 const host={
  launched:true,waitForExit:async()=>{},
  status:{state:'ready'},revokeAi:vi.fn(async()=>{events.push('revoke');return {ok:true};}),
  close:vi.fn(()=>{events.push('close');return stopped;})
 };
 const settings={read:vi.fn(async()=>({ai:{apiKey:'prior'},version:1})),write:vi.fn(async(_value:unknown)=>{events.push('write');})};
 const dialog={showMessageBox:vi.fn(async()=>({response:1})),showErrorBox:vi.fn()};
 const app={on:register,quit:vi.fn(()=>callbacks.get('before-quit')!({preventDefault:()=>{}})),
  relaunch:vi.fn(()=>{events.push('relaunch');})};
 const context={app,dialog,host,settings,window:renderer,beginDesktopQuit,BrowserWindow:{getAllWindows:()=>[renderer]},ipcMain:{handle:register},trusted:()=>true,
  aiPreferencesSchema:{safeParse:()=>({success:true,data:{}})},resolveDesktopGenerationEndpoint:()=>'',resolveDesktopEmbeddingEndpoint:()=>null,
  aiDraft:{confirmed:()=>({apiKey:'replacement'}),clear:()=>events.push('discard')},
  slackAuthorization:undefined,githubAuthorization:undefined,driveAuthorization:undefined,closing:false,
  shutdownComplete:false,configuringAi:false};
 runInNewContext(handlers,context);
 return {host,settings,dialog,app,events,exit,call:(action='revoke')=>callbacks.get('orchestra:ai-'+action)!({}, {})};
}

describe('AI settings restart policy in Electron main',()=>{
 it.each(['configure','revoke'])('defers automatic relaunch after %s until renderer flush and successful exit',async action=>{
  const f=appFixture();
  expect(await f.call(action)).toMatchObject({ok:true,data:{restarting:true}});
  await tick();
  expect(f.app.relaunch).not.toHaveBeenCalled();
  expect(f.events.indexOf('draft flush')).toBeLessThan(f.events.indexOf('close'));
  expect(f.host.close).toHaveBeenCalledOnce();
  expect(f.settings.write).toHaveBeenCalledWith({version:1,ai:action==='revoke'?null:{apiKey:'replacement'}});
  f.exit('exited');
  await tick();
  expect(f.app.relaunch).toHaveBeenCalledOnce();
  expect(f.dialog.showErrorBox).not.toHaveBeenCalled();
 });
 it.each(['failed','deadline'] as const)('never relaunches after %s shutdown',async outcome=>{
  const f=appFixture();
  await f.call();
  f.exit(outcome);await tick();
  expect(f.app.relaunch).not.toHaveBeenCalled();
  expect(f.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({type:'warning',detail:expect.stringContaining('Automatic restart is disabled')}));
 });
 it('clears drafts and revokes immediately even with a blocked settings read, then persists despite a racing manual quit',async()=>{
  const f=appFixture();
  let release!:()=>void;
  f.settings.read.mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({version:1,ai:{apiKey:'prior'}});}));
  const requested=f.call();await tick();
  expect(f.events).toEqual(['discard','revoke']);
  f.app.quit();await tick();
  expect(f.host.close).not.toHaveBeenCalled();
  release();expect(await requested).toMatchObject({ok:false});await tick();
  expect(f.settings.write).toHaveBeenCalledWith({version:1,ai:null});
  expect(f.host.close).toHaveBeenCalledOnce();
  f.exit('exited');await tick();
  expect(f.app.relaunch).not.toHaveBeenCalled();
 });
 it('persists removal despite failed acknowledgement without relaunching',async()=>{
  const f=appFixture();
  f.host.revokeAi.mockResolvedValueOnce({ok:false});
  expect(await f.call()).toMatchObject({ok:false});
  expect(f.settings.write).toHaveBeenCalledWith({version:1,ai:null});
  expect(f.host.close).toHaveBeenCalledOnce();
  expect(f.app.relaunch).not.toHaveBeenCalled();
  f.exit('exited');
 });
 it('closes on failed credential removal and never relaunches with old keys',async()=>{
  const f=appFixture();
  f.settings.write.mockRejectedValueOnce(new Error('write failed'));
  expect(await f.call()).toMatchObject({ok:false});
  expect(f.host.revokeAi).toHaveBeenCalledOnce();
  expect(f.host.close).toHaveBeenCalledOnce();
  expect(f.app.relaunch).not.toHaveBeenCalled();
  f.exit('exited');
 });
 it('leaves current access untouched when removal is cancelled',async()=>{
  const f=appFixture();
  f.dialog.showMessageBox.mockResolvedValueOnce({response:0});
  expect(await f.call()).toMatchObject({ok:true,data:{cancelled:true}});
  expect(f.events).toEqual([]);
  expect(f.app.quit).not.toHaveBeenCalled();
 });
});
