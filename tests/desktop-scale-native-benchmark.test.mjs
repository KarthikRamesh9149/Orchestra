import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prismaIdentity,assessRetrieval,backfillProgress,observeBackfill,nativeP95Within,buildScaleFixture,completeSparse,durableProfile,fixtureContentHash,fixtureId,parseScaleArgs,recordNativeTiming,summarize} from '../scripts/desktop/benchmark-scale-native.mjs';

test('disk and latency measurements require default PostgreSQL durability even during bulk import',()=>{
  const settings={fsync:'on',full_page_writes:'on',synchronous_commit:'on',wal_level:'replica'};
  assert.equal(durableProfile(settings),true);
  assert.equal(durableProfile({...settings,wal_compression:'pglz',max_wal_size:'192MB'}),true);
  for(const key of Object.keys(settings)){
    assert.equal(durableProfile({...settings,[key]:'off'}),false);
    assert.equal(durableProfile({...settings,[key]:undefined}),false);
  }
});

test('seeded and settled evidence are distinct and missing sparse rows fail the settled gate',()=>{
  assert.equal(parseScaleArgs([]).indexState,'fresh');
  assert.equal(parseScaleArgs(['--index-state','settled']).indexState,'settled');
  assert.throws(()=>parseScaleArgs(['--index-state','bypass']));
  const state={total:40000,indexed:40000,failed:0,missing:0,pending:0};
  assert.equal(completeSparse(state,40000),true);
  for(const key of Object.keys(state)) assert.equal(completeSparse({...state,[key]:1},40000),false);
  assert.equal(completeSparse(state,0),false);
});

test('backfill requires progress across measured reads with no missing or failed chunks',()=>{
  assert.equal(parseScaleArgs(['--index-state','fresh','--backfill-reads','20']).backfillReads,20);
  assert.equal(parseScaleArgs([]).backfillReads,0);
  for(const count of ['0','19','21','NaN'])assert.throws(()=>parseScaleArgs(['--backfill-reads',count]));
  assert.throws(()=>parseScaleArgs(['--index-state','settled','--backfill-reads','20']));
  const point=(indexed)=>({total:40000,indexed,pending:40000-indexed,failed:0,missing:0});
  const valid=[point(32),point(160),point(256)];
  assert.equal(backfillProgress(valid,40000),true);
  for(const invalid of [
    [point(0),point(128),point(256)], [point(32),point(32),point(256)],
    [point(32),point(256),point(128)], [point(32),point(160),point(40000)],
    [point(32),{...point(128),missing:1},point(256)], [point(32),{...point(160),failed:1},point(256)],
    [point(32),point(160)], [point(32),point(160),{...point(256),pending:6}]
  ])assert.equal(backfillProgress(invalid,40000),false);
  assert.equal(backfillProgress(valid,10000),false);
});

test('native startup threshold requires a full sample and rejects missing, corrupt and late values',()=>{
  const data=Array(20).fill(2000);
  assert.equal(nativeP95Within(summarize(data),20,2000),true);
  for(const sample of [summarize(data.slice(1)),summarize([...data,2001,2002]),{samples:20,p95Ms:null},
    {samples:20,p95Ms:2000.1},{samples:20,p95Ms:-1},{samples:20,p95Ms:NaN}])
    assert.equal(nativeP95Within(sample,20,2000),false);
});

test('a bundled dist switches the entire native runtime and keeps the workload intact',()=>{
  const options=parseScaleArgs(['--bundle','/private/tmp/synthetic/runtime','--backend-dist','/private/tmp/synthetic/runtime/backend/dist','--documents','10000','--chunks-per-document','4','--cycles','20']);
  assert.equal(options.packaged,true);
  assert.equal(options.documents*options.chunksPerDocument,40000);
  assert.equal(options.cycles,20);
  assert.equal(parseScaleArgs(['--bundle','/private/tmp/synthetic/runtime']).packaged,false);
});

test('lifecycle measurements omit authority, unknown stages, invalid clocks and startup extras',()=>{
  const sample={startup:{},shutdown:{}};
  for(const event of [
    {type:'authority',value:{token:'ignore'}},
    {type:'ready',startup:{databaseReadyMs:201,migrationsReadyMs:NaN,engineModulesLoadedMs:140,grantsReadyMs:286,engineReadyMs:1035,usedMigrationFastPath:true,name:'ignore'}},
    {type:'shutdown-progress',stage:'private',elapsedMs:1},
    {type:'shutdown-progress',stage:'mcp',elapsedMs:-10},
    {type:'shutdown-progress',stage:'engine',elapsedMs:101,token:'ignore'},
  ])recordNativeTiming(sample,event);
  assert.deepEqual(sample,{startup:{databaseReadyMs:201,engineModulesLoadedMs:140,grantsReadyMs:286,engineReadyMs:1035,usedMigrationFastPath:true},shutdown:{engine:101}});
});

