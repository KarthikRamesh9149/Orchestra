import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { z } from 'zod';
import { commandSchema, isTrustedFrame } from '../apps/desktop/src/contracts.js';
import { AsyncCredentialProtection, CredentialAccessError } from '../apps/desktop/src/credential-protection.js';
import { beginDesktopQuit } from '../apps/desktop/src/desktop-quit.js';
import { sharedOriginSchema } from '../src/desktop/shared-contract.js';

// Execute the real startup and IPC registration code with inert Electron
// boundaries. No application, keychain, filesystem picker or network starts.
const read = (file: string) => readFileSync(new URL('../apps/desktop/src/'+file,import.meta.url),'utf8');
const main = read('main.ts'), shared = read('shared-windows.ts');
const registration = ts.transpileModule(
  shared.slice(shared.indexOf('const connectSchema')).replace('export function registerSharedWindows','function registerSharedWindows')+
  '\n'+main.slice(main.indexOf('app.setName(')),{compilerOptions:{target:ts.ScriptTarget.ES2022}}
).outputText;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const connection={name:'Example',origin:'https://team.example.com'};
type Callback=(event:unknown,input?:unknown)=>unknown;
type Route=(request:Request)=>Response|Promise<Response>;

async function fixture(relay=false,packaged=true,renderer=Promise.resolve()) {
  const calls=new Map<string,Callback>();
  const channels={handle:(name:string,fn:Callback)=>{calls.set(name,fn);}};
  const reads=vi.fn(), writes=vi.fn(), sent=vi.fn(), opened=vi.fn(), clipboard=vi.fn();
  const grants=vi.fn(), settings=vi.fn(), partitions=vi.fn(), relayAccess=vi.fn();
  const localHttp=vi.fn(()=>new Response('ready'));
  const updateSourceAccess=vi.fn(async()=>{});
  const startup=vi.fn(), callback=vi.fn();
  const available=vi.fn(async()=>true);
  const needsVaultSetup=vi.fn(async()=>false);
  const check=async(protection:AsyncCredentialProtection)=>{
    if(!await protection.isEncryptionAvailable())throw new CredentialAccessError();
  };
  const stdout=vi.fn(),stderr=vi.fn();
  const dialog={showMessageBox:vi.fn(async()=>({response:1})),showOpenDialog:vi.fn(),showSaveDialog:vi.fn()};
  let success!:()=>void,fail!:()=>void;
  const waiting=new Promise<void>((resolve,reject)=>{success=resolve;fail=()=>reject(new Error('verification failed'));});
  const verify=vi.fn(()=>waiting);
  const app=Object.assign(new EventEmitter(),{isPackaged:packaged,setName:vi.fn(),exit:vi.fn(),quit:vi.fn(),
    getPath:()=>'/synthetic/profile',getAppPath:()=>'/synthetic/apps/desktop',whenReady:async()=>{},requestSingleInstanceLock:()=>true});
  const powerMonitor=new EventEmitter();
  const api=new Map<string,Route>();
  const protocol={registerSchemesAsPrivileged:vi.fn(),handle:(name:string,fn:Route)=>api.set(name,fn)};
  const show=vi.fn();
  const windows:FakeWindow[]=[];
  class FakeWindow extends EventEmitter {
    static getAllWindows(){return windows;}
    opener!:(value:{url:string})=>{action:string};
    webContents=Object.assign(new EventEmitter(),{mainFrame:{url:'orchestra://app/'},
      setWindowOpenHandler:(fn:FakeWindow['opener'])=>{this.opener=fn;}});
    constructor(){super();windows.push(this);}
    loadURL=vi.fn(()=>renderer);show=show;focus=vi.fn();isDestroyed=()=>false;
    close(){this.emit('closed');}
  }
  class Host {
    launched=false;
    async waitForExit(){}
    status={state:'starting',message:'starting'};
    start(){this.launched=true;startup();this.status.state='ready';}
    async close(){this.status.state='stopping';return this.launched?'exited':'failed';}
    waitForRuntime(){return Promise.resolve(this.status);}
    request(){sent('host');return Promise.resolve({ok:true,data:{}});}
  }
  class Settings {
    constructor(_root:string,private readonly protection:AsyncCredentialProtection){}
    async read(){reads('settings');await check(this.protection);return {ai:null,version:1};}
    write(){writes('settings');return Promise.resolve();}
  }
  class Shared {
    list(){reads('shared');return Promise.resolve([]);}
    add(){writes('shared');}
    grants(){grants();return {};}
  }
  let createWorkspace!:()=>Promise<void>;
  const registerProjectTransferUI=(channel:string,resolve:Callback)=>{
    for(const action of ['preview','commit','export']){
      channels.handle(channel+':'+action,event=>{
        if(!resolve(event))throw new Error('Unauthorized frame');
        sent('transfer');
      });
    }
  };
  const permissions={setPermissionCheckHandler:vi.fn(),setPermissionRequestHandler:vi.fn()};
  const context={
    app,protocol,powerMonitor,ipcMain:channels,dialog,join,z,randomUUID,Response,URL,Request,commandSchema,beginDesktopQuit,AbortController,updateSourceAccess,
    isTrustedFrame,sharedOriginSchema,__dirname:'/synthetic/desktop',setInterval:()=>({unref(){}}),clearInterval:vi.fn(),
    process:{argv:relay?['orchestra','--orchestra-mcp=synthetic-pairing']:['orchestra'],stderr:{write:stderr},stdout:{write:stdout},
      platform:'darwin',resourcesPath:'/synthetic/package',uptime:()=>1},
    session:{defaultSession:permissions,fromPartition:()=>{partitions();return Object.assign(new EventEmitter(),permissions,
      {protocol:{handle:vi.fn(),unhandle:vi.fn()},fetch:sent,clearStorageData:vi.fn(),clearCache:vi.fn()});}},
    BrowserWindow:FakeWindow,HostClient:Host,Selections:class {},AiSettingsSession:class {},
    slackNativeCallback:{accept:callback},ProtectedSettingsStore:Settings,SharedConnectionStore:Shared,
    AsyncCredentialProtection,CredentialAccessError,needsVaultSetup,
    safeStorage:{isAsyncEncryptionAvailable:available,isEncryptionAvailable:settings,encryptString:settings,decryptString:settings},
    loadVault:async(_root:string,protection:AsyncCredentialProtection)=>{reads('vault');await check(protection);return {};},pendingSourceAccess:()=>undefined,verifyNativeBundle:verify,
    runMcpRelay:relayAccess,registerProjectTransferUI,localHttp,assetResponse:()=>new Response('assets'),
    copyPlainText:clipboard,clipboard:{readText:clipboard,writeText:clipboard,clear:clipboard},shell:{openExternal:opened},
    openConfirmedExternal:async(url:string,ask:(url:string)=>Promise<boolean>,open:(url:string)=>void)=>{if(await ask(url))open(url);},
    fetch:sent,sharedNetwork:()=>sent,inspectSharedServer:async(url:string,request:(url:string,init:object)=>void)=>{
      request(url,{});return {serverId:randomUUID()};
    },SharedHttp:class {handle=sent;revalidate=sent;close=vi.fn();},
    Menu:{buildFromTemplate:(menu:Array<{submenu:Array<{click:()=>Promise<void>}>}>)=>{
      createWorkspace=menu[0].submenu[1].click;return menu;
    },setApplicationMenu:vi.fn()}
  };
  runInNewContext(registration,context);
  await tick();
  const owned=(index=0)=>({sender:windows[index].webContents,senderFrame:windows[index].webContents.mainFrame});
  const invoke=(name:string,input?:unknown,event=owned())=>Promise.resolve().then(()=>input===undefined?
    calls.get('orchestra:'+name)!(event):calls.get('orchestra:'+name)!(event,input));
  const request=(path:string)=>api.get('orchestra')!(new Request('orchestra://app'+path));
  const untouched=()=>{
    for(const mock of [available,reads,writes,sent,opened,clipboard,grants,settings,partitions,relayAccess,localHttp,startup,
      callback,dialog.showMessageBox,dialog.showOpenDialog,dialog.showSaveDialog])expect(mock).not.toHaveBeenCalled();
  };
  return {app,success,fail,startup,verify,available,needsVaultSetup,invoke,request,owned,windows,untouched,reads,sent,show,dialog,updateSourceAccess,
    relayAccess,stdout,stderr,opened,createWorkspace,channels:[...calls.keys()],powerMonitor};
}

