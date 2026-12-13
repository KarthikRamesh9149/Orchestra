// Local interruption drill. One fresh disposable native profile. No application GUI or OS credentials.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,existsSync,realpathSync,rmSync,lstatSync} from 'node:fs'
import {dirname,relative,resolve,join} from 'node:path'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {ScaleHost,createOfflineFixture} from './benchmark-scale-native.mjs'
import {verifyNativeBundle} from '../../apps/desktop/src/integrity.ts'
import {setTimeout as wait} from 'node:timers/promises'
// Run after the backend comparison and native manifest receipts have been
// generated in a clean qualification directory. Never accept a database,
// profile, executable or package path from the caller.
const root=resolve(dirname(fileURLToPath(import.meta.url)), '../..')
assert.equal(root,process.cwd())
assert.equal(realpathSync(root),root)
assert.equal(process.platform,'darwin')
assert.equal(process.arch,'arm64')
assert.equal(process.argv.length,4,'Expected package|emit and the exact frozen SHA')
const packaged=process.argv[2]==='package'
assert.ok(packaged||process.argv[2]==='emit')
assert.match(process.argv[3],/^[0-9a-f]{40}$/)
const git=(...params)=>execFileSync('/usr/bin/git',params,{encoding:'utf8'}).trim()
const revision=git('rev-parse','HEAD')
assert.equal(revision,process.argv[3])
assert.equal(git('status','--porcelain'),'')
const evidence=resolve('artifacts/mission/ten/qualification/'+revision.slice(0,12))
assert.equal(realpathSync(evidence),evidence)
const packageDir=packaged?readFileSync(join(evidence,'package.txt'),'utf8').trim():null
if(packaged) {
 assert.match(relative(join(root,'.desktop/packages'),packageDir),/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/Orchestra Desktop Internal-darwin-arm64$/)
 assert.equal(realpathSync(packageDir),packageDir)
}
const bundle=packaged?join(packageDir,'Orchestra Desktop Internal.app/Contents/Resources/runtime'):resolve('.desktop/runtime')
const dist=packaged?join(bundle,'backend/dist'):resolve('dist')
const hash=data=>createHash('sha256').update(data).digest('hex')
const sha=p=>hash(readFileSync(p))
assert.equal(realpathSync(bundle),bundle)
assert.equal(realpathSync(dist),dist)
if(packaged) {
 const pkg=JSON.parse(readFileSync(join(evidence,'backend-byte-check.json')))
 assert.equal(pkg.candidate,revision);assert.equal(pkg.equal,true)
 assert.equal(pkg.packaged,sha(join(evidence,'packaged-backend.sha256')))
 assert.equal(sha(join(bundle,'native-manifest.json')),JSON.parse(readFileSync(join(evidence,'final-native.json'))).packaged)
}
const emit=resolve('artifacts/mission/ten/restore/frozen-'+revision.slice(0,12)+'/dist-sha256.txt')
assert.equal(realpathSync(emit),emit)
const reference=readFileSync(emit,'utf8')
const inputs=['native-host','publication','publication-runtime','publication-entry','engine']
for(const name of inputs) {
 const f='src/desktop/'+name+'.js'
 assert.ok(reference.split('\n').includes(sha(join(dist,f))+'  dist/'+f))
}
await verifyNativeBundle(bundle)
const options={packaged,bundle,dist},fixture=await createOfflineFixture(options)
const {host:original,directory,profile}=fixture
assert.equal(realpathSync(directory),directory);assert.match(directory,/^\/private\/tmp\/orchestra-native-scale-\w{6}$/)
const profileParent=lstatSync(directory)
assert.ok(profileParent.isDirectory() && profileParent.uid===process.getuid() && (profileParent.mode & 0o077)===0)
const marker=join(profile,'postgres/postmaster.pid')
const start=performance.now()
const elapsed=()=>Math.round(performance.now()-start)
const note=(name,fields={})=>console.log(JSON.stringify({name,elapsedMs:elapsed(),...fields}))
let host=original,stage='initial start',blocker,dead=false
async function until(name,limit,fn,pause=200) {
 stage=name;const end=performance.now()+limit
 do{const value=await fn();if(value)return value;await wait(pause)}while(performance.now()<end)
 throw new Error('deadline')
}
async function api(path,body) {
 const {port,token,bearer}=host.authority
 assert.ok(port>1023&&port<=65535&&token&&bearer&&path.startsWith('/v1/'))
 const r=await fetch('http://127.0.0.1:'+port+path,{redirect:'error',signal:AbortSignal.timeout(20000),
  headers:{'x-orchestra-local-token':token,authorization:'Bearer '+bearer,...(body?{'content-type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})})
 if(!r.ok){note('request_failed',{status:r.status});throw new Error('request')}
 const data=await r.json();assert(!data.error);return data.data
}
const sql=async query=>JSON.parse((await host.sql(query,7000)).trim())
try {
 note('inputs',{revision,packaged,script:sha(process.argv[1]),worker:sha(join(dist,'src/desktop/publication-entry.js')),runtime:sha(join(bundle,'native-manifest.json')),time:new Date().toISOString()})
 await host.start();assert(!(await host.command({operation:'local.bootstrap'})).aiConfigured)
 stage='create project'
 const project=(await host.command({operation:'workspace.create',name:'Studio records recovery'})).id
 assert.match(project,/^[0-9a-f-]{36}$/)
 const base='/v1/projects/'+project
 const active=()=>sql(`SELECT jsonb_build_object(
 'waiting',(SELECT count(*) FROM pg_stat_activity a WHERE a.datname=current_database() AND a.wait_event_type='Lock'
 AND EXISTS(SELECT FROM pg_locks l WHERE l.pid=a.pid AND l.relation='public.artifact_versions'::regclass AND l.mode='RowExclusiveLock' AND NOT l.granted)
 AND EXISTS(SELECT FROM pg_stat_activity g WHERE g.pid=ANY(pg_blocking_pids(a.pid)) AND g.application_name='orchestra_receipt_probe')),
 'effects',(SELECT count(*) FROM artifact_versions WHERE project_id='${project}'),
 'claims',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',md5(j.id::text),'status',j.status,'attempts',j.attempts,'fence',j.fence,'ledger',r.status,'ledgerAttempts',r.attempt_count,'error',j.failure_code,'owned',j.owner_token IS NOT NULL,'leased',j.lease_until IS NOT NULL)), '[]'::jsonb)
 FROM desktop_jobs j LEFT JOIN job_runs r ON r.job_type=j.name AND r.idempotency_key=j.idempotency_key
 WHERE j.name='generate_source_package' AND j.payload->>'projectId'='${project}'))`)
 const clean=await active();assert.equal(clean.effects,0);assert.equal(clean.claims.length,0)
 stage='lock fixture'
 blocker=host.sql("BEGIN; SET LOCAL application_name='orchestra_receipt_probe'; LOCK public.artifact_versions IN SHARE MODE; SELECT pg_sleep(55); ROLLBACK;",70000).then(()=>false,()=>true)
 await until('confirm fixture lock',6000,()=>sql("SELECT EXISTS(SELECT FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.relation='public.artifact_versions'::regclass AND l.mode='ShareLock' AND l.granted AND a.application_name='orchestra_receipt_probe')::text"))
 stage='upload'
 const doc=(await api(base+'/documents/upload',{kind:'reference',title:'Studio closure register',visibility:'internal',sourceLabel:'Offline recovery',makePrimaryLiveDoc:false,pastedText:'The west studio closes at five on Thursday. The duty manager records each key return in the daily register. The gallery has ten skylights.'})).documentId
 assert.match(doc,/^[0-9a-f-]{36}$/)
 const held=await until('observe uncommitted publication',30000,async()=>{const a=await active();return a.waiting===1&&a.claims.length===1&&a},100)
 note('blocked',held)
 const job=held.claims[0]
 assert.equal(held.effects,0);assert.ok(job.owned&&job.leased&&job.status==='running'&&job.fence===1&&job.attempts===1)
 stage='owned child interruption'
 const child=host.child;assert(child&&child.connected&&child.exitCode===null&&child.signalCode===null)
 const exit=once(child,'exit');assert.equal(child.kill('SIGKILL'),true)
 const [code,signal]=await exit;dead=true;assert.equal(code,null);assert.equal(signal,'SIGKILL')
 await until('watchdog cleanup',22000,()=>!existsSync(marker),100)
 assert.equal(await blocker,true);note('watchdog_stopped_database',{markerCleared:true})
 host=new ScaleHost(options,profile,original.bundle,original.vault);dead=false
 stage='restart';await host.start();assert(!(await host.command({operation:'local.bootstrap'})).aiConfigured)
 const after=await active();note('after_restart',after)
 assert.equal(after.effects,0);assert.equal(after.waiting,0);assert.equal(after.claims.length,1)
 assert.equal(after.claims[0].id,job.id)
 const failed=await until('unmodified lease expiry and reconciliation',55000,async()=>{
  const a=await active()
  assert.equal(a.effects,0);assert.equal(a.claims[0].id,job.id);assert.equal(a.claims[0].attempts,1)
  return a.claims[0].status==='failed'&&a.claims[0].ledger==='failed'&&a
 },350)
 note('expired',failed)
 const f=failed.claims[0]
 assert.ok(!f.owned&&!f.leased&&f.error==='worker_lease_expired'&&f.ledgerAttempts===1)
 stage='signed manager retry'
 const accepted=await api(base+'/brain/rebuild',{})
 assert.equal(accepted.queued,true);note('signed_rebuild')
 const completed=await until('all five committed stages',50000,async()=>{
  const a=await active();return a.effects===5&&a.claims[0].status==='completed'&&a
 })
 note('after_rebuild',completed);const c=completed.claims[0]
 assert.ok(completed.claims.length===1&&c.id===job.id&&c.attempts===2&&c.fence===2&&c.ledgerAttempts===2&&c.ledger==='completed'&&!c.owned&&!c.leased&&!c.error)
 async function inspect(){
  const rows=await sql(`SELECT jsonb_agg(jsonb_build_object('stage',artifact_type,'accepted',status='accepted','n',version_number,'id',id,'match',EXISTS(SELECT FROM documents d JOIN document_versions v ON v.id=d.current_version_id WHERE d.id='${doc}' AND d.project_id=a.project_id AND EXISTS(SELECT FROM jsonb_array_elements(a.payload_json->'__lineage'->'refs') AS pin WHERE pin->>'kind'='document_version' AND pin->>'id'=v.id::text AND pin->>'revision'=v.parse_revision::text))) ORDER BY artifact_type) FROM artifact_versions a WHERE project_id='${project}'`)
  assert.equal(rows.length,5);assert.equal(new Set(rows.map(x=>x.stage)).size,5)
  assert.ok(rows.every(x=>x.match&&x.accepted&&x.n===1));const ids=Object.fromEntries(rows.map(x=>[x.stage,x.id]))
  assert.deepEqual(Object.keys(ids).sort(),['brain_graph','clarified_brief','live_doc','product_brain','source_package'])
  const brain=await api(base+'/brain/current'),live=await api(base+'/live-doc/current')
  assert.equal(brain.currentBrain?.artifactId,ids.product_brain)
  assert.equal(live.version?.artifactVersionId,ids.live_doc)
  return hash(JSON.stringify(rows))
 }
 stage='signed reads and lineage';const digest=await inspect();note('verified_publication',{digest})
 stage='orderly stop';await host.stop();assert.ok(host.timing.normalExit&&!existsSync(marker))
 stage='reopen published state';await host.start();assert.equal(await inspect(),digest)
 assert.deepEqual(await active(),completed)
 await host.stop();assert.ok(host.timing.normalExit&&!existsSync(marker))
 stage='closing integrity check'
 assert.equal(git('rev-parse','HEAD'),revision);assert.equal(git('status','--porcelain'),'')
 await verifyNativeBundle(bundle)
 for(const name of inputs) {
  const f='src/desktop/'+name+'.js'
  assert.ok(reference.split('\n').includes(sha(join(dist,f))+'  dist/'+f))
 }
 note('reopened',{digest,shutdownMs:host.timing.closeMs,passed:true})
} catch(error) {
 note('failure',{stage,code:['ERR_ASSERTION','ETIMEDOUT','ECONNREFUSED','ENOENT'].includes(error.code)?error.code:'drill_error',line:error.stack?.match(/publication-interrupt[^:]+:(\d+):/)?.[1]})
 process.exitCode=1
} finally {
 if(host.child&&!dead)try{await host.stop()}catch{note('cleanup_failure');process.exitCode=1}
 if(blocker)await blocker
 const end=lstatSync(directory)
 if(!existsSync(marker)&&(!host.child||dead)&&end.ino===profileParent.ino&&end.dev===profileParent.dev&&realpathSync(directory)===directory) {
  rmSync(directory,{recursive:true});note('removed_owned_fixture',{removed:!existsSync(directory)})
 } else {note('fixture_retained',{path:directory});process.exitCode=1}
}