test('percentiles use explicit empirical nearest rank and withhold tiny-sample p95',()=>{
  assert.deepEqual(summarize([1,2,3]).p95Ms,null);
  const result=summarize(Array.from({length:20},(_,i)=>i+1));assert.equal(result.p50Ms,10);assert.equal(result.p95Ms,19);assert.equal(result.samples,20);
  assert.throws(()=>summarize([NaN]),/Invalid timing/);
});
test('scale arguments are bounded and have no key/profile/cache deletion surface',()=>{
  const options=parseScaleArgs([]);assert.equal(options.documents,1000);assert.equal(options.chunksPerDocument,10);assert.equal(options.cycles,30);
  for(const args of [['--key-file','/private/key'],['--profile','/existing/profile'],['--flush-caches','yes'],['--documents','100000'],['--cycles','1000'],['--max-runtime-ms','99999999']])assert.throws(()=>parseScaleArgs(args));
});
const options={documents:100,chunksPerDocument:4};
const fixture=buildScaleFixture(options,fixtureId('project'),fixtureId('owner'),fixtureId('foreign'));
test('varied fixture has exact active scale and consistent explicit decoys',()=>{
  assert.equal(fixture.documents.length,102);assert.equal(fixture.chunks.length,404);assert.equal(fixture.chunks.filter(chunk=>chunk.allowed).length,400);
  assert.equal(new Set(fixture.chunks.map(chunk=>chunk.id)).size,fixture.chunks.length);
  assert.equal(new Set(fixture.chunks.map(chunk=>chunk.text)).size,fixture.chunks.length);
  assert.equal(fixture.forbidden.length,4);
  assert(fixture.chunks.filter(chunk=>chunk.allowed).every(chunk=>chunk.projectid===fixture.projectId&&chunk.revision===2));
  assert(fixture.cases.find(value=>value.name==='multi_document_recall').expected.length<=6);
});
test('fixture content identity is stable across fresh tenant and user identities',()=>{
  const other=buildScaleFixture(options,fixtureId('another-project'),fixtureId('another-owner'),fixtureId('another-foreign'));
  assert.equal(fixtureContentHash(fixture),fixtureContentHash(other));
  other.chunks[0].text+=' Changed fixture fact.';assert.notEqual(fixtureContentHash(fixture),fixtureContentHash(other));
});
function responseFor(ids){const chunks=ids.map(id=>fixture.chunks.find(chunk=>chunk.id===id));return {sessionId:fixtureId('session'),messageId:fixtureId('message'),answer_md:chunks.map(chunk=>chunk.text).join('\n'),modelMetadata:{provider:'deterministic'},costEstimate:{modelCalls:0,estimatedUsd:0},retrievalSummary:{performance:{retrievalMs:5},sourceCounts:{documents:new Set(chunks.map(chunk=>chunk.documentid)).size}},citations:chunks.map(chunk=>({refId:chunk.id,openTargetId:chunk.id,excerpt:chunk.text.slice(0,220)})),open_targets:chunks.map(chunk=>({id:chunk.id,targetRef:{documentId:chunk.documentid,documentVersionId:chunk.versionid}}))};}
test('sparse-fact oracle requires IDs, exact fact values and real current target mapping',()=>{
  const testCase=fixture.cases[0],response=responseFor(testCase.expected);assert.equal(assessRetrieval(response,testCase,fixture).passed,true);
  assert.equal(assessRetrieval(responseFor([]),testCase,fixture).passed,false);
  response.open_targets[0].targetRef.documentVersionId='wrong';assert.equal(assessRetrieval(response,testCase,fixture).passed,false);
});
test('oracle fails obsolete versions, stale parse, archived and tenant rows',()=>{
  for(const forbidden of fixture.forbidden){const response=responseFor([fixture.factChunks.ancient,forbidden]);assert.equal(assessRetrieval(response,fixture.cases[0],fixture).passed,false);}
});
test('oracle rejects orphan foreign open targets and missing persistence identities',()=>{
  const response=responseFor([fixture.factChunks.ancient]);
  response.open_targets.push(...responseFor([fixture.forbidden.at(-1)]).open_targets);
  assert.equal(assessRetrieval(response,fixture.cases[0],fixture).passed,false);
  const missing=responseFor([fixture.factChunks.ancient]);delete missing.messageId;
  assert.equal(assessRetrieval(missing,fixture.cases[0],fixture).passed,false);
});
test('topical precision requires a relevant passage without imposing strict document scope or a chunk count',()=>{
  const testCase=fixture.cases.find(value=>value.name==='topical_precision');
  const chunks=fixture.chunks.filter(chunk=>chunk.allowed&&chunk.text.includes('Saffronrelay')).slice(0,2);
  const response=responseFor(chunks.map(chunk=>chunk.id));assert.equal(assessRetrieval(response,testCase,fixture).passed,true);
  response.retrievalSummary.sourceCounts.documents=2;assert.equal(assessRetrieval(response,testCase,fixture).passed,true);
  assert.equal(assessRetrieval(responseFor([fixture.factChunks.ancient]),testCase,fixture).passed,false);
  assert.equal(assessRetrieval(responseFor([chunks[0].id]),testCase,fixture).passed,true);
  assert.equal(assessRetrieval(responseFor([chunks[0].id,fixture.factChunks.ancient]),testCase,fixture).passed,false);
});