async function blocked(f:Awaited<ReturnType<typeof fixture>>,state:'starting'|'failed'){
  expect(f.channels.length).toBeGreaterThan(35);
  expect(await f.invoke('status')).toMatchObject({state});
  expect(await f.invoke('wait-ready')).toMatchObject({state});
  for(const channel of f.channels){
    const name=channel.slice('orchestra:'.length);
    if(name==='status'||name==='wait-ready')continue;
    await expect(f.invoke(name,connection),name).rejects.toThrow('Unauthorized frame');
  }
  const foreign={...f.owned(),senderFrame:{url:'orchestra://app/'}};
  await expect(f.invoke('status',undefined,foreign)).rejects.toThrow('Unauthorized frame');
  await expect(f.invoke('wait-ready',undefined,foreign)).rejects.toThrow('Unauthorized frame');
  await f.createWorkspace();
  expect(f.windows[0].opener({url:'https://example.com/'})).toEqual({action:'deny'});
  const event={preventDefault:vi.fn()};
  f.windows[0].webContents.emit('will-navigate',event,'https://example.com/');
  f.app.emit('open-url',event,'orchestra-desktop://oauth/slack/callback');
  f.powerMonitor.emit('resume');
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect((await f.request('/v1/auth/bootstrap')).status).toBe(503);
  expect((await f.request('/')).status).toBe(200);
  await tick();
  f.untouched();
}

