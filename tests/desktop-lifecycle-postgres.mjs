// Called only by probe-native-lifecycle.mjs on a fresh, socket-only cluster.
// This uses the real local worker, transaction fence and abortable provider,
// with an injected synthetic transport that cannot contact a remote API.
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { DesktopAiProvider } from '../src/desktop/ai-provider.ts';
import { revokeEngineAi } from '../src/desktop/engine.ts';
import { PostgresJobDispatcher } from '../src/lib/jobs/postgres.ts';
import { PostgresWorker } from '../src/lib/jobs/postgres-worker.ts';

export async function checkRevokedWorker(root, runtimePassword) {
  assert.match(root,/^\/private\/tmp\/orch-guard-[a-zA-Z0-9]{6}$/);
  assert.match(runtimePassword,/^[a-f0-9]{64}$/);
  const db = new PrismaClient({ datasourceUrl:'postgresql://orchestra_desktop_runtime:'+runtimePassword+
    '@localhost/orchestra?schema=public&host='+encodeURIComponent(root) });
  const queue = new PostgresJobDispatcher(db);
  const name='refresh_dashboard_snapshot';
  let start, sent=0, aborted=0;
  const gate = new Promise(resolve=>{start=resolve;});
  const client = {embeddings:{create:(_input,{signal})=>new Promise((_resolve,reject)=>{
    sent++;start();
    signal.addEventListener('abort',()=>{aborted++;reject(new DOMException('cancelled','AbortError'));},{once:true});
  })}};
  const provider = new DesktopAiProvider({ apiKey:'synthetic-only', preferences:{
    generationModel:'fake', embeddingModel:'text-embedding-3-small', embeddingDimensions:1536,
    maxRequestsPerDay:10, maxOutputTokens:256
  }},{checkRequestLimit:async()=>({allowed:true})},client);
  const worker = new PostgresWorker(db,tx=>({[name]:async()=>{
    await tx.desktopLimitState.create({data:{key:'must-roll-back',data:{}}});
    await provider.embedText('synthetic');
  }}));
  const job = key => db.desktopJob.findUniqueOrThrow({where:{name_idempotencyKey:{name,idempotencyKey:key}}});
  let deadline;
  try {
    assert.equal(await db.desktopJob.count({where:{status:{in:['queued','running']}}}),0);
    await queue.enqueue(name,{},'in-flight');
    await queue.enqueue(name,{},'next');
    worker.start();
    await Promise.race([gate,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('fake did not start')),5000);})]);
    revokeEngineAi(worker,provider);
    assert.equal(aborted,1);
    await assert.rejects(provider.embedText('later'),{code:'ai_revoked'});
    await worker.close();
    assert.equal(await worker.runOnce(),false);
    assert.equal(sent,1);
    assert.equal(await db.desktopLimitState.findUnique({where:{key:'must-roll-back'}}),null);
    const first=await job('in-flight'), next=await job('next');
    assert.equal(first.status,'failed');
    assert.equal(first.ownerToken,null);
    assert.equal(first.leaseUntil,null);
    assert.equal(first.attempts,1);
    assert.equal(next.status,'queued');
    assert.equal(next.attempts,0);
    // Also revoke while a new claim SQL call is in flight. A proxy on this
    // test connection delays delivery of a real, already committed claim.
    let raced, handlers=0;
    const blocked=new Proxy(db,{get(target,field){
      if(field==='$queryRaw')return async(...args)=>{
        const rows=await target.$queryRaw(...args);
        if(rows[0]?.owner_token)raced.stopClaims();
        return rows;
      };
      const value=Reflect.get(target,field);
      return typeof value==='function'?value.bind(target):value;
    }});
    raced=new PostgresWorker(blocked,()=>({[name]:async()=>{handlers++;}}));
    assert(await raced.runOnce());
    const returned=await job('next');
    assert.equal(handlers,0);
    assert.equal(returned.fence,1n);
    assert.equal(returned.ownerToken,null);
    assert.equal(returned.leaseUntil,null);
    assert.equal(returned.status,'queued');
    assert.equal(returned.attempts,0);
    return {fakeSends:sent,aborted,rolledBack:true,secondJobUnclaimed:true,unstartedClaimReturned:true};
  } finally {
    clearTimeout(deadline);
    revokeEngineAi(worker,provider);
    await worker.close();
    await db.$disconnect();
  }
}
