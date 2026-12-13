// Controlled internal-beta update qualification. All writes, copy
// interruption and rollback target a new copy of a stopped smoke profile.
import {access, lstat, mkdir, mkdtemp, rename, writeFile} from 'node:fs/promises';
import {execFileSync, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {verifyProfile} from './measure-lifecycle.mjs';
import {within} from './acceptance-process.mjs';
import {readRegular} from './physical-wake-evidence.mjs';
import {
  bundlePath, executablePath, manualBuildChecks, manualIdentityPassed, manualPins,
  proofPath, validatePackagePaths, verifyRunningBuild
} from './manual-upgrade-identity.mjs';

const sessionLimit = 30;
const withheldContent = 'This message is unavailable because its sources or permissions changed or could not be verified. Ask again to check current evidence.';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (value, expected, message) => assert(isDeepStrictEqual(value, expected), message);

// Keep strict parity as a separate failing gate. Only the exact public
// redaction envelope may proceed to rollback. Never reconstruct lineage,
// accept partial content, or put actual transcripts in the evidence file.
export function compareUpgradeHistory(before, after) {
  assert(before?.transcripts?.length > 0 && Array.isArray(after?.transcripts), 'Missing conversation history');
  const withheldIds = [];
  let count = 0;
  const expected = {...before, transcripts: before.transcripts.map((session, index) => {
    const actual = after.transcripts[index];
    assert(Array.isArray(session.messages) && actual?.id === session.id && Array.isArray(actual.messages),
      'Changed session identity or order');
    const messages = session.messages.map((message, turn) => {
      count++;
      assert(message.id && message.sessionId === session.id && message.createdAt && !message.withheld,
        'Missing or already restricted baseline turn');
      const next = actual.messages[turn];
      if (isDeepStrictEqual(message, next)) return message;
      assert(message.role === 'assistant' && message.responseStatus === 'completed' &&
        typeof message.content === 'string' && message.content.trim() &&
        message.answerPayloadJson && typeof message.answerPayloadJson === 'object' &&
        !Array.isArray(message.answerPayloadJson) && !Object.hasOwn(message.answerPayloadJson, '__lineage'),
        'Unexpected change to an existing turn');
      const closed = {id:message.id, sessionId:session.id, role:'assistant', createdAt:message.createdAt,
        content:withheldContent, withheld:true, responseStatus:'failed', answerPayloadJson:null,
        citations:[], openTargets:[], feedback:[]};
      same(next, closed, 'Unexpected or incomplete assistant redaction');
      withheldIds.push(message.id);
      return closed;
    });
    return {...session, messages};
  })};
  assert(count > 0, 'Empty baseline transcript');
  same(after, expected, 'Workspace, document, session or transcript changed unexpectedly');
  return {fullHistoryVisible:withheldIds.length === 0, withheldIds, turns:count};
}

// Optional final argument only for smoke results known to predate the
// shutdown field. Use a digest from trusted prior evidence, never one
// calculated from an unverified profile as part of this invocation.
export function parseManualUpgradeArgs(argv) {
  const args = [...argv];
  const option = '--legacy-smoke-sha256=';
  let legacySmokeSha256;
  if (args.at(-1)?.startsWith(option)) {
    legacySmokeSha256 = args.pop().slice(option.length);
    assert(/^[0-9a-f]{64}$/.test(legacySmokeSha256), 'Expected a trusted historical smoke SHA-256 digest');
  }
  const start = args.findIndex(arg => arg.startsWith('--'));
  assert(start >= 3 && start <= 5, 'Expected package paths, a synthetic profile and named build pins');
  const pins = manualPins(args.splice(start));
  const [oldPackage,newPackage,source,oldVersion='0.0.4',newVersion='0.0.5'] = args;
  assert(/^0\.0\.\d+$/.test(oldVersion) && /^0\.0\.\d+$/.test(newVersion));
  validatePackagePaths(oldPackage,newPackage);
  assert(/^\/private\/tmp\/orchestra-step4-acceptance-[A-Za-z0-9]+$/.test(source??''));
  return {oldPackage,newPackage,source,oldVersion,newVersion,pins,legacySmokeSha256};
}

// A deadline fails qualification. Neither diagnostics nor cleanup select
// another process, send a signal, or treat a late response as success.
export function manualUpgradeWaits(proof, persist) {
  async function step(name, operation, ms = 60_000, cleanup = false) {
    const pending = {stage:proof.stage, operation:name, deadlineMs:ms};
    proof.pending = pending;
    let writeError;
    try {
      try { await persist(); }
      catch (error) {
        // Losing the evidence destination must not skip closing our handle.
        if (!cleanup) throw error;
        writeError = error;
      }
      const result = await within(operation, ms, name);
      if (writeError) throw writeError;
      return result;
    } catch (error) {
      const reason = error?.message === name + ' timed out' || error?.name === 'TimeoutError'
        ? 'deadline' : 'failed';
      proof.failedWait ??= {...pending, reason};
      throw error;
    } finally { delete proof.pending; }
  }
  async function stop(app, verifyStopped, grace = 45_000) {
    const record = {stage:proof.stage, status:'pending'};
    proof.shutdownChecks.push(record);
    try {
      await step('application close', () => app.close(), grace, true);
      await step('stopped profile', verifyStopped, 15_000);
      record.status = 'graceful';
    } catch (error) {
      record.status = 'failed';
      record.reason = error?.message === 'application close timed out' ? 'close deadline' : 'close or profile check';
      throw error;
    } finally { await persist(); }
  }
  const firstWindow = (app, timeout = 60_000) => step('first window', () => app.firstWindow({timeout}), timeout);
  return {step, stop, firstWindow};
}

export function manualUpgradePassed(proof) {
  return proof.stage === 'complete' && proof.complete === true && proof.sampledHistoryVisible === true &&
    proof.rollbackVerified === true && isDeepStrictEqual(proof.failures,[]) && !proof.pending && !proof.failedWait &&
    proof.sessionLimit === sessionLimit && Number.isSafeInteger(proof.sampledSessions) &&
    proof.sampledSessions > 0 && proof.sampledSessions <= sessionLimit &&
    proof.checks?.length === 3 && ['upgrade','retry','reinstall'].every((name,i) => {
      const check = proof.checks[i];
      return check?.name === name && check.sampledHistoryVisible === true && check.withheld === 0 &&
        check.sessions === proof.sampledSessions && Number.isSafeInteger(check.turns) && check.turns > 0;
    }) && manualIdentityPassed(proof);
}

async function runManualUpgrade() {
  const {oldPackage,newPackage,source,oldVersion,newVersion,pins,legacySmokeSha256} = parseManualUpgradeArgs(process.argv.slice(2));
  assert(process.platform === 'darwin' && process.arch === 'arm64');
  const smokeReceipt = await verifyProfile({packageRoot:oldPackage,profile:source,legacySmokeSha256});
  const {_electron} = await import('../../apps/beta-web/node_modules/playwright/index.mjs');
  const absent = async path => {
    try { await lstat(path); return false; }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  };
  const cold = async profile => {
    assert(await absent(join(profile,'local-runtime/postgres/postmaster.pid')), 'Database must be stopped');
    assert(await absent(join(profile,'SingletonLock')), 'Application must be stopped');
  };
  await cold(source);
  const root = await mkdtemp('/private/tmp/orchestra-step7-manual-upgrade-');
  const profile=join(root,'profile'), backup=join(root,'profile-backup'), installed=join(root,'installed');
  const output=join(root,'report.json');
  const proof = {root,oldPackage,newPackage,oldVersion,newVersion,pins,passed:[],failures:[],complete:false,
    builds:{},finalIdentities:{},copyChecks:[],launchChecks:[],shutdownChecks:[],
    sampledHistoryVisible:null,sessionLimit,rollbackVerified:false,checks:[],smokeReceipt,
    scope:'Manual internal update and whole-profile rollback. Public API sample of up to 30 fixture sessions. Raw lineage is checked separately in the native upgrade rehearsal.'};
  async function persist() {
    proof.passedAll=manualUpgradePassed(proof);
    if(proof.failures.length)proof.failure=proof.failures.join(' / ');
    await writeFile(output+'.tmp',JSON.stringify(proof,null,2)+'\n',{mode:0o600,flag:'wx'});
    await rename(output+'.tmp',output);
  }
  const waits=manualUpgradeWaits(proof,persist);
  const builds=manualBuildChecks(proof);
  const copy=(from,to)=>execFileSync('/bin/cp',['-cR',from,to],{stdio:'pipe'});
  let app;
  async function launch(target) {
    const packageRoot=target==='prior'?oldPackage:installed;
    const version=target==='prior'?oldVersion:newVersion;
    const executable=executablePath(packageRoot);
    const record={stage:proof.stage,target};
    proof.launchChecks.push(record);
    await persist();
    await cold(profile);
    record.before=await builds.check(target);
    app=await _electron.launch({executablePath:executable,
      args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
      env:{PATH:'',HOME:process.env.HOME,TMPDIR:process.env.TMPDIR??''},timeout:60000});
    const observed=await waits.step('running build',()=>app.evaluate(({app})=>({
      pid:process.pid, executable:process.execPath, profile:app.getPath('userData'), version:app.getVersion()
    })));
    record.running=verifyRunningBuild(app.process(),observed,executable,profile,version);
    const page=await waits.firstWindow(app);
    await waits.step('memory route',()=>page.waitForURL('**/memory',{timeout:180_000}),180_000);
    const actions=page.getByRole('button',{name:'Open actions for Desktop-Pilot-Requirements',exact:true});
    const sources=page.getByRole('group',{name:'Memory view'}).getByRole('button',{name:'Source list',exact:true});
    await waits.step('memory controls',()=>Promise.race([actions.waitFor({timeout:60_000}),sources.waitFor({timeout:60_000})]));
    if(await waits.step('source list visibility',()=>sources.isVisible())) {
      await waits.step('source list',()=>sources.click({timeout:60_000}));
    }
    await waits.step('document actions',()=>actions.waitFor({timeout:60_000}));
    const state=await waits.step('history snapshot',()=>page.evaluate(async limit=>{
      const boot=await window.orchestra.bootstrap();
      if(!boot.ok||boot.data.aiConfigured)throw Error('Offline synthetic workspace required');
      const projectId=boot.data.workspaces.find(w=>w.current)?.projectId;
      if(!projectId)throw Error('Missing project');
      const get=async url=>{const response=await fetch(url);if(!response.ok)throw Error('Snapshot request failed');return (await response.json()).data;};
      const base='/v1/projects/'+projectId;
      const documents=await get(base+'/documents'), sessions=await get(base+'/socrates/sessions?limit='+limit);
      if(!Array.isArray(sessions)||sessions.length>limit)throw Error('Invalid fixture sample');
      const transcripts=[];
      for(const session of sessions)transcripts.push({id:session.id,messages:await get(base+'/socrates/sessions/'+session.id+'/messages')});
      return {projectId,documents:documents.map(d=>({id:d.id,title:d.title})),transcripts};
    },sessionLimit));
    return {page,state};
  }
  async function verifyStopped() {
    for(let n=0;n<100;n++){
      if(await absent(join(profile,'local-runtime/postgres/postmaster.pid')) && await absent(join(profile,'SingletonLock')))break;
      await new Promise(r=>setTimeout(r,100));
    }
    await cold(profile);
  }
  async function stop() {
    const closing=app;
    app=undefined;
    if(!closing)return;
    const record=proof.launchChecks.at(-1);
    try { await waits.stop(closing,verifyStopped); }
    finally {
      record.after=await builds.check(record.target);
      await persist();
    }
  }
  async function assess(name,before,after) {
    const result=compareUpgradeHistory(before,after);
    proof.checks.push({name,sessions:after.transcripts.length,turns:result.turns,withheld:result.withheldIds.length,
      sampledHistoryVisible:result.fullHistoryVisible,presentationSha256:hash(JSON.stringify(after))});
    if(!result.fullHistoryVisible){
      if(proof.sampledHistoryVisible!==false)proof.failures.push('Sampled transcript display differs after upgrade');
      proof.sampledHistoryVisible=false;
      process.exitCode=1;
    } else if(proof.sampledHistoryVisible===null)proof.sampledHistoryVisible=true;
    // Commit the actual observation before a close, termination or rollback
    // can fail. A later successful recovery cannot erase an earlier failure.
    await persist();
  }
  console.log('Evidence',output);
  try{
    proof.stage='verify original builds';
    await persist();
    await builds.check('prior');
    await builds.check('candidate');
    proof.stage='prior package';
    await persist();
    copy(source,profile);
    const before=await launch('prior');
    proof.sampledSessions=before.state.transcripts.length;
    assert(before.state.documents.length>0 && before.state.transcripts.some(t=>t.messages.some(m=>
      m.role==='assistant' && m.responseStatus==='completed' && m.content.includes('21 October 2026'))),
      'Expected a populated prior smoke conversation');
    await stop();
    copy(profile,backup);
    await cold(backup);
    proof.passed.push('Prior package opens the populated copy and cleanly stops before whole-profile backup');
    proof.stage='interrupted install';
    await persist();
    const partial=join(root,'interrupted');
    await mkdir(partial,{mode:0o700});
    await builds.copy(async()=>{
      const child=spawn('/bin/cp',['-R',bundlePath(newPackage),bundlePath(partial)],{stdio:'ignore'});
      const exited=once(child,'exit');
      for(let n=0;n<500;n++){
        if(!(await absent(join(bundlePath(partial),'Contents'))))break;
        await new Promise(r=>setTimeout(r,10));
      }
      assert.equal(child.exitCode,null,'Copy must still be active for an interruption test');
      child.kill('SIGKILL');
      await waits.step('interrupted copy exit',()=>exited,15_000);
      assert.equal(child.signalCode,'SIGKILL');
    });
    const unchanged=await launch('prior');
    same(unchanged.state,before.state,'Interrupted update changed prior data');
    await stop();
    proof.passed.push('Actual SIGKILL during candidate copy leaves old application and populated data usable');
    proof.stage='upgrade';
    await persist();
    await mkdir(installed,{mode:0o700});
    await builds.copy(async()=>{
      copy(bundlePath(newPackage),bundlePath(installed));
      const receipt=await readRegular(proofPath(newPackage),32 * 1024 ** 2);
      await writeFile(proofPath(installed),receipt,{flag:'wx',mode:0o600});
    });
    const upgraded=await launch('installed');
    await assess('upgrade',before.state,upgraded.state);
    proof.stage='synthetic write';
    const sessionId=await waits.step('synthetic write',()=>upgraded.page.evaluate(async projectId=>{
      const url='/v1/projects/'+projectId+'/socrates/sessions';
      const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pageContext:'dashboard_project'})});
      if(!r.ok)throw Error('Synthetic change failed');
      return (await r.json()).data.id;
    },before.state.projectId));
    assert(sessionId && !before.state.transcripts.some(t=>t.id===sessionId),'No new session');
    await stop();
    proof.stage='reopen after write';
    const reopened=await launch('installed');
    const extra=reopened.state.transcripts.filter(t=>t.id===sessionId);
    same(extra,[{id:sessionId,messages:[]}],'New session did not persist');
    same({...reopened.state,transcripts:reopened.state.transcripts.filter(t=>t.id!==sessionId)},
      upgraded.state,'Prior data changed after new write');
    await stop();
    proof.passed.push('New session survives candidate restart and sampled records keep their observed presentation');
    proof.stage='rollback';
    await persist();
    await rename(profile,join(root,'retained-post-update-profile'));
    await cold(backup);
    copy(backup,profile);
    const restored=await launch('prior');
    same(restored.state,before.state,'Prior application did not recover the sampled state');
    await stop();
    proof.rollbackVerified=true;
    proof.passed.push('Whole-profile restore recovers the sampled transcripts and document list, without the later session');
    await persist();
    proof.stage='retry after rollback';
    const retry=await launch('installed');
    await assess('retry',before.state,retry.state);
    same(retry.state,upgraded.state,'Retry presentation changed');
    await stop();
    proof.passed.push('Retry after rollback reproduces the original candidate presentation');
    proof.stage='reinstall';
    await persist();
    await rename(bundlePath(installed),join(root,'removed-app'));
    await access(join(profile,'local-runtime/credentials.enc'));
    await access(join(profile,'local-runtime/postgres/PG_VERSION'));
    await rename(join(root,'removed-app'),bundlePath(installed));
    const reinstalled=await launch('installed');
    await assess('reinstall',before.state,reinstalled.state);
    same(reinstalled.state,upgraded.state,'Reinstallation presentation changed');
    await stop();
    proof.passed.push('Application removal and reinstall preserve the candidate workspace');
    proof.stage='verify final builds';
    await persist();
  }catch(error){
    proof.failures.push(proof.stage+' failed ('+(error?.code==='ERR_ASSERTION'?error.message.split('\n')[0].slice(0,160):'operation failed')+')');
    process.exitCode=1;
  }finally{
    // stop checkpoints existing failures before awaiting cleanup. Do not
    // retry an already consumed close handle or overwrite a prior failure.
    try{if(app)await stop();}
    catch{proof.failures.push('Application shutdown failed');process.exitCode=1;}
    for(const target of Object.keys(proof.builds)){
      try{proof.finalIdentities[target]=await builds.check(target);}
      catch{proof.failures.push(target+' final integrity check failed');process.exitCode=1;}
    }
    if(proof.stage==='verify final builds' && !proof.failedIdentity && Object.keys(proof.finalIdentities).length===3){
      proof.stage='complete';
      proof.complete=true;
    }
    await persist();
    if(!proof.passedAll)process.exitCode=1;
    console.log(JSON.stringify(proof));
  }
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { await runManualUpgrade(); }
  catch { console.error('Manual upgrade preflight or evidence collection failed. Raw details withheld.'); process.exitCode=1; }
}