// Only the wall clock, database snapshots and IPC reply are modeled. Exercise
// the actual observation loop, named checks, latency gate and answer oracle.
const restartPoint = indexed => ({
  total:fixture.activeChunks, indexed, pending:fixture.activeChunks-indexed, failed:0, missing:0
});
async function restartTrial({baseline=restartPoint(32), progressAt=2500, afterPoll, afterRead, lateRead=false, invalidRead=false, pollCost=0}={}) {
  let now=0, reads=0;
  const starts=[],budgets=[];
  const clock={now:()=>now, sleep:async ms=>{now+=ms;}};
  const host={
    sql:async(_query,timeoutMs)=>{
      if (!reads) { budgets.push(timeoutMs); now+=pollCost; }
      if (afterPoll && !reads) return JSON.stringify(afterPoll(now));
      if (afterRead && reads) return JSON.stringify(afterRead(reads));
      return JSON.stringify(restartPoint(baseline.indexed+(now>=progressAt?32:0)+reads));
    },
    command:async()=>{
      starts.push(now);
      reads++;
      now+=50;
      const response=responseFor([fixture.factChunks.ancient]);
      if(lateRead&&reads>=19)response.retrievalSummary.performance.retrievalMs=251;
      if(invalidRead&&reads===20)throw new Error('Synthetic failed request');
      return response;
    }
  };
  const checks={};
  const report={options:{backfillReads:20},limits:{missionRetrievalTargetMs:250},sparse:{final:baseline}};
  await observeBackfill(host,fixture,()=>assert(now<=17000),(name,result)=>{checks[name]=result;},report,clock);
  return {series:report.backfill,checks,starts,budgets};
}

test('a partial restart waits for new progress before two full independent read groups',async()=>{
  for(const indexed of [32,0]){
    const baseline=restartPoint(indexed);
    const {series,checks,starts,budgets}=await restartTrial({baseline});
    assert.equal(starts[0],2600);
    assert.deepEqual(series.baseline,baseline);
    assert.equal(series.progressStatus,'advanced');
    assert.equal(series.waitMs,2600);
    assert.equal(series.wallMs,1000);
    assert.equal(series.retrieval.samples,20);
    assert.equal(series.reads.length,20);
    assert.deepEqual(series.states.map(state=>state.indexed),[indexed+32,indexed+42,indexed+52]);
    assert(budgets.length>1&&budgets.every((ms,index)=>ms>0&&ms<=15000&&(!index||ms<budgets[index-1])));
    assert.deepEqual(checks,{
      index_progress_after_restart:true,index_progress_across_both_read_groups:true,
      backfill_read_quality:true,backfill_read_retrieval_p95:true
    });
  }
});

