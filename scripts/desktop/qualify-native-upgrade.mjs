// Disposable engine-only upgrade. The vault is random per run and never saved.
// No existing installation, OS keychain, account, provider or profile argument.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {cp, lstat, open, readdir, readFile, realpath, rename, writeFile} from 'node:fs/promises';
import {dirname, join, isAbsolute, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {ScaleHost, createOfflineFixture} from './benchmark-scale-native.mjs';
import {compareUpgradeHistory} from './qualify-manual-upgrade.mjs';
import {packagedBackendDigest} from './verify-backend-emit.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const original='The migration notebook names sixteen blue orchids in gallery four.';
const tables=['socrates_sessions','socrates_messages','socrates_citations','socrates_open_targets','socrates_response_feedback'];
const same=(a,b,message)=>assert(isDeepStrictEqual(a,b),message);
const digest=/^[a-f0-9]{64}$/;

export function parseNativeUpgradeArgs(argv) {
  const sealed=argv[0]==='--sealed';
  assert(argv.length===(sealed?5:2),'Expected two packages and, for --sealed, two verified backend digests');
  const paths=argv.slice(sealed?1:0,sealed?3:2);
  const receipts=sealed?argv.slice(3):[];
  assert(paths.every(path=>typeof path==='string' && isAbsolute(path)) &&
    resolve(paths[0])!==resolve(paths[1]),'Expected distinct absolute package directories');
  if(sealed)assert(receipts.every(value=>typeof value==='string' && digest.test(value)) &&
    receipts[0]!==receipts[1],'Expected distinct trusted backend SHA-256 digests');
  return {sealed,paths,receipts};
}

const parityFailure='Full transcript display differs after upgrade';

// Both fixtures have one original answer. Count only evidence from a verified
// database snapshot. The public API strips lineage even for intact answers.
export function upgradeImpact(evidence) {
  const {completedAssistantObjects,missingKey,sealedWithSource}=evidence.lineage;
  assert(completedAssistantObjects===1 && evidence.turns===2 && evidence.withheld===0 &&
    ((missingKey===1 && sealedWithSource===undefined) || (sealedWithSource===1 && missingKey===undefined)),
    'Incomplete pre-upgrade history proof');
  return {completed:1,pinned:sealedWithSource??0,missingLineage:missingKey??0};
}

// Preservation and correct withholding are distinct from visible parity.
// Only the specific legacy restriction can coexist with this safety result.
export function nativeUpgradeSafeguards(report) {
  const legacy=report.mode==='legacy-unsealed', expected=legacy?1:0;
  const copy=report.backup;
  return (legacy || report.mode==='sealed-93-to-93') && report.stage==='complete' &&
    isDeepStrictEqual(report.preflight,{completed:1,pinned:1-expected,missingLineage:expected}) &&
    [copy?.files,copy?.directories,copy?.bytes].every(n=>Number.isSafeInteger(n) && n>0) &&
    typeof copy?.sha256==='string' && digest.test(copy.sha256) && isDeepStrictEqual(copy,report.rollbackCopy) &&
    report.storagePreserved===true && report.postUpgradeWriteVerified===true && report.rollbackVerified===true &&
    (!legacy || report.freshAnswerReopened===true) &&
    report.fullHistoryVisible===!legacy && report.unverifiedAnswersWithheld===expected &&
    isDeepStrictEqual(report.failures,legacy?[parityFailure]:[]);
}

export function nativeUpgradePassed(report) {
  return nativeUpgradeSafeguards(report) && report.fullHistoryVisible===true &&
    report.unverifiedAnswersWithheld===0 && report.failures.length===0;
}

function rowDigests(where) {
  return tables.map(table=>`
    '${table}',(SELECT jsonb_build_object('rows',count(*),'sha256',
      encode(sha256(convert_to(COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id),'[]'::jsonb)::text,'UTF8')),'hex'))
      FROM ${table} r${where(table)})`).join(',');
}

// One SQL snapshot, UTC timestamps, every column and deterministic row order.
// Only the post-upgrade empty session may be excluded, and its row is counted
// separately. The query returns no text, source locators or feedback payloads.
export function historySql(addedSessionId=null) {
  assert(addedSessionId===null || (typeof addedSessionId==='string' && uuid.test(addedSessionId)),
    'Invalid synthetic session identifier');
  const added=addedSessionId===null?'NULL::uuid':`'${addedSessionId}'::uuid`;
  const digests=rowDigests(table=>table==='socrates_sessions'?' WHERE r.id IS DISTINCT FROM '+added:'');
  return `BEGIN READ ONLY;
    SET LOCAL TIME ZONE 'UTC';
    SELECT jsonb_build_object(
      'tables',jsonb_build_object(${digests}),
      'addedSessions',(SELECT count(*) FROM socrates_sessions WHERE id=${added}),
      'assistants',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',m.id, 'completed',m.response_status='completed',
        'object',jsonb_typeof(m.answer_payload_json)='object',
        'missing',NOT (m.answer_payload_json ? '__lineage')
      ) ORDER BY m.id),'[]'::jsonb) FROM socrates_messages m WHERE m.role='assistant')
    );
    COMMIT;`;
}

export function verifyStoredHistory(raw,assistantId,before=null,hasNewSession=false) {
  assert(typeof assistantId==='string' && uuid.test(assistantId),'Invalid assistant identifier');
  assert(raw?.addedSessions===(hasNewSession?1:0),'Synthetic session count changed');
  same(raw.assistants,[{id:assistantId,completed:true,object:true,missing:true}],
    'Expected exactly one completed assistant with a stored object missing the lineage key');
  for(const table of tables){
    const item=raw.tables?.[table];
    assert(Number.isSafeInteger(item?.rows) && item.rows>0 && /^[0-9a-f]{64}$/.test(item.sha256),
      'Missing or empty full-row digest for '+table);
    if(before)same(item,before[table],'Stored rows changed in '+table);
  }
  assert(raw.tables.socrates_sessions.rows===1 && raw.tables.socrates_messages.rows===2 &&
    raw.tables.socrates_response_feedback.rows===1,'Unexpected synthetic history size');
  return raw.tables;
}

// The positive drill uses a separate read-only snapshot. Count every row,
// including the later conversation, and independently compare the original
// five tables to their complete pre-upgrade digests. A displayed citation
// alone cannot prove the stored chunk and document version were sealed.
export function sealedHistorySql(projectId,documentId,sessionId,review=null) {
  assert([projectId,documentId,sessionId].every(id=>typeof id==='string' && uuid.test(id)),
    'Invalid synthetic history identifier');
  let parentCheck='';
  if(review){
    const {fresh,questionId,questionHash}=review;
    assert([fresh,questionId].every(id=>typeof id==='string' && uuid.test(id)) &&
      fresh!==sessionId && typeof questionHash==='string' && digest.test(questionHash),'Invalid question pin');
    // Both new rows must name the original question as their sole chat
    // parent. Reusing the withheld assistant as a parent must fail.
    parentCheck=`'reviewedTurns',(SELECT count(*) FROM socrates_messages m
      WHERE m.session_id='${fresh}'::uuid AND m.answer_payload_json->'__lineage'->>'v'='1' AND (
        SELECT count(*)=1 AND bool_and(ref->>'id'='${questionId}' AND ref->>'hash'='${questionHash}')
        FROM jsonb_array_elements(m.answer_payload_json->'__lineage'->'refs') ref
        WHERE ref->>'kind'='socrates_message'
      )),`;
  }
  const first=`'${sessionId}'::uuid`;
  const originalRows=rowDigests(table=>table==='socrates_sessions' ? ` WHERE r.id=${first}` :
    table==='socrates_messages' ? ` WHERE r.session_id=${first}` :
      ` WHERE r.assistant_message_id IN (SELECT id FROM socrates_messages WHERE session_id=${first})`);
  return `BEGIN READ ONLY;
    SET LOCAL TIME ZONE 'UTC';
    SELECT jsonb_build_object(
      'schemaSha256',(SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(r) ORDER BY r.id)::text,'UTF8')),'hex')
        FROM _prisma_migrations r),
      'tables',jsonb_build_object(${rowDigests(()=>'')}),
      'originalTables',jsonb_build_object(${originalRows}),
      ${parentCheck}
      'assistants',(SELECT jsonb_agg(jsonb_build_object(
        'id',m.id,'sessionId',m.session_id,'completed',m.response_status='completed',
        'sealed',EXISTS (
          SELECT 1 FROM documents d
          JOIN document_versions v ON v.document_id=d.id AND v.id=d.current_version_id AND v.project_id=d.project_id
          JOIN document_chunks c ON c.document_version_id=v.id AND c.project_id=d.project_id AND c.parse_revision=v.parse_revision
          JOIN socrates_citations k ON k.ref_id=c.id AND k.assistant_message_id=m.id AND k.project_id=d.project_id
          WHERE d.id='${documentId}'::uuid AND d.project_id='${projectId}'::uuid AND d.archived_at IS NULL
            AND v.checksum_sha256='${hash(original)}' AND v.status IN ('ready','partial')
            AND m.answer_payload_json->'__lineage' @> jsonb_build_object('v',1,'refs',jsonb_build_array(
              jsonb_build_object('kind','document_chunk','id',c.id,'hash',v.id,'revision',c.parse_revision),
              jsonb_build_object('kind','document_version','id',v.id,'hash',v.checksum_sha256,'revision',v.parse_revision)))
        )) ORDER BY m.id) FROM socrates_messages m WHERE m.role='assistant')
    );
    COMMIT;`;
}

export function verifySealedHistory(raw,transcripts,before=null) {
  assert(transcripts.length===1 || transcripts.length===2,'Unexpected synthetic conversation count');
  const assistants=transcripts.map(({id,messages})=>({id:messages[1].id,sessionId:id,completed:true,sealed:true}));
  same(raw.assistants,assistants.sort((a,b)=>a.id<b.id?-1:1),'Missing or unpinned completed assistant');
  assert(digest.test(raw.schemaSha256),'Missing migration history digest');
  if(before)same(raw.schemaSha256,before.schemaSha256,'Sealed predecessor migration history changed');
  const counts=[transcripts.length,2*transcripts.length,
    ...['citations','openTargets','feedback'].map(field=>transcripts.reduce((n,t)=>n+t.messages[1][field].length,0))];
  for(const [index,table] of tables.entries()){
    const item=raw.tables?.[table];
    assert(item?.rows===counts[index] && item.rows>0 && digest.test(item.sha256),'Unexpected stored rows in '+table);
  }
  if(transcripts.length===1)same(raw.originalTables,raw.tables,'Unaccounted original rows');
  else assert(before,'Missing pre-upgrade reference');
  if(before)same(raw.originalTables,before.tables,'Original stored rows changed');
}

// Count every row after reviewing a legacy question. The empty session
// from the write test remains in addition to the old and fresh conversations.
export function verifyRecoveredHistory(raw,before,earlier,recovered) {
  same(raw.originalTables,before,'Legacy storage changed during review');
  same(raw.assistants,[{id:earlier[1].id,sessionId:earlier[1].sessionId,completed:true,sealed:false},
    {id:recovered[1].id,sessionId:recovered[1].sessionId,completed:true,sealed:true}]
    .sort((a,b)=>a.id<b.id?-1:1),'Expected exactly one original and one newly pinned answer');
  assert(raw.reviewedTurns===2 && digest.test(raw.schemaSha256),'Missing reviewed question lineage');
  const added=[2,2,...['citations','openTargets','feedback'].map(key=>recovered[1][key].length)];
  for(const [index,table] of tables.entries()){
    const item=raw.tables?.[table];
    assert(item?.rows===before[table].rows+added[index] && digest.test(item.sha256),
      'Unexpected rows after reviewing a question in '+table);
  }
}

export function verifyVisibleAnswer(messages,expected) {
  const {answer,feedback,question}=expected;
  const [user,assistant]=messages;
  assert(answer.modelMetadata?.provider==='deterministic' && answer.costEstimate?.modelCalls===0 &&
    answer.costEstimate.estimatedUsd===0,'Expected an offline answer');
  assert(messages.length===2 && user.role==='user' && user.content===question &&
    user.id===answer.message.userMessageId && user.sessionId===answer.sessionId &&
    assistant.role==='assistant' && assistant.id===answer.messageId && assistant.sessionId===answer.sessionId &&
    assistant.responseStatus==='completed' && !user.withheld && !assistant.withheld &&
    assistant.content===answer.answer_md && !Object.hasOwn(answer,'__lineage'),'Sealed conversation is incomplete');
  same(assistant.answerPayloadJson,answer,'Visible answer payload differs from the original response');
  assert(assistant.citations.length>0 && assistant.openTargets.length>0 &&
    answer.citations.length>0 && answer.open_targets.length>0,'Missing visible citations or destinations');
  const citation=({refId,label})=>({refId,label});
  same(assistant.citations.map(citation),answer.citations.map(citation),'Visible citations differ from the answer');
  same(assistant.openTargets.map(t=>[t.targetType,t.targetPayloadJson]),
    answer.open_targets.map(t=>[t.targetType,t.targetRef]),'Visible destinations differ from the answer');
  assert(feedback.reason==='helpful' && uuid.test(feedback.id),'Missing acknowledged helpful feedback');
  const {id,reason,correctionText,needsHumanReview,updatedAt}=feedback;
  same(assistant.feedback,[{id,reason,correctionText,needsHumanReview,updatedAt}],'Helpful feedback differs from its acknowledgement');
}

async function runtime(directory,receipt) {
  const {verifyNativeBundle}=await import('../../apps/desktop/src/integrity.ts');
  const contents=join(await realpath(directory),'Orchestra Desktop Internal.app/Contents');
  const bundle=join(contents,'Resources/runtime');
  await verifyNativeBundle(bundle);
  const fingerprint=await Promise.all(['native-manifest.json','backend/dist/src/desktop/native-host.js','native/node/bin/node']
    .map(async file=>[file,hash(await readFile(join(bundle,file)))]));
  const dist=join(bundle,'backend/dist');
  if(receipt){
    assert(await realpath(dist)===dist,'Linked backend root');
    const manifest=await packagedBackendDigest(dist);
    assert(manifest.files>0 && manifest.sha256===receipt,'Backend differs from the trusted build receipt');
    fingerprint.push(['backendManifest',manifest]);
  }
  return {bundle,packaged:true,dist,fingerprint:Object.fromEntries(fingerprint)};
}

async function request(host,path,body,bytes=false) {
  const {port,token,bearer}=host.authority;
  assert(port>1023 && port<=65535 && token && bearer && path.startsWith('/v1/'));
  const response=await fetch('http://127.0.0.1:'+port+path,{redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{'x-orchestra-local-token':token,authorization:'Bearer '+bearer,...(body?{'content-type':'application/json'}:{})},
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  assert(response.ok,'Authenticated fixture request returned '+response.status);
  if(bytes)return Buffer.from(await response.arrayBuffer());
  const data=await response.json();
  assert(!data.error);
  return data.data;
}

async function cold(path) {
  const dir=await lstat(path);
  assert(dir.isDirectory() && await realpath(path)===path,'Expected a real disposable directory');
  await assert.rejects(lstat(join(path,'postgres/postmaster.pid')),{code:'ENOENT'});
}

// This helper receives only the fresh, private rehearsal profile. Include
// empty directories, permissions and all bytes, retaining only totals and the
// aggregate hash. A backup and its sibling restore must be independent files.
async function stoppedInventory(root) {
  await cold(root);
  const manifest=createHash('sha256'), buffer=Buffer.allocUnsafe(128*1024);
  let files=0,directories=0,bytes=0,cluster=false;
  const identity=s=>[s.dev,s.ino,s.mode,s.nlink,s.size,s.ctimeNs,s.mtimeNs];
  async function visit(path,name) {
    const before=await lstat(path,{bigint:true});
    assert(before.isDirectory() || (before.isFile() && before.nlink===1n),'Unsafe stopped profile entry');
    const mode=Number(before.mode & 0o7777n);
    if(before.isDirectory()){
      directories++;
      manifest.update(JSON.stringify(['directory',name,mode])+'\n');
      for(const child of (await readdir(path)).sort())await visit(join(path,child),join(name,child));
    }else{
      const content=createHash('sha256');
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const verifyOpen=async()=>same(identity(await file.stat({bigint:true})),identity(before),'Stopped profile file changed');
        await verifyOpen();
        let size=0;
        for(;;){
          const {bytesRead}=await file.read(buffer,0,buffer.length,null);
          if(!bytesRead)break;
          size+=bytesRead;
          assert(BigInt(size)<=before.size,'Stopped profile file grew');
          content.update(buffer.subarray(0,bytesRead));
        }
        assert(BigInt(size)===before.size,'Incomplete stopped profile read');
        await verifyOpen();
        files++;
        bytes+=size;
        if(name===join('postgres','PG_VERSION') && size>0)cluster=true;
        manifest.update(JSON.stringify(['file',name,mode,size,content.digest('hex')])+'\n');
      }finally{await file.close();}
    }
    same(identity(await lstat(path,{bigint:true})),identity(before),'Stopped profile entry changed');
  }
  await visit(root,'');
  await cold(root);
  assert(cluster,'Missing database in stopped profile');
  return {files,directories,bytes,sha256:manifest.digest('hex')};
}

export async function copyStoppedProfile(from,to,expected=null) {
  assert(from!==to && resolve(to)===to && dirname(from)===dirname(to),'Expected sibling rehearsal profiles');
  await assert.rejects(lstat(to),{code:'ENOENT'});
  const proof=await stoppedInventory(from);
  if(expected)same(proof,expected,'Backup changed since the original copy');
  await cp(from,to,{recursive:true,errorOnExist:true,force:false});
  same(await stoppedInventory(to),proof,'Copied profile differs from original');
  same(await stoppedInventory(from),proof,'Stopped source changed while copying');
  return proof;
}

async function stop(host) {
  await host.stop();
  assert(host.timing.normalExit,'Native shutdown was not clean');
  await cold(host.profile);
}

async function runNativeUpgrade() {
  const {sealed,paths,receipts}=parseNativeUpgradeArgs(process.argv.slice(2));
  const old=await runtime(paths[0],receipts[0]), next=await runtime(paths[1],receipts[1]);
  assert(old.bundle!==next.bundle,'Packages resolve to the same runtime');
  if(!sealed)assert.notEqual(old.fingerprint['backend/dist/src/desktop/native-host.js'],next.fingerprint['backend/dist/src/desktop/native-host.js']);
  const {host:source,directory,profile}=await createOfflineFixture(old);
  const backup=join(directory,'stopped-backup');
  const target=new ScaleHost(next,profile,next.bundle,source.vault);
  const output=join(directory,sealed?'sealed-upgrade.json':'upgrade.json');
  const report={passed:false,started:new Date().toISOString(),
    mode:sealed?'sealed-93-to-93':'legacy-unsealed',
    scope:'Synthetic native engine upgrade only, no renderer or OS vault qualification',
    builds:[old.fingerprint,next.fingerprint],steps:[],failures:[],storagePreserved:false,
    rollbackVerified:false,fullHistoryVisible:null};
  async function persist(){
    if(report.failures.length)report.failure=report.failures.join(' / ');
    await writeFile(output+'.tmp',JSON.stringify(report,null,2)+'\n',{mode:0o600});
    await rename(output+'.tmp',output);
  }
  const note=async(name,data={})=>{
    report.steps.push({name,...data});
    await persist();
    console.log('Observed',name,JSON.stringify(data));
  };
  let projectId,documentId,sessionId,assistantId,base,first,later;
  async function ask(host,question,questionSource) {
    if(sealed || questionSource)assert(!(await host.command({operation:'local.bootstrap'})).aiConfigured,'Offline fixture required');
    const answer=await request(host,base+'/socrates/v1/ask',{question,includeHistory:false,
      selectedSources:['documents'],...(questionSource?{questionSource}:{})});
    assert(/sixteen blue orchids/i.test(answer.answer_md),'Missing expected answer');
    assert(uuid.test(answer.sessionId) && uuid.test(answer.messageId),'Missing answer identifiers');
    const feedback=await request(host,base+'/socrates/sessions/'+answer.sessionId+'/messages/'+answer.messageId+'/feedback',{reason:'helpful'});
    return {question,answer,feedback};
  }
  async function snapshot(host,before=null,addedSessionId=null) {
    assert((await host.command({operation:'workspace.list'})).some(row=>row.id===projectId));
    assert(!(await host.command({operation:'local.bootstrap'})).aiConfigured);
    const migrations=Number(await host.sql('SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;'));
    assert(Number.isSafeInteger(migrations) && migrations>0,'No migrations found');
    const content=await request(host,base+'/documents/'+documentId+'/file',null,true);
    assert(content.equals(Buffer.from(original)),'Downloaded original changed');
    const sessions=await request(host,base+'/socrates/sessions?limit=30');
    const expected=addedSessionId?[sessionId,addedSessionId]:[sessionId];
    same(sessions.map(s=>s.id).sort(),expected.sort(),'Unexpected session identity or count');
    if(sealed){
      assert(migrations===93,'Expected the current sealed 93-migration schema');
      const transcripts=[];
      for(const record of addedSessionId?[first,later]:[first]){
        const id=record.answer.sessionId;
        const messages=await request(host,base+'/socrates/sessions/'+id+'/messages');
        verifyVisibleAnswer(messages,record);
        transcripts.push({id,messages});
      }
      const raw=JSON.parse(await host.sql(sealedHistorySql(projectId,documentId,sessionId)));
      verifySealedHistory(raw,transcripts,before?.evidence);
      const state={projectId,documents:[{id:documentId}],transcripts};
      if(before)same({...state,transcripts:transcripts.slice(0,1)},before.state,'Original visible history changed');
      const turns=transcripts.flatMap(t=>t.messages);
      const evidence={migrations,schemaSha256:raw.schemaSha256,original:hash(content),tables:raw.tables,
        originalTables:raw.originalTables,addedSessions:transcripts.length-1,
        lineage:{completedAssistantObjects:raw.assistants.length,sealedWithSource:raw.assistants.filter(a=>a.sealed).length},
        presented:hash(JSON.stringify(transcripts)),turns:turns.length,
        helpfulFeedback:raw.tables.socrates_response_feedback.rows,withheld:turns.filter(t=>t.withheld).length};
      return {state,evidence};
    }
    if(addedSessionId)same(await request(host,base+'/socrates/sessions/'+addedSessionId+'/messages'),[],
      'Expected the new session to be empty');
    const turns=await request(host,base+'/socrates/sessions/'+sessionId+'/messages');
    assert(turns.length===2 && turns[0].role==='user' && turns[1].role==='assistant' && turns[1].id===assistantId,
      'Unexpected synthetic transcript');
    const raw=JSON.parse(await host.sql(historySql(addedSessionId)));
    const digests=verifyStoredHistory(raw,assistantId,before?.evidence.tables,Boolean(addedSessionId));
    const state={projectId,documents:[{id:documentId}],transcripts:[{id:sessionId,messages:turns}]};
    const evidence={migrations,original:hash(content),tables:digests,
      lineage:{completedAssistantObjects:raw.assistants.length,missingKey:raw.assistants.filter(a=>a.missing).length,
        assistantIdSha256:hash(assistantId)},addedSessions:raw.addedSessions,
      presented:hash(JSON.stringify(turns)),turns:turns.length,withheld:turns.filter(t=>t.withheld).length};
    return {state,evidence};
  }

  async function reviewLegacyQuestion(before,upgraded,emptySession) {
    const sessionPath=base+'/socrates/sessions';
    const read=id=>request(target,sessionPath+'/'+id+'/messages');
    const earlier=upgraded.state.transcripts[0].messages;
    const question=earlier[0];
    assert(question.role==='user' && !question.withheld && question.answerPayloadJson===null &&
      [null,'completed'].includes(question.responseStatus) && uuid.test(question.id) &&
      question.sessionId===sessionId && question.content===first.question && earlier[1].withheld,
      'No independent original question eligible for review');
    let fresh,reference;
    for(const phase of ['review original question','reopen new answer']){
      await target.start();
      try{
        same(await read(sessionId),earlier,'Legacy question changed before review');
        if(!fresh){
          fresh=await ask(target,question.content,{kind:'prior_question',messageId:question.id,sessionId,
            questionDigest:hash(question.content.trim())});
          assert(![sessionId,emptySession].includes(fresh.answer.sessionId) && fresh.answer.messageId!==assistantId,
            'The original conversation cannot be reused');
        }
        const id=fresh.answer.sessionId;
        const sessions=await request(target,sessionPath+'?limit=30');
        same(sessions.map(s=>s.id).sort(),[sessionId,emptySession,id].sort(),'Reviewed session mismatch');
        same(await read(emptySession),[],'The empty-session write changed');
        same(await read(sessionId),earlier,'Review exposed or altered the unavailable answer');
        const messages=await read(id);
        verifyVisibleAnswer(messages,fresh);
        const raw=JSON.parse(await target.sql(sealedHistorySql(projectId,documentId,sessionId,{
          fresh:id,questionId:question.id,questionHash:hash(JSON.stringify([question.content,null]))
        })));
        verifyRecoveredHistory(raw,before.evidence.tables,earlier,messages);
        if(reference)same({raw,messages},reference,'Reviewed answer or evidence changed on reopen');
        else reference={raw,messages};
        await note(phase,{oldAnswersWithheld:1,newAnswersVisible:1,reviewedTurns:raw.reviewedTurns,
          tables:raw.tables,presented:hash(JSON.stringify(messages))});
      }finally{await stop(target);}
    }
  }

  console.log('Evidence',output);
  try {
    report.stage='populate prior engine';
    await source.start();
    projectId=(await source.command({operation:'workspace.create',name:'Synthetic upgrade notebook'})).id;
    assert(uuid.test(projectId));
    base='/v1/projects/'+projectId;
    documentId=(await request(source,base+'/documents/upload',{kind:'reference',title:'Gallery register',
      visibility:'internal',sourceLabel:'Synthetic upgrade',makePrimaryLiveDoc:false,pastedText:original})).documentId;
    assert(uuid.test(documentId));
    for(let n=0;n<120;n++){
      const doc=await request(source,base+'/documents/'+documentId);
      if(['ready','partial'].includes(doc.parseStatus))break;
      assert(doc.parseStatus!=='failed' && n<119,'Document failed to index'); await wait(250);
    }
    first=await ask(source,'What does the migration notebook say about orchids in the gallery?');
    sessionId=first.answer.sessionId;
    assistantId=first.answer.messageId;
    const before=await snapshot(source);
    assert(!before.evidence.withheld && /sixteen blue orchids/i.test(before.state.transcripts[0].messages[1].content),
      'Original answer unavailable');
    await note('populated original',before.evidence);
    report.stage='preflight history impact';
    report.preflight=upgradeImpact(before.evidence);
    assert(report.preflight.missingLineage===(sealed?0:1),'Unexpected historical restriction count');
    await note('completed answers checked before any update',report.preflight);
    report.stage='stopped backup';
    await stop(source);
    report.backup=await copyStoppedProfile(profile,backup);
    await note('pre-update whole profile verified after clean shutdown',report.backup);

    let upgraded,written,addedSessionId=null;
    for(const stage of ['upgrade','reopen','reopen after write']){
      report.stage=stage;
      await target.start();
      const after=await snapshot(target,before,addedSessionId);
      if(!sealed)assert(after.evidence.migrations>before.evidence.migrations,'No migration applied');
      const result=compareUpgradeHistory(written?.state??before.state,after.state);
      if(sealed)same(result.withheldIds,[],'Sealed history was withheld');
      else same(result.withheldIds,[assistantId],'The unsealed stored answer was not safely withheld');
      if(written){
        same(after,written,'Post-upgrade answer or feedback changed on reopen');
      }else if(upgraded){
        same(after.state,upgraded.state,'Candidate presentation changed on reopen');
        same(after.evidence,{...upgraded.evidence,addedSessions:addedSessionId?1:0},'Candidate evidence changed on reopen');
      }else upgraded=after;
      report.storagePreserved=true;
      report.fullHistoryVisible=result.fullHistoryVisible;
      report.unverifiedAnswersWithheld=result.withheldIds.length;
      if(!result.fullHistoryVisible && !report.failures.length){
        report.failures.push(parityFailure);
        process.exitCode=1;
      }
      await note(stage,after.evidence);
      if(stage==='reopen'){
        report.stage='synthetic write';
        if(sealed){
          later=await ask(target,'What does the migration notebook say about blue orchids in gallery four?');
          addedSessionId=later.answer.sessionId;
          assert(addedSessionId!==sessionId && later.answer.messageId!==assistantId,'Expected a new conversation');
          written=await snapshot(target,before,addedSessionId);
          await note('new sealed answer and feedback',written.evidence);
        }else{
          const extra=await request(target,base+'/socrates/sessions',{pageContext:'dashboard_project'});
          assert(uuid.test(extra.id) && extra.id!==sessionId,'Expected a distinct new session');
          addedSessionId=extra.id;
        }
      }
      await stop(target);
    }
    report.postUpgradeWriteVerified=true;
    if(!sealed){
      report.stage='separate question recovery';
      try{
        await reviewLegacyQuestion(before,upgraded,addedSessionId);
        report.freshAnswerReopened=true;
      }catch(error){
        // Keep the failed evidence and still exercise rollback when we can
        // prove that the candidate stopped.
        report.freshAnswerReopened=false;
        report.failures.push('Separate question recovery failed ('+(error.code==='ERR_ASSERTION'?
          error.message.split('\n')[0].slice(0,160):error.name)+')');
        process.exitCode=1;
        await persist();
        await target.stop();
      }
    }
    report.stage='restore stopped backup';
    await cold(profile);
    await rename(profile,join(directory,'retained-post-update-profile'));
    report.rollbackCopy=await copyStoppedProfile(backup,profile,report.backup);
    await note('rollback copy verified against the original stopped profile',report.rollbackCopy);
    await source.start();
    const restored=await snapshot(source,before);
    same(restored,before,'Restored original differs from the pre-update snapshot');
    await stop(source);
    report.rollbackVerified=true;
    await note('prior engine reopened the restored profile without the later write',restored.evidence);
    report.stage='runtime verification';
    same(await runtime(paths[0],receipts[0]),old,'Prior build changed');
    same(await runtime(paths[1],receipts[1]),next,'Candidate build changed');
    report.stage='complete';
  }catch(error){
    report.failures.push(report.stage+' failed ('+(error.code==='ERR_ASSERTION'?error.message.split('\n')[0].slice(0,160):error.name)+')');
    process.exitCode=1;
    await persist();
  }finally{
    try {try{await target.stop();}finally{await source.stop();}}
    catch{report.passed=false;report.failures.push('Native shutdown failed');process.exitCode=1;}
    report.safeguardsVerified=nativeUpgradeSafeguards(report);
    report.passed=nativeUpgradePassed(report);
    report.completed=new Date().toISOString();
    if(!report.passed)process.exitCode=1;
    await persist();
    console.log('Evidence',output);
    if(report.failure)console.error(report.failure);
  }
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await runNativeUpgrade();
