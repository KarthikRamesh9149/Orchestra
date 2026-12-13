/** Privileged child of Electron main. Never accepts renderer messages directly. */
import {spawn,type ChildProcess} from 'node:child_process';
import {mkdir,lstat,readFile,readdir,rename} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {createServer} from 'node:net';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {createLocalEngine} from './engine.js';
import {installationSecretsSchema} from '../config/installation-secrets.js';
import {readLocalState,saveLocalState} from './local-state.js';
import {authorizeActiveOrganization,type ActiveOrganizationAuthorization} from '../lib/auth/authorization.js';
import {withAuthenticatedRequest} from '../lib/auth/request-context.js';
import {desktopAiSchema} from './ai-config.js';
import {startMcpSocket} from './mcp-socket.js';
import {desktopMcpInspectionSchema} from './mcp-inspection.js';
import {ingestDesktopDrive,findStoredDesktopDriveRevision} from './drive-ingest.js';
import {uploadNativeEvidence} from './native-upload.js';
import {applyDesktopSourceAccess} from './source-access.js';
import {desktopSourceAccessSchema} from './source-access-contract.js';
import {desktopSlackDisconnectSchema} from './slack-contract.js';
import {ensureNativeMigrations,migrationLedgerSql,readMigrationManifest,repairLegacyDesktopAttemptsSql} from './migration-manifest.js';
import {stopPostgresWatchdog} from './postgres-lifecycle.js';
import {beginProvision,clusterIdentity,finishProvision,provisionJournal,resumeProvision,
 verifyProvision,syncDirectory,writeExclusive} from './first-provision.js';