test('a stalled restart, early completion or invalid coverage never becomes a timed read sample',async()=>{
  for (const [options,reason] of [
    [{progressAt:Infinity},'timeout'], [{progressAt:15000},'timeout'],
    [{progressAt:0,pollCost:15000},'timeout'],
    [{baseline:restartPoint(fixture.activeChunks)},'complete'],
    [{afterPoll:()=>restartPoint(fixture.activeChunks)},'complete'],
    [{afterPoll:()=>restartPoint(16)},'regressed'],
    [{baseline:{...restartPoint(32),missing:1}},'invalid'],
    ...['missing','failed','pending','total'].map(key=>[{afterPoll:()=>({...restartPoint(33),[key]:1})},'invalid'])
  ]) {
    const {series,checks,starts}=await restartTrial(options);
    assert.deepEqual(starts,[]);
    assert.equal(series.progressStatus,reason);
    assert.equal(series.waitMs,reason==='timeout'?15000:0);
    assert.equal(series.retrieval.samples,0);
    assert.equal(series.retrieval.p95Ms,null);
    assert.equal(checks.index_progress_after_restart,false);
    assert.equal(checks.index_progress_across_both_read_groups,false);
    assert.equal(checks.backfill_read_quality,false);
    assert.equal(checks.backfill_read_retrieval_p95,false);
  }
});

test('restart progress cannot substitute for either read interval or compensate for late reads',async()=>{
  for (const afterRead of [
    n=>restartPoint(n===10?64:84), ()=>restartPoint(74),
    n=>restartPoint(n===10?74:fixture.activeChunks), n=>({...restartPoint(64+n),failed:1})
  ]) {
    const {series,checks}=await restartTrial({afterRead});
    assert.equal(series.reads.length,20);
    assert.equal(checks.index_progress_after_restart,true);
    assert.equal(checks.index_progress_across_both_read_groups,false);
  }
  const {series,checks}=await restartTrial({lateRead:true});
  assert.equal(series.retrieval.p95Ms,251);
  assert.equal(checks.index_progress_across_both_read_groups,true);
  assert.equal(checks.backfill_read_retrieval_p95,false);
});

test('a poll during history loading can start immediately, but all twenty timed answers remain mandatory',async()=>{
  const {series,checks}=await restartTrial({progressAt:0,invalidRead:true});
  assert.equal(series.progressStatus,'advanced');
  assert.equal(series.waitMs,0);
  assert.equal(series.polls,1);
  assert.equal(series.reads.length,20);
  assert.equal(series.retrieval.samples,19);
  assert.equal(series.retrieval.p95Ms,null);
  assert.equal(checks.index_progress_across_both_read_groups,true);
  assert.equal(checks.backfill_read_quality,false);
  assert.equal(checks.backfill_read_retrieval_p95,false);
});

test('runtime identity binds every shipped migration and schema, separately recording the source seed',async t=>{
  const root=await mkdtemp(join(tmpdir(),'scale-inputs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const schema=join(root,'schema.prisma'),seed=join(root,'seed.ts');
  const first=join(root,'migrations','001','migration.sql'),second=join(root,'migrations','002','migration.sql');
  await mkdir(join(root,'migrations','001'),{recursive:true});
  await writeFile(schema,'schema');
  await assert.rejects(prismaIdentity(root,true),/Incomplete/);
  await writeFile(first,'original');
  const runtime=await prismaIdentity(root);
  await writeFile(seed,'dev only');
  const source=await prismaIdentity(root,true);
  assert.equal(source.schemaSha256,runtime.schemaSha256);
  assert.equal(runtime.seedSha256,null);
  await assert.rejects(prismaIdentity(root),/Unexpected/);
  await writeFile(seed,'changed seed');
  assert.notEqual((await prismaIdentity(root,true)).seedSha256,source.seedSha256);
  await rm(seed);
  for(const [file,original] of [[first,'original'],[schema,'schema']]){
    await writeFile(file,'replacement');
    assert.notEqual((await prismaIdentity(root)).schemaSha256,source.schemaSha256);
    await writeFile(file,original);
  }
  await mkdir(join(root,'migrations','002'));
  await writeFile(second,'original');
  assert.notEqual((await prismaIdentity(root)).schemaSha256,source.schemaSha256);
  await rm(first);
  assert.notEqual((await prismaIdentity(root)).schemaSha256,source.schemaSha256);
  await symlink(second,first);
  await assert.rejects(prismaIdentity(root,true),/Unexpected/);
  await rm(first);
  await rm(schema);
  await assert.rejects(prismaIdentity(root),/Incomplete/);
  await writeFile(schema,'schema');
  await writeFile(join(root,'seed.js'),'extra');
  for(const mode of [false,true])await assert.rejects(prismaIdentity(root,mode),/Unexpected/);
});
