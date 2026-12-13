// node --import tsx scripts/desktop/probe-native-lifecycle.mjs
// No profile, URL, key file or bundle arguments. Test only disposable data.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyNativeBundle } from '../../apps/desktop/src/integrity.ts';
import { loadVault } from '../../apps/desktop/src/vault.ts';
import { provisionJournal } from '../../src/desktop/first-provision.ts';
import { readMigrationManifest } from '../../src/desktop/migration-manifest.ts';

const repo=join(import.meta.dirname,'../..');
const runtime=join(repo,'.desktop/runtime');
const migrations=join(repo,'prisma/migrations');
const report={version:1,checks:[],cleanup:false,scope:'source host, verified native PostgreSQL, disposable data, no UI or real AI'};
let stage='preflight',root,host,cluster,adminRunning=false;
function check(name,value){assert(value,name);report.checks.push(name);}
function identity(){
  const hash=createHash('sha256');
  for(const file of ['src/desktop/migration-manifest.ts','src/desktop/first-provision.ts','src/desktop/native-host.ts','src/desktop/postgres-lifecycle.ts',
    'src/desktop/source-access.ts','src/desktop/source-access-contract.ts','src/desktop/ai-provider.ts',
    'src/desktop/postgres-watchdog.ts','src/desktop/engine.ts','src/lib/jobs/postgres.ts','src/lib/jobs/postgres-worker.ts',
    'apps/desktop/src/vault.ts','scripts/desktop/native-smoke.mjs','scripts/desktop/probe-native-lifecycle.mjs','tests/desktop-lifecycle-postgres.mjs'])
    hash.update(readFileSync(join(repo,file)));
  return hash.update(JSON.stringify([...readMigrationManifest(migrations)].sort())).digest('hex');
}
try {
  assert.equal(process.argv.length,2);
  assert.equal(process.platform,'darwin');
  assert.notEqual(process.getuid(),0);
  const fs=statfsSync('/private/tmp');
  assert(fs.bavail*fs.bsize>6*1024**3);
  process.umask(0o077);
  await verifyNativeBundle(runtime);
  report.inputs=identity();
  root=mkdtempSync('/private/tmp/orch-guard-');
  const stat=lstatSync(root);
  assert(stat.isDirectory()&&stat.uid===process.getuid()&&!(stat.mode&0o077));
  const env={HOME:root,PATH:'',TMPDIR:root,LANG:'C',LC_ALL:'C',NODE_ENV:'production',CHECKPOINT_DISABLE:'1'};
  const bundle=join(root,'runtime'),backend=join(bundle,'backend'),profile=join(root,'local');
  cluster=join(profile,'postgres');
  const marker=join(cluster,'postmaster.pid');
  // Synthetic protection only. Files contain opaque random handles. Their
  // test-only contents never leave memory or touch a system credential store.
  const secrets=new Map();
  const protection={isEncryptionAvailable:()=>true,
    encryptString:value=>{const id=randomBytes(32).toString('hex');secrets.set(id,value);return Buffer.from(id);},
    decryptString:bytes=>secrets.get(bytes.toString())};
  const vault=await loadVault(profile,protection);
  mkdirSync(join(profile,'postgres.pending'),{mode:0o700});
  writeFileSync(join(profile,'postgres.pending/interruption'),'keep');
  const entries=join(backend,'dist/src/desktop');
  mkdirSync(entries,{recursive:true});
  symlinkSync(join(runtime,'native'),join(bundle,'native'));
  const manifest=[...readMigrationManifest(migrations).keys()].sort();
  const last=manifest.at(-1);
  report.approved=manifest.length;
  assert(last&&manifest.length>1);
  const prisma=join(backend,'prisma');
  cpSync(join(repo,'prisma'),prisma,{recursive:true, filter:file=>file!==join(migrations,last)});
  writeFileSync(join(backend,'package.json'),'{"type":"module"}');
  // Suspend only the fixture host after the actual promotion rename. Its
  // ordinary shutdown handler must exit cleanly without starting a server.
  const hold=join(root,'pause-promotion');
  const pause=[
    'import fs from "node:fs/promises";import {existsSync} from "node:fs";',
    'import {syncBuiltinESMExports} from "node:module";',
    'if(existsSync('+JSON.stringify(hold)+')){',
    'const rename=fs.rename;fs.rename=async(from,to)=>{await rename(from,to);',
    'if(to==='+JSON.stringify(cluster)+'){process.send({type:"fixture-promoted"});await new Promise(()=>{});}};',
    'syncBuiltinESMExports();}'
  ].join('\n');
  for(const file of ['native-host','postgres-watchdog']){
    const source=pathToFileURL(join(repo,'src/desktop',file+'.ts')).href;
    writeFileSync(join(entries,file+'.js'),(file==='native-host'?pause:'')+'import {register} from '+JSON.stringify(import.meta.resolve('tsx/esm/api'))+
      '; register(); await import('+JSON.stringify(source)+');\n');
  }
  // Observe deploy invocations. A single intentional false success verifies
  // that a returning Prisma process alone cannot authorize the runtime.
  const cli=join(backend,'node_modules/prisma/build'),tracker=join(root,'deploys'),noOp=join(root,'no-op');
  mkdirSync(cli,{recursive:true});
  writeFileSync(join(cli,'index.js'),[
    'const fs=require("node:fs");',
    'fs.appendFileSync('+JSON.stringify(tracker)+',"1");',
    'if(fs.existsSync('+JSON.stringify(noOp)+'))process.exit(0);',
    'const result=require("node:child_process").spawnSync(process.execPath,['+
      JSON.stringify(join(repo,'node_modules/prisma/build/index.js'))+',...process.argv.slice(2)],{stdio:"inherit"});',
    'process.exit(result.status??1);'
  ].join('\n'));
  const deploys=()=>existsSync(tracker)?readFileSync(tracker).length:0;
  const pg=(name,args,input)=>execFileSync(join(runtime,'native/pgsql/bin',name),args,
    {cwd:root,env:{...env,PGPASSWORD:vault.admin},input,stdio:'pipe',timeout:30000,encoding:'utf8'}).trim();
  const sql=query=>pg('psql',['-X','-w','-q','-v','ON_ERROR_STOP=1','-h',root,'-U','orchestra_admin','-d','orchestra','-At'],query);
  const inspect=async fn=>{
    assert(!host&&!existsSync(marker));
    pg('pg_ctl',['-D',cluster,'-l',join(root,'test-db.log'),'-o',"-h '' -k "+root,'-w','start']);
    adminRunning=true;
    try {
      assert.equal(sql('SHOW data_directory'),cluster);
      assert.equal(sql('SHOW listen_addresses'),'');
      return await fn();
    } finally {
      pg('pg_ctl',['-D',cluster,'-w','-m','fast','stop']);
      adminRunning=false;
      assert(!existsSync(marker));
    }
  };
  const withdrawal={operation:'desktop.source.access',provider:'slack',teamId:'TLOCAL',action:'withdraw',visibleResourceIds:[]};
  let restoredProject;
  const launch=async(expectation,expectedDeploys,revoke=false,directory=profile)=>{
    const interrupted=expectation==='interrupted';
    const incomplete=expectation==='incomplete';
    const deny=expectation==='reject'||expectation==='pending_denied'||incomplete;
    const live=expectation==='live_denied'||expectation==='recovered';
    const replay=expectation==='pending_denied'||expectation==='recovered';
    const seedRestore=expectation==='prepare_restore',readRestore=expectation==='restored';
    let matchesWorkspace=false;
    const localMarker=join(directory,'postgres/postmaster.pid');
    let sourceResult;
    const states=[];
    let revokeAck=false,readyTiming;
    assert(!host&&!existsSync(localMarker));
    host=spawn(process.execPath,[join(entries,'native-host.js')],{cwd:root,env,stdio:['ignore','ignore','ignore','ipc']});
    const id=randomUUID();
    host.on('message',data=>{
      if(data.type==='fixture-promoted'){
        states.push(data.type);
        host.send({type:'shutdown'});
      }
      if(data.type==='authority'||data.type==='failed'||data.type==='ready')states.push(data.type);
      if(data.type==='failed')report.lastFailureStage=data.stage;
      if(data.type==='ready'){
        readyTiming=data.startup;
        if(seedRestore||readRestore){
          host.send({type:'command',id,command:seedRestore?{operation:'workspace.create',name:'Restored workspace'}:{operation:'local.bootstrap'}});
          return;
        }
        host.send(live?{type:'source-access',id,command:withdrawal}:revoke?{type:'revoke-ai',id}:{type:'shutdown'});
      }
      if(data.type==='result'&&data.id===id){
        if(seedRestore&&!restoredProject&&data.result?.ok&&data.result.data?.id){
          restoredProject=data.result.data.id;
          host.send({type:'command',id,command:{operation:'workspace.select',projectId:restoredProject}});
          return;
        }
        if(seedRestore||readRestore)matchesWorkspace=!!restoredProject&&data.result?.ok===true&&
          data.result.data?.workspaces?.some(row=>row.current&&row.projectId===restoredProject&&row.name==='Restored workspace');
        if(live){
          sourceResult=data.result?.ok===true&&data.result.data?.updated===true?'applied':data.result?.error?.code;
          // A failed control must stop its own host even with a live parent.
          if(expectation==='live_denied')return;
        }
        revokeAck=data.result?.ok===true&&data.result.data?.revoked===true;
        host.send({type:'shutdown'});
      }
    });
    const done=once(host,'exit',{signal:AbortSignal.timeout(90000)});
    host.send({type:'initialize',config:{bundle,root:directory,vault,...(replay?{pendingSourceAccess:withdrawal}:{})}});
    const [code,signal]=await done;
    host=undefined;
    assert.equal(signal,null);
    assert.equal(code,deny||expectation==='live_denied'?1:0);
    if(live)assert.equal(sourceResult,expectation==='live_denied'?'source_access_changed':'applied');
    assert.deepEqual(states,interrupted?['fixture-promoted']:deny?['failed']:['authority','ready']);
    if(deny)assert.equal(report.lastFailureStage,incomplete?'provisioning database':replay?'reconciling source access':'applying migrations');
    else if(!interrupted)assert.equal(readyTiming.usedMigrationFastPath,expectation==='fast'||live||seedRestore||readRestore);
    if(seedRestore||readRestore)assert(matchesWorkspace);
    if(revoke)assert(revokeAck);
    assert.equal(deploys(),expectedDeploys);
    assert(!existsSync(localMarker));
    check(stage,true);
  };

  stage='quit_immediately_after_promotion';
  const journal=join(cluster,provisionJournal),suspendedProof=join(root,'suspended-proof');
  writeFileSync(hold,'',{flag:'wx'});
  await launch('interrupted',0);
  rmSync(hold);
  const initialCluster=lstatSync(cluster).ino;
  const initialEnvelope=readFileSync(join(profile,'credentials.enc'));
  assert(!existsSync(join(cluster,'postmaster.opts'))&&!existsSync(join(profile,'.orchestra-initialized')));
  const proof=readFileSync(journal);
  stage='reject_corrupt_initial_proof';
  renameSync(journal,suspendedProof);
  writeFileSync(journal,Buffer.alloc(proof.length),{flag:'wx',mode:0o600});
  await launch('incomplete',0);
  rmSync(journal);
  stage='reject_unproven_missing_database';
  await launch('reject',0);
  renameSync(suspendedProof,journal);
  // A false CLI success simulates an interruption after CREATE DATABASE
  // but before a migration ledger exists. It cannot authorize the engine.
  stage='resume_promoted_cluster_without_ledger';
  writeFileSync(noOp,'',{flag:'wx'});
  await launch('reject',1);
  rmSync(noOp);
  assert.deepEqual(readFileSync(journal),proof);
  await inspect(()=>{
    assert.equal(sql("SELECT to_regclass('public._prisma_migrations') IS NULL"),'t');
    sql("CREATE TABLE public.preserved AS SELECT 'unchanged' AS value");
  });
  stage='reject_populated_database_without_ledger_even_with_proof';
  await launch('reject',1);
  await inspect(()=>{
    assert.equal(sql('SELECT value FROM public.preserved'),'unchanged');
    sql('DROP TABLE public.preserved');
  });
  stage='fresh_database_on_same_promoted_cluster';
  await launch('fresh',2);
  check('first_install_proof_retired',!existsSync(journal)&&lstatSync(cluster).ino===initialCluster&&
    initialEnvelope.equals(readFileSync(join(profile,'credentials.enc'))));
  const prior=readdirSync(profile).find(name=>name.startsWith('postgres.interrupted-'));
  check('interrupted_first_install_preserved',!!prior&&readFileSync(join(profile,prior,'interruption'),'utf8')==='keep');
  const revokeRead="REVOKE SELECT ON public.documents FROM orchestra_desktop_runtime";
  const noGrants=()=>assert.equal(sql("SELECT has_table_privilege('orchestra_desktop_runtime','public.documents','SELECT')"),'f');
  await inspect(()=>{assert.equal(Number(sql('SELECT count(*) FROM public._prisma_migrations')),manifest.length-1);sql(revokeRead);});
  cpSync(join(migrations,last),join(prisma,'migrations',last),{recursive:true});
  stage='false_success_rejected';
  writeFileSync(noOp,'');
  await launch('reject',3);
  await inspect(noGrants);
  rmSync(noOp);
  stage='exact_historical_prefix';
  await launch('prefix',4);
  stage='exact_reopen_and_revocation_ack';
  await launch('fast',4,true);
  // Simulate a storage failure in this probe's disposable cluster only. A
  // loss signalled at runtime must terminate the host. On the next start no
  // listener or authority may be issued until the same command can commit.
  await inspect(()=>sql('ALTER TABLE public.communication_connectors RENAME TO probe_unavailable_connectors'));
  stage='withdrawal_failure_stops_live_host';
  await launch('live_denied',4);
  stage='pending_failure_prevents_authority';
  await launch('pending_denied',4);
  await inspect(()=>sql('ALTER TABLE public.probe_unavailable_connectors RENAME TO communication_connectors'));
  stage='recovered_pending_and_live_ack';
  await launch('recovered',4);
  await inspect(()=>{
    assert.equal(Number(sql('SELECT count(*) FROM public._prisma_migrations')),manifest.length);
    sql('CREATE SCHEMA guard; CREATE TABLE guard.ledger AS TABLE public._prisma_migrations; '+revokeRead);
  });
  const ledger='public._prisma_migrations',first='(SELECT min(migration_name) FROM guard.ledger)';
  const restore='TRUNCATE '+ledger+'; INSERT INTO '+ledger+' SELECT * FROM guard.ledger; ';
  const corruptions=[
    ['checksum',"UPDATE "+ledger+" SET checksum=repeat('0',64) WHERE migration_name="+first],
    ['gap','DELETE FROM '+ledger+' WHERE migration_name='+first],
    ['newer',"UPDATE "+ledger+" SET migration_name='29990101000000_surprise' WHERE migration_name="+first],
    ['duplicate','UPDATE '+ledger+' SET migration_name='+first+' WHERE migration_name=(SELECT max(migration_name) FROM guard.ledger)'],
    ['unfinished','UPDATE '+ledger+' SET finished_at=NULL WHERE migration_name='+first],
    ['rolled_back','UPDATE '+ledger+' SET rolled_back_at=now() WHERE migration_name='+first],
    ['empty','TRUNCATE '+ledger],
    ['missing_ledger','ALTER TABLE '+ledger+' RENAME TO guard_missing']
  ];
  for(const [kind,statement] of corruptions){
    stage='reject_'+kind;
    await inspect(()=>{noGrants();sql(restore+statement);});
    await launch('reject',4);
    if(kind==='empty'){
      stage='reject_replayed_proof_with_empty_existing_ledger';
      writeFileSync(journal,proof,{flag:'wx',mode:0o600});
      await launch('incomplete',4);
      assert.deepEqual(readFileSync(journal),proof);
      rmSync(journal);
      await inspect(()=>assert.equal(sql('SELECT count(*) FROM '+ledger),'0'));
    }
  }
  stage='abort_pending_provider_and_fence_worker';
  await inspect(async()=>{
    noGrants();
    sql('ALTER TABLE public.guard_missing RENAME TO _prisma_migrations; '+restore+'GRANT SELECT ON public.documents TO orchestra_desktop_runtime;');
    const {checkRevokedWorker}=await import('../../tests/desktop-lifecycle-postgres.mjs');
    report.worker=await checkRevokedWorker(root,vault.runtime);
    check(stage,true);
  });
  stage='preserve_snapshot';
  await launch('prepare_restore',4);
  mkdirSync(join(profile,'data/files'),{recursive:true,mode:0o700});
  writeFileSync(join(profile,'data/files/fixture'),'owned bytes',{flag:'wx'});
  const credentials='credentials.enc',initialized='.orchestra-initialized';
  const copy=(from,to)=>cpSync(from,to,{recursive:true,force:false,errorOnExist:true});
  const envelope=readFileSync(join(profile,credentials));
  for(const missing of ['postgres',credentials]){
    // Reproduce an older backup from before the installation marker existed.
    const destination=join(root,'restore-'+missing);
    mkdirSync(destination,{mode:0o700});
    for(const name of [credentials,'postgres','workspace-state.json','data']){
      if(name!==missing)copy(join(profile,name),join(destination,name));
    }
    stage='reject_missing_'+missing;
    if(missing==='postgres'){
      await launch('incomplete',4,false,destination);
      assert(!existsSync(join(destination,'postgres.pending')));
      assert.deepEqual(readFileSync(join(destination,credentials)),envelope);
    }else{
      await assert.rejects(loadVault(destination,protection),/Incomplete local profile/);
      check(stage,secrets.size===1);
    }
    assert(!existsSync(join(destination,missing))&&!existsSync(join(destination,initialized)));
    assert.equal(readFileSync(join(destination,'data/files/fixture'),'utf8'),'owned bytes');
    stage='restore_matching_'+missing;
    copy(join(profile,missing),join(destination,missing));
    assert.deepEqual(await loadVault(destination,protection),vault);
    await launch('restored',4,false,destination);
    assert(existsSync(join(destination,initialized)));
    assert.deepEqual(readFileSync(join(destination,credentials)),envelope);
  }
  stage='reject_initialized_profile_without_workspace_or_cluster';
  const remnant=join(root,'restore-remnant');
  mkdirSync(remnant,{mode:0o700});
  for(const name of [credentials,initialized])copy(join(profile,name),join(remnant,name));
  await launch('incomplete',4,false,remnant);
  assert(!existsSync(join(remnant,'postgres')));
  for(const orphan of ['workspace-state.json','data','postgres.pending/postmaster.opts','provider-settings.enc']){
    stage='reject_orphan_'+orphan.replaceAll('/','_');
    const destination=join(root,'restore-'+stage);
    mkdirSync(destination,{mode:0o700});
    copy(join(profile,credentials),join(destination,credentials));
    if(orphan==='data'||orphan==='workspace-state.json')copy(join(profile,orphan),join(destination,orphan));
    else{
      if(orphan.startsWith('postgres.pending/'))mkdirSync(join(destination,'postgres.pending'));
      writeFileSync(join(destination,orphan),'preserve',{flag:'wx'});
    }
    await launch('incomplete',4,false,destination);
    assert(!existsSync(join(destination,'postgres'))&&existsSync(join(destination,orphan)));
    assert.deepEqual(readFileSync(join(destination,credentials)),envelope);
  }
  stage='native_smoke';
  const smoke=execFileSync(process.execPath,[join(repo,'scripts/desktop/native-smoke.mjs')],{cwd:root,
    env:{...env,ORCHESTRA_TEST_BUNDLE:bundle,ORCHESTRA_TEST_LAUNCHER:process.execPath,ORCHESTRA_TEST_ROOT:root},
    encoding:'utf8',stdio:'pipe',timeout:180000});
  check(stage,smoke.includes('Engine SIGKILL recovery passed')&&smoke.includes('Parent IPC loss recovery'));
  check('inputs_stable',identity()===report.inputs);
  report.deploys=deploys();
  delete report.lastFailureStage;
} catch {
  report.failure=stage;
  process.exitCode=1;
} finally {
  if(host?.connected)host.disconnect();
  if(host&&host.exitCode===null&&host.signalCode===null)
    await once(host,'exit',{signal:AbortSignal.timeout(20000)}).catch(()=>{});
  // Do not remove a live or ambiguous cluster after a failed test.
  if(root&&!adminRunning&&(!host||host.exitCode!==null||host.signalCode!==null)&&
     (!cluster||!existsSync(join(cluster,'postmaster.pid')))){
    const live=readdirSync(root).some(name=>(name.startsWith('native-smoke-')||name.startsWith('restore-'))&&existsSync(join(root,name,'postgres/postmaster.pid')));
    if(!live){rmSync(root,{recursive:true,force:true});report.cleanup=true;}
  }
  if(!report.cleanup)process.exitCode=1;
  console.log(JSON.stringify(report));
}