const secret=z.string().regex(/^[a-f0-9]{64}$/);
const configSchema=z.object({root:z.string().refine(isAbsolute),bundle:z.string().refine(isAbsolute),vault:z.object({version:z.literal(1),admin:secret,runtime:secret,installation:installationSecretsSchema}).strict(),pendingSourceAccess:desktopSourceAccessSchema.optional(),ai:desktopAiSchema.optional()}).strict();
type Config=z.infer<typeof configSchema>;
let postgres:ChildProcess|undefined;
let engine:Awaited<ReturnType<typeof createLocalEngine>>|undefined;
let initializing=false,stopping=false,sourceChangePending=false,sourceControlBusy=false;
let stage='initializing';
let owner:{id:string;orgId:string}|undefined;
let installationRoot='';
let aiConfigured=false;
let mcpSocket:Awaited<ReturnType<typeof startMcpSocket>>|undefined;
const streams=new Map<string,AbortController>();
const subprocesses=new Set<ChildProcess>();
const send=(message:unknown)=>{if(process.connected)process.send?.(message as object);};
const environment:NodeJS.ProcessEnv={PATH:'',TMPDIR:process.env.TMPDIR??'',SystemRoot:process.env.SystemRoot??'',LANG:'C',LC_ALL:'C',NODE_ENV:'production'};
async function freePort(){return new Promise<number>((resolve,reject)=>{const server=createServer();server.on('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();if(!address||typeof address==='string')return reject(new Error('Port allocation failed'));server.close(error=>error?reject(error):resolve(address.port));});});}
async function run(file:string,args:string[],env:NodeJS.ProcessEnv={},input?:string){
 if(stopping)throw new Error('Runtime stopping');
 return new Promise<string>((resolve,reject)=>{
  const child=spawn(file,args,{env:{...environment,...env},stdio:['pipe','pipe','pipe'],windowsHide:true});let output='';
  subprocesses.add(child);
  const timer=setTimeout(()=>{child.kill();reject(new Error('Native command timed out'));},120000);
  child.stdout.on('data',data=>{if(output.length<1024*1024)output+=String(data);});child.stderr.resume();
  child.on('error',()=>{subprocesses.delete(child);clearTimeout(timer);reject(new Error('Native command could not start'));});
  child.on('exit',code=>{subprocesses.delete(child);clearTimeout(timer);code===0?resolve(output.trim()):reject(new Error('Native command failed'));});
  child.stdin.on('error',()=>{});child.stdin.end(input);
 });
}
async function shutdown(failed=false){
 if(stopping)return;stopping=true;
 const began=performance.now();
 const failure=()=>{failed=true;};
 const progress=(stage:string)=>send({type:'shutdown-progress',stage,elapsedMs:Math.round(performance.now()-began)});
 engine?.revokeAi();
 for(const child of subprocesses)child.kill('SIGTERM');
 for(const stream of streams.values())stream.abort();
 await mcpSocket?.close().catch(failure);
 progress('mcp');
 await engine?.close().catch(failure);
 progress('engine');
 if(postgres&&!await stopPostgresWatchdog(postgres))failure();
 progress('postgres');
 process.exit(failed?1:0);
}
process.on('disconnect',()=>{void shutdown();});process.on('SIGTERM',()=>{void shutdown();});process.on('SIGINT',()=>{void shutdown();});
const initializedMarker='.orchestra-initialized';
const databaseOwnership='orchestra-native-v1\n';
const provisionId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function statIfPresent(path:string){
 try{return await lstat(path);}
 catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return undefined;}
}
async function requireFirstProvision(root:string,recovering=false){
 // Credentials are saved before initdb starts. A killed initdb may also
 // leave a partial cluster. Anything else could be a populated installation
 // whose database was omitted during restore. Never initialize over it.
 const entries=await readdir(root,{withFileTypes:true});
 if(recovering&&!entries.some(entry=>entry.name==='credentials.enc'))throw new Error('Missing first-install credentials');
 for(const entry of entries){
  const {name}=entry;
  if(recovering&&name==='postgres'&&entry.isDirectory())continue;
  if(entry.isFile()&&(name==='credentials.enc'||(name.startsWith('.vault-')&&provisionId.test(name.slice(7))))){
   const envelope=await lstat(join(root,name));
   if(envelope.isFile()&&(envelope.mode&0o077)===0&&envelope.size<=16384&&(name!=='credentials.enc'||envelope.size>0))continue;
  }
  if(entry.isDirectory()&&(name==='postgres.pending'||(name.startsWith('postgres.interrupted-')&&provisionId.test(name.slice('postgres.interrupted-'.length))))){
   const children=await readdir(join(root,name));
   if(!children.includes('postmaster.pid')&&!children.includes('postmaster.opts'))continue;
  }
  throw new Error('Incomplete local profile. Restore the matching credentials and database together.');
 }
}
async function rememberInitializedProfile(root:string){
 const path=join(root,initializedMarker);
 const existing=await statIfPresent(path);
 if(existing){
  if(!existing.isFile()||existing.size!==0)throw new Error('Invalid profile initialization marker');
  return;
 }
 // Additive for older, verified installations. Keep the marker outside
 // postgres so a missing cluster is detectable even before a first upload.
 await writeExclusive(path,'');
 await syncDirectory(root);
}
async function initialize(config:Config){
 const began=performance.now(),elapsed=()=>Math.round(performance.now()-began);
 stage='provisioning database';
 const {root,bundle,vault}=config;
 installationRoot=root;
 await mkdir(root,{recursive:true,mode:0o700});
 const stat=await lstat(root);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Unsafe application directory');
 // Load the application graph alongside native database initialization.
 // No engine can start until role setup and the migration ledger are ready.
 let engineModulesLoadedMs:number|undefined;
 const loadEngine=()=>import('./engine.js').then(module=>{engineModulesLoadedMs=elapsed();return module;},()=>null);
 let loadingEngine:ReturnType<typeof loadEngine>|undefined;
 const cluster=join(root,'postgres');
 const marker=join(cluster,'.orchestra-owned');
 const bin=join(bundle,'native/pgsql/bin');const executable=(name:string)=>join(bin,name+(process.platform==='win32'?'.exe':''));
 const prior=await statIfPresent(cluster);
 const fresh=!prior;
 let installingId:string|undefined;
 const identity=async(path:string)=>clusterIdentity(await run(executable('pg_controldata'),['-D',path]));
 if(prior){
  if(!prior.isDirectory())throw new Error('Unsafe database directory');
  const owned=await lstat(marker);
  if(!owned.isFile()||owned.size!==Buffer.byteLength(databaseOwnership)||(await readFile(marker,'utf8'))!==databaseOwnership)throw new Error('Unowned database');
  if(await statIfPresent(join(cluster,provisionJournal))){
   await requireFirstProvision(root,true);
   installingId=await identity(cluster);
   await verifyProvision(cluster,vault.installation.loopback,installingId);
  }
 }
 if(fresh){
  await requireFirstProvision(root);
  const pending=join(root,'postgres.pending');
  // Preserve interrupted initialization for inspection, never erase user data.
  try{const stat=await lstat(pending);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Unsafe pending database');await rename(pending,join(root,`postgres.interrupted-${randomUUID()}`));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  await mkdir(pending,{mode:0o700});
  // macOS initdb reads the pipe directly: no plaintext bootstrap secret file.
  // Windows needs an independently qualified protected-handle equivalent.
  if(process.platform!=='darwin')throw new Error('Windows credential bootstrap is not qualified');
  const initialized=run(executable('initdb'),['-D',pending,'-U','orchestra_admin','--pwfile','/dev/stdin','--auth-host=scram-sha-256','--auth-local=scram-sha-256','--encoding=UTF8','--no-locale'],{},vault.admin+'\n');
  loadingEngine=loadEngine();
  await initialized;
  if(stopping)throw new Error('Runtime stopping');
  await requireFirstProvision(root);
  installingId=await identity(pending);
  await writeExclusive(join(pending,'.orchestra-owned'),databaseOwnership);
  await beginProvision(pending,vault.installation.loopback,installingId);
  await requireFirstProvision(root);
  await rename(pending,cluster);
  await syncDirectory(root);
 }
 if((await lstat(cluster)).isSymbolicLink())throw new Error('Unsafe database directory');
 const port=await freePort();
 stage='starting database';
 postgres=spawn(process.execPath,[join(bundle,'backend/dist/src/desktop/postgres-watchdog.js')],{env:environment,stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
 postgres.send?.({executable:executable('postgres'),cluster,port});
 postgres.on('error',()=>{send({type:'failed'});void shutdown(true);});
 postgres.once('exit',()=>{if(!stopping){send({type:'failed'});void shutdown(true);}});
 loadingEngine??=loadEngine();
 const sqlEnv={PGPASSWORD:vault.admin};
 const sql=(query:string,database='postgres')=>run(executable('psql'),['-X','-w','-h','127.0.0.1','-p',String(port),'-U','orchestra_admin','-d',database,'-v','ON_ERROR_STOP=1','-A','-t'],sqlEnv,query);
 let ready=false;
 for(let attempt=0;attempt<100&&!stopping;attempt++){
  try{await sql('SELECT 1');ready=true;break;}catch{await new Promise(resolve=>setTimeout(resolve,100));}
 }
 if(!ready||stopping)throw new Error('Owned database did not become ready');
 const databaseReadyMs=elapsed();
 const databaseUrl=`postgresql://orchestra_admin:${vault.admin}@127.0.0.1:${port}/orchestra?schema=public`;
 stage='applying migrations';
 const approved=readMigrationManifest(join(bundle,'backend/prisma/migrations'));
 // Match the running server to the cluster inspected before promotion.
 // Existing profiles without a first-install proof always require history.
 if(installingId&&await sql('SELECT system_identifier::text FROM pg_control_system()')!==installingId)
  throw new Error('First-install database identity changed');
 if(fresh)await sql('CREATE DATABASE orchestra');
 const initialLedger=fresh||!!installingId&&await resumeProvision(sql);
 const usedMigrationFastPath=await ensureNativeMigrations(approved,{
  fresh:initialLedger,
  read:async()=>JSON.parse(await sql(migrationLedgerSql,'orchestra')),
  prepare:async()=>{
   await sql("DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$; DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$; DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$; CREATE SCHEMA IF NOT EXISTS extensions; ALTER DATABASE orchestra SET search_path TO public,extensions;",'orchestra');
  },
  deploy:async()=>{
   await run(process.execPath,[join(bundle,'backend/node_modules/prisma/build/index.js'),'migrate','deploy','--schema',join(bundle,'backend/prisma/schema.prisma')],{DATABASE_URL:databaseUrl});
  }
 });
 // Retire and sync the proof before creating any runtime role or serving.
 if(installingId)await finishProvision(cluster);
 const migrationsReadyMs=elapsed();
 await sql(`${repairLegacyDesktopAttemptsSql}
 DO $$ BEGIN CREATE ROLE orchestra_desktop_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
 ALTER ROLE orchestra_desktop_runtime PASSWORD '${vault.runtime}';
 GRANT USAGE ON SCHEMA public,extensions TO orchestra_desktop_runtime;
 GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO orchestra_desktop_runtime;
 DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP
 EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO orchestra_desktop_runtime',t.tablename);
 IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t.tablename AND policyname='desktop_runtime_access') THEN EXECUTE format('CREATE POLICY desktop_runtime_access ON public.%I TO orchestra_desktop_runtime USING (true) WITH CHECK (true)',t.tablename); END IF; END LOOP; END $$;`,'orchestra');
 const grantsReadyMs=elapsed();
 stage='starting engine';
 const loaded=await loadingEngine;
 if(!loaded||stopping)throw new Error('Local engine unavailable');
 const {createLocalEngine}=loaded;
 engine=await createLocalEngine({databaseUrl:`postgresql://orchestra_desktop_runtime:${vault.runtime}@127.0.0.1:${port}/orchestra?schema=public`,installationRoot:root,secrets:vault.installation,port:await freePort(),ai:config.ai});
 aiConfigured=!!config.ai;
 const db=engine.context.prisma;
 // Installation-local principal, not a hosted account or verified email identity.
 stage='initializing local identity';
 owner=await db.$transaction(async tx=>{
  const existing=await tx.user.findUnique({where:{normalizedEmail:'local-owner@localhost.invalid'}});if(existing)return {id:existing.id,orgId:existing.orgId};
  const organization=await tx.organization.create({data:{name:'Local installation',slug:'local-installation'}});
  return tx.user.create({data:{orgId:organization.id,email:'local-owner@localhost.invalid',normalizedEmail:'local-owner@localhost.invalid',displayName:'Local owner',globalRole:'owner',workspaceRoleDefault:'manager'},select:{id:true,orgId:true}});
 });
 // Finish a pending permission change before exposing HTTP or MCP access.
 if(config.pendingSourceAccess){
  stage='reconciling source access';
  await applyDesktopSourceAccess(db,owner,config.pendingSourceAccess);
 }
 await rememberInitializedProfile(root);
 stage='listening';await engine.start();const address=engine.app.server.address();
 const publishAuthority=()=>{if(!stopping&&!sourceChangePending&&engine&&owner&&address&&typeof address==='object')send({type:'authority',value:{port:address.port,token:engine.localToken,bearer:engine.app.jwt.sign({userId:owner.id,orgId:owner.orgId,typ:'access',globalRole:'owner',workspaceRoleDefault:'manager'},{expiresIn:'15m'})}});};
 mcpSocket=await startMcpSocket(root,async(authorization,request)=>{
  if(stopping||sourceChangePending)throw new Error('Runtime unavailable');
  const reply=await engine!.context.services.mcpService.handleJsonRpc(authorization,request);
  if(stopping||sourceChangePending)throw new Error('Runtime unavailable');
  return reply;
 });
 publishAuthority();setInterval(publishAuthority,5*60*1000).unref();send({type:'ready',port:address&&typeof address==='object'?address.port:undefined,
  startup:{databaseReadyMs,migrationsReadyMs,grantsReadyMs,engineModulesLoadedMs,engineReadyMs:elapsed(),usedMigrationFastPath}});
}
async function bootstrap(organization:ActiveOrganizationAuthorization){
 if(!engine||!owner)throw new Error('Runtime unavailable');
 const [user,projects,state]=await Promise.all([engine.context.prisma.user.findUniqueOrThrow({where:{id:organization.userId,orgId:organization.orgId,isActive:true},include:{organization:true}}),engine.context.services.projectService.listProjects(organization.userId,organization.orgId),readLocalState(installationRoot)]);
 const workspaces=projects.map(project=>({projectId:project.id,name:project.name,slug:project.slug,organizationId:user.orgId,organizationName:user.organization.name,organizationSlug:user.organization.slug,role:project.projectRole,current:project.id===state.projectId}));
 return {user:{id:user.id,orgId:user.orgId,email:user.email,displayName:user.displayName,globalRole:organization.globalRole,workspaceRoleDefault:organization.workspaceRoleDefault,emailVerified:false,emailVerifiedAt:null,organization:user.organization},workspaces,mode:'desktop-local',aiConfigured,semanticSearchAvailable:engine.semanticSearchAvailable,semanticSearchReason:engine.semanticSearchReason,onboarded:state.onboarded??false};
}
async function command(value:unknown,selection?:unknown){
 if(!engine||!owner||stopping||sourceChangePending)throw new Error('Runtime unavailable');
 const organization=await authorizeActiveOrganization(engine.context.prisma,owner.id,owner.orgId);
 const base=z.object({operation:z.string()}).parse(value);
 const services=engine.context.services;
 const listProjects=()=>withAuthenticatedRequest(organization,()=>services.projectService.listProjects(organization.userId,organization.orgId));
 const loadBootstrap=()=>withAuthenticatedRequest(organization,()=>bootstrap(organization));
 switch(base.operation){
  case 'desktop.mcp.inspect': {
   const input=desktopMcpInspectionSchema.parse(value);
   if(input.actorUserId!==owner.id||(await readLocalState(installationRoot)).projectId!==input.projectId)
    throw new Error('Current local workspace required');
   const verified=await services.mcpService.verifyDesktopPairings({userId:owner.id,orgId:owner.orgId},input);
   return {version:1,verified};
  }
  case 'desktop.slack.disconnect':{
   const input=desktopSlackDisconnectSchema.parse(value);
   await applyDesktopSourceAccess(engine.context.prisma,owner,{operation:'desktop.source.access',provider:'slack',teamId:input.teamId,action:'retain'});
   return {disconnected:true};
  }
  // These adapters are needed only after an explicit import. Loading Slack's
  // job and message services at module evaluation used to delay PostgreSQL.
  case 'desktop.slack.ingest':{
   const {ingestDesktopSlack}=await import('./slack-ingest.js');
   if(stopping)throw new Error('Runtime stopping');
   return ingestDesktopSlack(engine.context.prisma,owner,value);
  }
  case 'desktop.github.ingest':{
   const {ingestDesktopGitHub}=await import('./github-ingest.js');
   if(stopping)throw new Error('Runtime stopping');
   return ingestDesktopGitHub(engine.context.prisma,owner,value);
  }
  case 'desktop.drive.ingest':return ingestDesktopDrive(engine.context.prisma,owner,value,services.documentService);
  case 'desktop.drive.revision':return findStoredDesktopDriveRevision(engine.context.prisma,owner,value);
  case 'local.bootstrap':z.object({operation:z.literal('local.bootstrap')}).strict().parse(value);return loadBootstrap();
  case 'local.onboard':{z.object({operation:z.literal('local.onboard')}).strict().parse(value);await saveLocalState(installationRoot,undefined,true);return loadBootstrap();}
  case 'workspace.list':z.object({operation:z.literal('workspace.list')}).strict().parse(value);return listProjects();
  case 'workspace.create':{
   const input=z.object({operation:z.literal('workspace.create'),name:z.string().trim().min(1).max(100)}).strict().parse(value);
   return withAuthenticatedRequest(organization,()=>services.projectService.createProject({
    orgId:organization.orgId,actorUserId:organization.userId,name:input.name
   }));
  }
  case 'workspace.select':{const input=z.object({operation:z.literal('workspace.select'),projectId:z.string().guid()}).strict().parse(value);const available=await listProjects();const selected=available.find(project=>project.id===input.projectId);if(!selected)throw new Error('Unauthorized workspace');await saveLocalState(installationRoot,input.projectId);const result=await loadBootstrap();return {...result,workspace:result.workspaces.find(project=>project.projectId===input.projectId)};}
  case 'evidence.upload':return uploadNativeEvidence(engine.context.prisma,organization,value,selection,services.documentService);
  case 'socrates.ask':{
   const input=z.object({operation:z.literal('socrates.ask'),projectId:z.string().guid(),requestId:z.string().guid(),question:z.string().trim().min(1).max(10000),sessionId:z.string().guid().optional(),selectedSources:z.array(z.enum(['documents','google_drive','slack','communications','timeline','live_doc','socrates_history','team','subscriptions','github','notion','vscode'])).min(1).max(12).optional()}).strict().parse(value);
   if(streams.size>=2||streams.has(input.requestId))throw new Error('Stream limit');const controller=new AbortController();streams.set(input.requestId,controller);
   try{return await withAuthenticatedRequest(organization,()=>services.socratesService.askV1ProjectMemory({projectId:input.projectId,actorUserId:organization.userId,question:input.question,sessionId:input.sessionId,selectedSources:input.selectedSources,signal:controller.signal,onDelta:delta=>{send({type:'delta',requestId:input.requestId,delta});}}));}finally{streams.delete(input.requestId);}
  }
  case 'socrates.cancel':{const input=z.object({operation:z.literal('socrates.cancel'),requestId:z.string().guid()}).strict().parse(value);streams.get(input.requestId)?.abort();return {cancelled:true};}
  default:throw new Error('Unsupported operation');
 }
}
process.on('message',(message:unknown)=>{
 if(!message||typeof message!=='object')return;
 const event=message as Record<string,unknown>;
 if(event.type==='shutdown'){void shutdown();return;}
 if(event.type==='source-access'&&typeof event.id==='string'){
  // This is a privileged supervisor message, outside the renderer job queue.
  // On failure keep the barrier closed through shutdown. Only a fresh host
  // applying the encrypted pending receipt before start() can serve again.
  const id=event.id;
  const fail=()=>{
   send({type:'result',id,result:{ok:false,error:{code:'source_access_changed',message:'Source access could not be confirmed.'}}});
   void shutdown(true);
  };
  if(!engine||!owner||stopping||sourceControlBusy){fail();return;}
  const runtime=engine;
  sourceControlBusy=true;
  const suspend=()=>{
   if(sourceChangePending)return;
   sourceChangePending=true;
   runtime.setSourceChangePending(true);
   for(const stream of streams.values())stream.abort();
  };
  const parsed=desktopSourceAccessSchema.safeParse(event.command);
  if(!parsed.success){fail();return;}
  // A routine listing with no losses must leave healthy answers running.
  // For an inventory comparison suspend as soon as the DB identifies loss.
  if(parsed.data.action!=='retain'&&!('visibleResourceIds' in parsed.data&&parsed.data.visibleResourceIds))suspend();
  void applyDesktopSourceAccess(runtime.context.prisma,owner,parsed.data,suspend).then(data=>{
   if(stopping){fail();return;}
   if(sourceChangePending)runtime.setSourceChangePending(false);
   sourceControlBusy=false;
   sourceChangePending=false;
   send({type:'result',id,result:{ok:true,data}});
  }).catch(fail);
  return;
 }
 if(event.type==='revoke-ai'&&typeof event.id==='string'){
  if(!engine||stopping){send({type:'result',id:event.id,result:{ok:false,error:{code:'runtime_unavailable',message:'Runtime unavailable'}}});return;}
  engine.revokeAi();
  aiConfigured=false;
  send({type:'result',id:event.id,result:{ok:true,data:{revoked:true}}});
  return;
 }
 if(event.type==='initialize'&&!initializing){initializing=true;void Promise.resolve().then(()=>initialize(configSchema.parse(event.config))).catch(()=>{send({type:'failed',stage});void shutdown(true);});return;}
 if(event.type==='command'&&typeof event.id==='string')void command(event.command,event.selection).then(data=>send({type:'result',id:event.id,result:{ok:true,data}})).catch(()=>send({type:'result',id:event.id,result:{ok:false,error:{code:'operation_failed',message:'The local operation failed. No success has been confirmed.'}}}));
});