describe('verification precedes local and shared authority',()=>{
  it('keeps safe renderer polling available through a delayed failure, without protected reads, outbound requests or openers',async()=>{
    const f=await fixture();
    expect(f.verify).toHaveBeenCalledWith('/synthetic/package/runtime');
    expect(f.show).toHaveBeenCalledOnce();
    await blocked(f,'starting');
    f.fail();await tick();
    await blocked(f,'failed');
    expect(f.app.exit).not.toHaveBeenCalled();
  });
  it('starts renderer and native checks together, then allows fresh actions from verified owned frames only',async()=>{
    const f=await fixture(false,false);
    expect(f.verify).toHaveBeenCalledWith('/synthetic/.desktop/runtime');
    await blocked(f,'starting');
    f.success();await tick();
    expect(f.startup).toHaveBeenCalledOnce();
    expect(f.reads.mock.calls).toEqual([['vault'],['settings']]);
    expect(f.sent).not.toHaveBeenCalled();
    expect(await f.invoke('status')).toMatchObject({state:'ready'});
    expect(await f.invoke('shared-list')).toMatchObject({ok:true,data:[]});
    expect(await f.invoke('shared-connect',connection)).toMatchObject({ok:true,data:{connected:true}});
    expect(f.sent).toHaveBeenCalledWith(connection.origin,{});
    expect((await f.request('/v1/auth/bootstrap')).status).toBe(200);
    expect(f.windows).toHaveLength(2);
    await expect(f.invoke('shared-list',undefined,f.owned(1))).rejects.toThrow('Unauthorized frame');
    await expect(f.invoke('ai-inspect',undefined,f.owned(1))).rejects.toThrow('Unauthorized frame');
    f.windows[0].opener({url:'https://example.com/'});
    f.windows[1].opener({url:'https://example.com/'});
    await tick();
    expect(f.opened).toHaveBeenCalledTimes(2);
  });
  it.each(['release','deny','quit'] as const)('keeps status responsive during a single Keychain request and permits only authorized startup (%s)',async outcome=>{
    const f=await fixture();
    let release!:(granted:boolean)=>void;
    f.available.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{release=resolve;}));
    f.success();
    await tick();
    expect(f.available).toHaveBeenCalledOnce();
    expect(await f.invoke('status')).toMatchObject({state:'starting',message:expect.stringContaining('Keychain')});
    await expect(f.invoke('shared-list')).rejects.toThrow('Unauthorized frame');
    expect((await f.request('/v1/auth/bootstrap')).status).toBe(503);
    expect(f.startup).not.toHaveBeenCalled();
    if(outcome==='quit'){
      f.app.emit('before-quit',{preventDefault:vi.fn()});
      await tick();
      expect(f.app.quit).not.toHaveBeenCalled();
      expect(await f.invoke('status')).toMatchObject({state:'stopping',keychain:'quitting'});
      await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
    }
    release(outcome!=='deny');
    await tick();
    expect(f.startup).toHaveBeenCalledTimes(outcome==='release'?1:0);
    if(outcome==='deny'){
      expect(await f.invoke('status')).toMatchObject({state:'locked',keychain:'retry',message:expect.stringContaining('Keychain')});
      await expect(f.invoke('ai-inspect')).rejects.toThrow('Unauthorized frame');
      await f.invoke('unlock-keychain');await tick();
      expect(f.startup).toHaveBeenCalledOnce();
    }
    if(outcome==='quit'){
      expect(await f.invoke('status')).toMatchObject({state:'stopping'});
      expect(f.app.quit).toHaveBeenCalledOnce();
    }
  });
  it('requires a first-use action from the owned top frame and rejects duplicate or premature starts',async()=>{
    const f=await fixture();
    f.needsVaultSetup.mockResolvedValue(true);
    await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
    f.success();await tick();
    expect(await f.invoke('wait-ready')).toMatchObject({state:'locked',keychain:'request'});
    const foreign={...f.owned(),senderFrame:{url:'orchestra://app/'}};
    await expect(f.invoke('unlock-keychain',undefined,foreign)).rejects.toThrow('Unauthorized frame');
    await expect(f.invoke('unlock-keychain',{operation:'local.bootstrap'})).rejects.toThrow('Unauthorized frame');
    await expect(f.invoke('shared-list')).rejects.toThrow('Unauthorized frame');
    expect((await f.request('/v1/auth/bootstrap')).status).toBe(503);
    f.untouched();
    await Promise.all([f.invoke('unlock-keychain'),expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame')]);
    await tick();
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.startup).toHaveBeenCalledOnce();
    await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
  });
  it('discards late consent, waits for the native slot and rechecks bundle integrity before retry',async()=>{
    const f=await fixture();
    let release!:(value:boolean)=>void;
    f.available.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{release=resolve;}));
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try{
      f.success();await tick();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await f.invoke('wait-ready')).toMatchObject({state:'locked',keychain:'waiting'});
      await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
      release(true);await tick();
      expect(f.startup).not.toHaveBeenCalled();
      expect(await f.invoke('status')).toMatchObject({state:'locked',keychain:'retry'});
      f.verify.mockRejectedValueOnce(new Error('changed bundle'));
      await f.invoke('unlock-keychain');await tick();
      expect(f.available).toHaveBeenCalledOnce();
      expect(await f.invoke('status')).toMatchObject({state:'failed'});
      await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
      expect((await f.request('/v1/auth/bootstrap')).status).toBe(503);
      expect(f.startup).not.toHaveBeenCalled();
    }finally{vi.useRealTimers();}
  });
  it('never asks to unlock a returning profile before the window can explain the prompt',async()=>{
    let load!:()=>void;
    const f=await fixture(false,true,new Promise<void>(resolve=>{load=resolve;}));
    f.success();await tick();
    expect(f.show).not.toHaveBeenCalled();
    f.untouched();
    f.app.emit('before-quit',{preventDefault:vi.fn()});
    load();await tick();
    expect(f.show).not.toHaveBeenCalled();
    expect(f.app.quit).toHaveBeenCalledOnce();
    f.untouched();
  });
  it('keeps the Mac close button responsive during a prompt and finishes one quit when it ends',async()=>{
    const f=await fixture();
    let release!:(value:boolean)=>void;
    f.available.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{release=resolve;}));
    f.success();await tick();
    f.app.quit.mockImplementationOnce(()=>f.app.emit('before-quit',{preventDefault:vi.fn()}));
    const preventDefault=vi.fn();
    const close=vi.spyOn(f.windows[0],'close');
    f.windows[0].emit('close',{preventDefault});
    f.windows[0].emit('close',{preventDefault});
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(f.app.quit).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(await f.invoke('wait-ready')).toMatchObject({state:'stopping',keychain:'quitting'});
    release(false);await tick();
    expect(f.startup).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(f.app.quit).toHaveBeenCalledTimes(2);
  });
  it('quits from first use with no Keychain operation or new profile',async()=>{
    const f=await fixture();
    f.needsVaultSetup.mockResolvedValue(true);
    f.success();await tick();
    expect(await f.invoke('status')).toMatchObject({state:'locked',keychain:'request'});
    f.app.emit('before-quit',{preventDefault:vi.fn()});await tick();
    f.untouched();
    expect(f.app.quit).toHaveBeenCalledOnce();
    await expect(f.invoke('unlock-keychain')).rejects.toThrow('Unauthorized frame');
  });
  it('fences local HTTP and both IPC bridges on first quit and observes a stalled shared window',async()=>{
    const f=await fixture();
    f.success();await tick();
    await f.invoke('shared-connect',connection);
    expect(f.windows).toHaveLength(2);
    const shared=vi.spyOn(f.windows[1]!,'close').mockImplementationOnce(()=>{});
    vi.useFakeTimers();
    try{
      const event={preventDefault:vi.fn()};
      f.app.emit('before-quit',event);
      expect((await f.request('/v1/auth/bootstrap')).status).toBe(503);
      await expect(f.invoke('shared-list')).rejects.toThrow('Unauthorized frame');
      await expect(f.invoke('shared-copy','text',f.owned(1))).rejects.toThrow('Unauthorized frame');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.app.quit).not.toHaveBeenCalled();
      expect(await f.invoke('status')).toMatchObject({state:'stopping'});
      expect(f.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
        type:'warning',detail:expect.stringContaining('drafts')
      }));
      f.app.emit('before-quit',event);
      await vi.advanceTimersByTimeAsync(0);
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      expect(shared).toHaveBeenCalledTimes(2);
      expect(f.app.quit).toHaveBeenCalledOnce();
      expect(f.app.exit).not.toHaveBeenCalled();
    }finally{vi.useRealTimers();shared.mockRestore();}
  });
  it('keeps a confirmed local GitHub removal alive through a racing quit',async()=>{
    const f=await fixture();
    f.success();await tick();
    let release!:()=>void;
    f.updateSourceAccess.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
    const disconnect=f.invoke('github-disconnect');
    await tick();
    expect(f.updateSourceAccess).toHaveBeenCalledWith(expect.anything(),expect.anything(),'github','retain');
    f.app.emit('before-quit',{preventDefault:vi.fn()});
    await tick();
    expect(f.app.quit).not.toHaveBeenCalled();
    release();
    expect(await disconnect).toMatchObject({ok:true,data:{configured:false,remoteRevocationConfirmed:false}});
    await tick();
    expect(f.app.quit).toHaveBeenCalledOnce();
  });
  it('does not open MCP after quit while the bundle check was pending',async()=>{
    const f=await fixture(true);
    f.app.emit('before-quit',{preventDefault:vi.fn()});
    f.success();await tick();
    expect(f.relayAccess).not.toHaveBeenCalled();
  });
  it.each(['succeed','fail'])('does not read a relay pairing before native checks %s',async outcome=>{
    const f=await fixture(true);
    expect(f.verify).toHaveBeenCalledWith('/synthetic/package/runtime');
    expect(f.channels).toHaveLength(0);
    f.untouched();
    if(outcome==='succeed')f.success();else f.fail();
    await tick();
    if(outcome==='succeed'){
      expect(f.relayAccess).toHaveBeenCalledWith('synthetic-pairing');
      expect(f.app.exit).not.toHaveBeenCalled();
    }else{
      expect(f.relayAccess).not.toHaveBeenCalled();
      expect(f.app.exit).toHaveBeenCalledWith(1);
      expect(f.stderr).toHaveBeenCalledOnce();
    }
    expect(f.stdout).not.toHaveBeenCalled();
  });
});
