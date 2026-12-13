import assert from 'node:assert/strict';
import test from 'node:test';
import {chmod,link,mkdir,mkdtemp,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {compareUpgradeHistory} from '../scripts/desktop/qualify-manual-upgrade.mjs';
import {copyStoppedProfile,historySql,nativeUpgradePassed,nativeUpgradeSafeguards,parseNativeUpgradeArgs,
  sealedHistorySql,upgradeImpact,verifyRecoveredHistory,verifySealedHistory,
  verifyStoredHistory,verifyVisibleAnswer} from '../scripts/desktop/qualify-native-upgrade.mjs';

const assistantId='00000000-0000-4000-8000-000000000001';
const laterId='00000000-0000-4000-8000-000000000002';
const sessionId='old-session';
const createdAt='2026-01-01T00:00:00.000Z';
const withheld='This message is unavailable because its sources or permissions changed or could not be verified. Ask again to check current evidence.';
const original={
  projectId:'project',documents:[{id:'doc',title:'Notebook'}],
  transcripts:[{id:sessionId,messages:[
    {id:'turn',sessionId,role:'user',createdAt,content:'What was agreed?',responseStatus:null,answerPayloadJson:null,
      feedback:[],citations:[],openTargets:[]},
    {id:assistantId,sessionId,role:'assistant',createdAt,content:'The prior answer',responseStatus:'completed',
      answerPayloadJson:{answer_md:'The prior answer'},feedback:[{reason:'helpful'}],citations:[{id:'source'}],openTargets:[{id:'target'}]}
  ]}]
};

function redacted() {
  const state=structuredClone(original);
  state.transcripts[0].messages[1]={id:assistantId,sessionId,role:'assistant',createdAt,content:withheld,
    withheld:true,responseStatus:'failed',answerPayloadJson:null,citations:[],openTargets:[],feedback:[]};
  return state;
}

test('identical visible history passes and exact redaction can continue while parity fails',()=>{
  assert.deepEqual(compareUpgradeHistory(original,structuredClone(original)),
    {fullHistoryVisible:true,withheldIds:[],turns:2});
  assert.deepEqual(compareUpgradeHistory(original,redacted()),
    {fullHistoryVisible:false,withheldIds:[assistantId],turns:2});
});

test('rejects partial redaction, leaked payloads and changed assistant identity',()=>{
  for(const change of [
    {id:'different'},{role:'user'},{sessionId:laterId},{createdAt:'changed'},{withheld:false},{responseStatus:'completed'},
    {content:'This message is unavailable because its sources or permissions changed.'},
    {content:withheld+' extra'},{answerPayloadJson:{}},{citations:[{}]},{openTargets:[{}]},{feedback:[{}]},
    {unexpectedMetadata:true}
  ]){
    const state=redacted();
    Object.assign(state.transcripts[0].messages[1],change);
    assert.throws(()=>compareUpgradeHistory(original,state),/Unexpected or incomplete/);
  }
});

test('a changed user, source, session, lost or added message cannot hide behind the accepted redaction',()=>{
  for(const mutate of [
    s=>{s.projectId='other';},s=>{s.documents[0].id='other';},s=>{s.documents[0].title='changed';},
    s=>{s.transcripts[0].id='other';},s=>{s.transcripts[0].messages[0].content='other';},
    s=>{s.transcripts[0].messages[0].feedback=[{}];},s=>{s.transcripts[0].messages.reverse();},
    s=>{s.transcripts[0].messages.pop();},s=>{s.transcripts[0].messages.push({});},s=>{s.transcripts.push({});}
  ]){
    const state=redacted();
    mutate(state);
    assert.throws(()=>compareUpgradeHistory(original,state));
  }
  assert.throws(()=>compareUpgradeHistory({transcripts:[{id:'empty',messages:[]}]},
    {transcripts:[{id:'empty',messages:[]}]}),/Empty baseline/);
});

test('redaction exception requires a previously available completed assistant with an object payload',()=>{
  for(const change of [
    {answerPayloadJson:null},{answerPayloadJson:[]},{answerPayloadJson:{__lineage:null}},
    {answerPayloadJson:{__lineage:{}}},{withheld:true},{responseStatus:'failed'},{content:''},{role:'user'}
  ]){
    const state=structuredClone(original);
    Object.assign(state.transcripts[0].messages[1],change);
    assert.throws(()=>compareUpgradeHistory(state,redacted()));
  }
});

const tables=['socrates_sessions','socrates_messages','socrates_citations','socrates_open_targets','socrates_response_feedback'];
const raw={
  addedSessions:0,
  assistants:[{id:assistantId,completed:true,object:true,missing:true}],
  tables:Object.fromEntries(tables.map(table=>[table,{rows:table==='socrates_messages'?2:1,sha256:'a'.repeat(64)}]))
};

test('fingerprints include all five ordered whole rows and directly check the stored payload key',()=>{
  const sql=historySql();
  assert.match(sql,/^BEGIN READ ONLY;/);
  assert.match(sql,/SET LOCAL TIME ZONE 'UTC'/);
  for(const table of tables) assert(sql.includes('FROM '+table+' r'));
  assert.equal(sql.match(/sha256\(convert_to\(COALESCE\(jsonb_agg\(to_jsonb\(r\) ORDER BY r\.id\)/g)?.length,5);
  assert(sql.includes("jsonb_typeof(m.answer_payload_json)='object'"));
  assert(sql.includes("NOT (m.answer_payload_json ? '__lineage')"));
  const changed=historySql(laterId);
  assert.equal(changed.match(/WHERE r\.id IS DISTINCT FROM/g)?.length,1);
  assert(changed.includes("FROM socrates_sessions r WHERE r.id IS DISTINCT FROM '"+laterId+"'::uuid"));
  assert(changed.includes("FROM socrates_sessions WHERE id='"+laterId+"'::uuid"));
  assert.throws(()=>historySql('invalid'));
});

test('empty, dropped or altered stored records fail for every table, including feedback and open targets',()=>{
  const expected=verifyStoredHistory(raw,assistantId);
  assert.deepEqual(expected,raw.tables);
  assert.deepEqual(verifyStoredHistory({...raw,addedSessions:1},assistantId,expected,true),raw.tables);
  for(const table of tables){
    for(const change of [undefined,{rows:0,sha256:'a'.repeat(64)},
      {...expected[table],rows:expected[table].rows+1},{...expected[table],sha256:'b'.repeat(64)}]){
      const changed=structuredClone(raw);
      changed.tables[table]=change;
      assert.throws(()=>verifyStoredHistory(changed,assistantId,expected));
    }
  }
  assert.throws(()=>verifyStoredHistory(raw,assistantId,expected,true));
  assert.throws(()=>verifyStoredHistory({...raw,addedSessions:1},assistantId,expected));
});

test('only one matching complete raw object with an absent key qualifies, including on restore',()=>{
  for(const change of [{id:laterId},{completed:false},{object:false},{object:null},{missing:null},{missing:false}]){
    const changed=structuredClone(raw);
    Object.assign(changed.assistants[0],change);
    assert.throws(()=>verifyStoredHistory(changed,assistantId,raw.tables),/missing the lineage key/);
  }
  for(const assistants of [[],[...raw.assistants,...raw.assistants]]){
    assert.throws(()=>verifyStoredHistory({...raw,assistants},assistantId),/missing the lineage key/);
  }
});

test('sealed qualification is explicit and binds two distinct package paths and backend receipts',()=>{
  const packages=['/fixture/prior','/fixture/next'],receipts=['a'.repeat(64),'b'.repeat(64)];
  assert.deepEqual(parseNativeUpgradeArgs(packages),{sealed:false,paths:packages,receipts:[]});
  assert.deepEqual(parseNativeUpgradeArgs(['--sealed',...packages,...receipts]),{sealed:true,paths:packages,receipts});
  for(const args of [
    ['--sealed',...packages],['--sealed',...packages,receipts[0]],['--sealed',...packages,...receipts,'extra'],
    ['--sealed',...packages,'wrong',receipts[1]],['--sealed',...packages,receipts[0],receipts[0]],
    ['--sealed',packages[0],packages[0]+'/../prior',...receipts],['--sealed',packages[0],'relative',...receipts],
    [...packages,...receipts],['--ignore-history',...packages,...receipts]
  ])assert.throws(()=>parseNativeUpgradeArgs(args));
});

test('the sealed probe reads actual version, revision, checksum and cited chunk pins for the named synthetic document',()=>{
  const third='00000000-0000-4000-8000-000000000003';
  const sql=sealedHistorySql(assistantId,laterId,third);
  assert.match(sql,/^BEGIN READ ONLY;/);
  assert(!/\b(?:UPDATE|INSERT|DELETE|ALTER|DROP)\b/i.test(sql));
  assert(sql.includes("m.answer_payload_json->'__lineage' @> jsonb_build_object('v',1"));
  assert(sql.includes("'document_chunk','id',c.id,'hash',v.id,'revision',c.parse_revision"));
  assert(sql.includes("'document_version','id',v.id,'hash',v.checksum_sha256,'revision',v.parse_revision"));
  assert(sql.includes('k.ref_id=c.id AND k.assistant_message_id=m.id'));
  assert(sql.includes('v.id=d.current_version_id'));
  assert(sql.includes("d.id='"+laterId+"'::uuid AND d.project_id='"+assistantId+"'::uuid"));
  assert(sql.includes("r.session_id='"+third+"'::uuid"));
  for(const table of tables)assert.equal(sql.split('FROM '+table+' r').length,3);
  for(let i=0;i<3;i++){
    const ids=[assistantId,laterId,third];
    ids[i]="invalid'";
    assert.throws(()=>sealedHistorySql(...ids));
  }
});

test('a sealed turn must match the actual question, response payload, citations, targets and feedback acknowledgement',()=>{
  const messages=structuredClone(original.transcripts[0].messages);
  const answer={sessionId,messageId:assistantId,message:{userMessageId:messages[0].id},
    modelMetadata:{provider:'deterministic'},costEstimate:{modelCalls:0,estimatedUsd:0},
    answer_md:messages[1].content,citations:[{refId:'chunk',label:'Gallery'}],
    open_targets:[{targetType:'document_section',targetRef:{documentId:'doc'}}]};
  messages[1].citations=[{refId:'chunk',label:'Gallery'}];
  messages[1].openTargets=[{targetType:'document_section',targetPayloadJson:{documentId:'doc'}}];
  const feedback={id:laterId,reason:'helpful',needsHumanReview:false,correctionText:null,updatedAt:createdAt};
  const expected={answer,question:messages[0].content,feedback};
  messages[1].answerPayloadJson=structuredClone(answer);
  messages[1].feedback=[structuredClone(feedback)];
  verifyVisibleAnswer(messages,expected);
  for(const mutation of [
    m=>{m[0].content='changed';},m=>{m[0].withheld=true;},m=>{m[1].content='changed';},
    m=>{m[1].answerPayloadJson.answer_md='changed';},m=>{m[1].answerPayloadJson.__lineage={};},
    m=>{m[1].answerPayloadJson.citations[0].refId='other';},m=>{m[1].responseStatus='failed';},
    m=>{m[1].citations=[];},m=>{m[1].openTargets=[];},m=>{m[1].feedback=[];},
    m=>{m[1].citations[0].refId='other';},m=>{m[1].openTargets[0].targetPayloadJson.documentId='other';},
    m=>{m[1].feedback[0].id=assistantId;},m=>{m[1].feedback[0].reason='wrong';}
  ]){
    const changed=structuredClone(messages);
    mutation(changed);
    assert.throws(()=>verifyVisibleAnswer(changed,expected));
  }
  assert.throws(()=>verifyVisibleAnswer(redacted().transcripts[0].messages,expected));
  const external=structuredClone(expected);
  external.answer.costEstimate.modelCalls=1;
  messages[1].answerPayloadJson=external.answer;
  assert.throws(()=>verifyVisibleAnswer(messages,external));
});

test('impact comes from the already verified stored input proof, never a redacted client payload',()=>{
  const retained={turns:2,withheld:0,lineage:{completedAssistantObjects:1,missingKey:1,assistantIdSha256:'sensitive'}};
  const modern={...retained,lineage:{completedAssistantObjects:1,sealedWithSource:1}};
  assert.deepEqual(upgradeImpact(retained),{completed:1,pinned:0,missingLineage:1});
  assert.deepEqual(upgradeImpact(modern),{completed:1,pinned:1,missingLineage:0});
  for(const change of [{withheld:1},{turns:1},{lineage:{}},{lineage:{completedAssistantObjects:1}},
    {lineage:{completedAssistantObjects:1,missingKey:0}},{lineage:{completedAssistantObjects:1,sealedWithSource:null}},
    {lineage:{completedAssistantObjects:1,sealedWithSource:1,missingKey:1}}]) {
    assert.throws(()=>upgradeImpact({...retained,...change}));
  }
});

test('a stopped copy includes every entry and byte, with no profile names or payloads in its receipt',async t=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'orchestra-copy-proof-')));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const profile=join(base,'profile'),backup=join(base,'backup'),restored=join(base,'restored');
  await mkdir(join(profile,'postgres','empty'),{recursive:true,mode:0o700});
  await writeFile(join(profile,'postgres','PG_VERSION'),'17',{mode:0o600});
  await writeFile(join(profile,'private-title'),'private-original',{mode:0o600});
  const proof=await copyStoppedProfile(profile,backup);
  assert.deepEqual(proof,{files:2,directories:3,bytes:18,sha256:proof.sha256});
  assert.match(proof.sha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(await copyStoppedProfile(backup,restored,proof),proof);
  await assert.rejects(copyStoppedProfile(backup,restored,proof));
  await assert.rejects(copyStoppedProfile(backup,join(backup,'nested'),proof));
  const bad=()=>assert.rejects(copyStoppedProfile(backup,join(base,'blocked'),proof));
  const source=join(backup,'private-title');
  await writeFile(source,'private-Xriginal');
  await bad();
  await writeFile(source,'private-original');
  await chmod(source,0o644);
  await bad();
  await chmod(source,0o600);
  await rename(join(backup,'postgres','empty'),join(backup,'postgres','moved'));
  await bad();
  await rename(join(backup,'postgres','moved'),join(backup,'postgres','empty'));
  const pid=join(backup,'postgres','postmaster.pid');
  await writeFile(pid,'live');
  await bad();
  await rm(pid);
  const alias=join(backup,'alias');
  await symlink(source,alias);
  await assert.rejects(copyStoppedProfile(backup,join(base,'linked')));
  await rm(alias);
  await link(source,alias);
  await assert.rejects(copyStoppedProfile(backup,join(base,'hardlinked')));
  await rm(alias);
  assert.deepEqual(await copyStoppedProfile(backup,join(base,'blocked'),proof),proof);
});

const copyProof={files:3,directories:2,bytes:128,sha256:'e'.repeat(64)};
const qualified={
  mode:'sealed-93-to-93',preflight:{completed:1,pinned:1,missingLineage:0},
  backup:copyProof,rollbackCopy:{...copyProof},stage:'complete',storagePreserved:true,
  postUpgradeWriteVerified:true,rollbackVerified:true,fullHistoryVisible:true,
  unverifiedAnswersWithheld:0,failures:[]
};
test('exact legacy withholding can satisfy preservation checks while strict visible parity stays red',()=>{
  const legacy={...qualified,mode:'legacy-unsealed',freshAnswerReopened:true,fullHistoryVisible:false,unverifiedAnswersWithheld:1,
    preflight:{completed:1,pinned:0,missingLineage:1},failures:['Full transcript display differs after upgrade']};
  assert.equal(nativeUpgradeSafeguards(legacy),true);
  assert.equal(nativeUpgradePassed(legacy),false);
  for(const change of [
    {unverifiedAnswersWithheld:2},{fullHistoryVisible:true},{preflight:qualified.preflight},{freshAnswerReopened:false},
    {mode:qualified.mode},{failures:[]},{failures:[...legacy.failures,'another failure']},
    {failures:['unrelated failure']},{rollbackVerified:false},{backup:undefined},
    {rollbackCopy:{...copyProof,bytes:127}},{backup:{},rollbackCopy:{}}
  ])assert.equal(nativeUpgradeSafeguards({...legacy,...change}),false);
  assert.equal(nativeUpgradeSafeguards(qualified),true);
});

test('the recovered question may pin only the original independent prompt in both new turns',()=>{
  const project='00000000-0000-4000-8000-000000000003';
  const doc='00000000-0000-4000-8000-000000000004';
  const parent='00000000-0000-4000-8000-000000000005';
  const review={fresh:laterId,questionId:parent,questionHash:'8'.repeat(64)};
  const sql=sealedHistorySql(project,doc,assistantId,review);
  assert.match(sql,/^BEGIN READ ONLY;/);
  assert(!/\b(?:UPDATE|INSERT|DELETE|ALTER|DROP)\b/i.test(sql));
  assert(sql.includes("WHERE m.session_id='"+laterId+"'::uuid"));
  assert(sql.includes("SELECT count(*)=1 AND bool_and(ref->>'id'='"+parent+"' AND ref->>'hash'='"+review.questionHash+"')"));
  assert(sql.includes("WHERE ref->>'kind'='socrates_message'"));
  for(const patch of [{fresh:assistantId},{fresh:"'bad"},{questionHash:"not-a-digest"},{questionId:"'bad"}]){
    assert.throws(()=>sealedHistorySql(project,doc,assistantId,{...review,...patch}));
  }
  const earlier=redacted().transcripts[0].messages;
  const fresh=structuredClone(original.transcripts[0].messages);
  Object.assign(fresh[1],{sessionId:'new',id:laterId});
  const snapshot={schemaSha256:'c'.repeat(64),reviewedTurns:2,originalTables:raw.tables,
    tables:Object.fromEntries(tables.map((table,i)=>[table,{rows:raw.tables[table].rows+(i<2?2:1),sha256:'b'.repeat(64)}])),
    assistants:[{id:assistantId,sessionId,completed:true,sealed:false},{id:laterId,sessionId:'new',completed:true,sealed:true}]};
  verifyRecoveredHistory(snapshot,raw.tables,earlier,fresh);
  for(const mutation of [
    p=>{p.assistants[0].sealed=true;},p=>{p.assistants[1].sealed=false;},p=>{p.assistants[1].sessionId=sessionId;},
    p=>{p.reviewedTurns=1;},p=>{p.tables.socrates_sessions.rows--;},p=>{p.tables.socrates_messages.rows++;},
    p=>{p.originalTables.socrates_messages.sha256='f'.repeat(64);}
  ]){
    const changed=structuredClone(snapshot);
    mutation(changed);
    assert.throws(()=>verifyRecoveredHistory(changed,raw.tables,earlier,fresh));
  }
});

test('a withheld answer, incomplete write, skipped rollback or later failure cannot earn parity',()=>{
  const completed=qualified;
  assert.equal(nativeUpgradePassed(completed),true);
  for(const change of [{preflight:undefined},{backup:null},{rollbackCopy:undefined},{stage:'restore stopped backup'},{storagePreserved:false},{postUpgradeWriteVerified:false},
    {rollbackVerified:false},{fullHistoryVisible:null},{fullHistoryVisible:false},{unverifiedAnswersWithheld:1},
    {failures:['Native shutdown failed']}])assert.equal(nativeUpgradePassed({...completed,...change}),false);
});

test('the sealed snapshot retains every original row and accounts for both complete sessions after writing',()=>{
  const earlier=original.transcripts[0],later=structuredClone(earlier);
  later.id='new-session';
  later.messages[1].id=laterId;
  const prior={schemaSha256:'c'.repeat(64),tables:raw.tables,originalTables:raw.tables,
    assistants:[{id:assistantId,sessionId,completed:true,sealed:true}]};
  verifySealedHistory(prior,[earlier]);
  assert.throws(()=>verifyStoredHistory({...prior,addedSessions:0},assistantId));
  assert.throws(()=>verifySealedHistory(raw,[earlier]));
  const both={...prior,assistants:[...prior.assistants,{id:laterId,sessionId:later.id,completed:true,sealed:true}],
    tables:Object.fromEntries(tables.map(name=>[name,{rows:prior.tables[name].rows*2,sha256:'d'.repeat(64)}]))};
  verifySealedHistory(both,[earlier,later],prior);
  assert.throws(()=>verifySealedHistory(both,[earlier],prior));
  assert.throws(()=>verifySealedHistory(both,[earlier,later]));
  assert.throws(()=>verifySealedHistory({...both,schemaSha256:'e'.repeat(64)},[earlier,later],prior));
  for(const index of [0,1]){
    for(const change of [{sealed:false},{sealed:null},{completed:false},{sessionId:'other'},{id:'other'}]){
      const changed=structuredClone(both);
      Object.assign(changed.assistants[index],change);
      assert.throws(()=>verifySealedHistory(changed,[earlier,later],prior));
    }
  }
  for(const name of tables){
    const changed=structuredClone(both);
    changed.originalTables[name].sha256='f'.repeat(64);
    assert.throws(()=>verifySealedHistory(changed,[earlier,later],prior));
    const hidden=structuredClone(both);
    hidden.tables[name].rows++;
    assert.throws(()=>verifySealedHistory(hidden,[earlier,later],prior));
  }
});
