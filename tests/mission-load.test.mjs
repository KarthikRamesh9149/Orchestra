import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureContentHash, fixtureId, parseScaleArgs } from '../scripts/desktop/benchmark-scale-native.mjs';
import {
  GiB, batches, controls, distribution, extraSql, leaks, measureAllocation, parseOptions, summarizeLane, targetMs, verifySpace, workload
} from '../scripts/desktop/mission-load-model.mjs';

const project = fixtureId('workgroup');
const owner = fixtureId('test-owner');

test('only bounded isolated probes, no credentials, database, personal profile, destinations or buffer overrides', () => {
  assert.equal(parseOptions([]).documents, 100);
  assert.equal(parseOptions([]).samples, 4);
  for (const args of [
    ['--database-url','postgres://local'], ['--profile','personal'], ['--output','existing.json'],
    ['--api-key','x'], ['--bundle','other'], ['--documents','0'], ['--documents','99999999'],
    ['--documents','100000'], ['--allow-100k'], ['--samples','3'], ['--samples','21'], ['--samples'],
    ['--max-runtime-ms','100'], ['--max-runtime-ms','1800001'], ['--documents','100','--documents','100'],
    ['--documents','100000','--allow-100k','--allow-100k'], ['--samples','4.5']
  ]) assert.throws(() => parseOptions(args));
  assert.throws(() => parseScaleArgs(['--documents','100000']), 'Existing packaged limit must remain unchanged');
});

test('stream batches stop exactly at the intended active document and chunk counts', () => {
  for (const [count, total] of [[100,400], [256,1024], [1000,10000], [10000,40000], [100000,100300]]) {
    const config = parseOptions(['--documents',String(count),...(count === 100000 ? ['--allow-100k'] : [])]);
    const fixed = controls(config, project, owner);
    assert.equal(fixed.activeDocuments, 100);
    let cursor = 100, chunks = fixed.activeChunks;
    for (const batch of batches(config)) {
      assert.equal(batch.start,cursor);
      assert(batch.end > batch.start && batch.end - batch.start <= 256);
      assert((batch.end - batch.start) * batch.per <= 512);
      const sql = extraSql(batch, project, owner);
      assert(sql.startsWith('BEGIN;') && sql.endsWith('COMMIT;'));
      assert(sql.includes('generate_series(' + batch.start + ',' + (batch.end-1) + ')'));
      assert(sql.length < 4000);
      cursor = batch.end;
      chunks += (batch.end - batch.start) * batch.per;
    }
    assert.equal(cursor,count);
    assert.equal(chunks,total);
    assert.equal(config.chunks,total);
    assert.equal(config.lanes.includes('ingestion'), count !== 100000);
  }
});

test('SQL generation rejects untrusted identities and ranges before constructing a transaction', () => {
  const valid = {start: 100, end: 200, per: 4};
  assert.throws(() => extraSql(valid, project + "' OR true", owner));
  assert.throws(() => extraSql(valid, project, undefined));
  for (const changes of [{start: -1},{end: 100001},{start: 200},{end: 400},{per: 9},{per:10},{end: Infinity}]) {
    assert.throws(() => extraSql({...valid,...changes},project,owner));
  }
});

test('the same control documents and streamed tie-break keys survive fresh workspace identities', () => {
  const config = parseOptions(['--documents','256']);
  const a = controls(config,project,owner);
  const b = controls(config,fixtureId('other-project'),fixtureId('other-owner'));
  assert.equal(fixtureContentHash(a),fixtureContentHash(b));
  assert.deepEqual(a.cases,b.cases);
  const seen = new Set();
  for (const batch of batches(config)) {
    const sql = extraSql(batch,project,owner);
    assert.doesNotMatch(sql,/random\s*\(|gen_random_uuid/i);
    assert.match(sql,/lpad\(\(n\*10\+k\)::text,12,'0'\)/);
    for (let i = batch.start; i < batch.end; i++) {
      for (let k = 0; k < batch.per; k++) {
        const key = i*10+k;
        assert.equal(seen.has(key),false);
        seen.add(key);
      }
    }
  }
  assert.equal(seen.size,config.chunks - a.activeChunks);
});

test('explicit 100k opt-in cannot override resource ceilings or the disk reserve', () => {
  const config = parseOptions(['--documents','100000','--allow-100k']);
  assert.equal(config.diskCapBytes,5*GiB);
  assert.equal(config.minimumFreeBytes,6*GiB);
  verifySpace(config,11*GiB,0,true);
  assert.throws(() => verifySpace(config,11*GiB-1,0,true));
  assert.throws(() => verifySpace(config,6*GiB-1,0));
  assert.throws(() => verifySpace(config,10*GiB,5*GiB+1));
  for (const invalid of [NaN, Infinity, -1]) assert.throws(() => verifySpace(config,10*GiB,invalid));
});

test('all phases run the same measured requests, rotating matched prompts across distinct actors', () => {
  const serial = workload('serial',20), shared = workload('shared',20);
  assert.equal(serial.length,20);
  assert.equal(shared.length,5);
  assert.deepEqual(workload('ingestion',20),shared);
  assert.deepEqual(serial.flat().map(r => r.prompt),shared.flat().map(r => r.prompt));
  assert.equal(new Set(serial.flat().map(r => r.actor)).size,1);
  for (const wave of shared) assert.equal(new Set(wave.map(r => r.actor)).size,4);
  for (let actor = 0; actor < 4; actor++)
    assert.equal(new Set(shared.flat().filter(r => r.actor === actor).map(r => r.prompt)).size,4);
  assert.throws(() => workload('other',4));
});

test('absence controls reject leaked identities and answer metadata without blacklisting the current source', () => {
  const fixture = controls(parseOptions([]),project,owner);
  const current = new Set(fixture.chunks.filter(item => item.allowed).flatMap(item => [item.documentid,item.versionid]));
  for (const item of fixture.chunks.filter(row => !row.allowed)) {
    for (const id of [item.id,item.sectionid,item.versionid,item.documentid]) {
      assert.equal(leaks(JSON.stringify({id}),fixture),!current.has(id));
    }
    assert(leaks(item.text,fixture));
  }
  assert(leaks('{"__lineage":{}}',fixture));
  assert(leaks(fixture.foreignProjectId,fixture));
  for (const item of fixture.chunks.filter(row => row.allowed)) {
    assert.equal(leaks([item.id,item.versionid,item.documentid,item.text].join(' '),fixture),false);
  }
});

test('p95 stays unavailable for smoke samples, missing instrumentation, failed answers or insufficient overlap', () => {
  const samples = Array.from({length:20},(_,i) => ({
    retrievalMs: i + 1, totalMs: 3 * (i + 1), startedMs: i*100, endedMs: i*100+50, passed:true
  }));
  assert.equal(targetMs,250);
  assert.equal(distribution(samples.slice(1)).retrievalP95Within250ms,null);
  assert.equal(distribution(samples).retrieval.p95Ms,19);
  assert.equal(distribution(samples).total.p95Ms,57);
  assert.equal(distribution(samples).retrievalP95Within250ms,true);
  assert.equal(distribution(samples.map(s => ({...s,retrievalMs:251}))).retrievalP95Within250ms,false);
  assert.equal(distribution([...samples.slice(1),{...samples[0],passed:false}]).retrievalP95Within250ms,null);
  assert.equal(distribution([...samples.slice(1),{...samples[0],retrievalMs:null}]).retrievalP95Within250ms,null);
  const during = summarizeLane(samples,{startedMs:50,endedMs:350}).duringIngestion;
  assert.equal(during.attempts,3);
  assert.equal(during.retrievalP95Within250ms,null);
  assert.equal(summarizeLane(samples,{startedMs:2000,endedMs:2010}).duringIngestion.attempts,0);
});

test('sustained ingestion is a separate opt-in study at two bounded sizes', () => {
  const flag = '--sustained-upload';
  for (const n of [1000,10000]) {
    const args = ['--documents',String(n),'--samples','20'];
    assert.equal(parseOptions(args).sustainedUpload,undefined);
    assert.equal(parseOptions([...args,flag]).sustainedUpload,true);
    for (const extra of [[flag,flag],[flag,'--allow-100k'],[flag,'--profile','existing']])
      assert.throws(() => parseOptions([...args,...extra]));
  }
  for (const args of [[],['--documents','1000'],['--documents','256','--samples','20'],
    ['--documents','100000','--samples','20','--allow-100k']]) assert.throws(() => parseOptions([...args,flag]));
});

test('count only actual upload overlaps, once, and require 20 for p95', () => {
  const windows = [[0,10],[12,19],[21,30]].map(([startedMs,endedMs]) => ({startedMs,endedMs}));
  const reads = [[-1,0],[10,12],[19,21],[30,31],[1,22],[3,6],[13,16],[22,25]]
    .map(([startedMs,endedMs]) => ({startedMs,endedMs,retrievalMs:1,totalMs:2,passed:true}));
  const summary = summarizeLane(reads,{startedMs:0,endedMs:30,windows});
  assert.equal(summary.warm.attempts,8);
  assert.equal(summary.duringIngestion.attempts,4);
  assert.equal(summary.duringIngestion.retrievalP95Within250ms,null);
});

test('rescan once only for a vanished temporary PostgreSQL relation and require a full size', () => {
  const root = '/private/tmp/orch-load-Ab3dE6';
  const missing = 'du: ' + root + '/pg/base/5/t72_22277: No such file or directory\n';
  const error = (stderr = missing) => Object.assign(new Error('du'), { status: 1, signal: null, stderr, stdout: '11\t' + root + '\n' });
  let calls = 0;
  const checks = [];
  const scan = path => {
    if (++calls === 1) throw error();
    return '37\t' + path + '\n';
  };
  assert.equal(measureAllocation(root, scan, n => checks.push(n)), 37 * 1024);
  assert.deepEqual(checks, [11 * 1024]);
  assert.equal(calls, 2);
  calls = 0;
  assert.throws(() => measureAllocation(root, scan, () => { throw new Error('disk_guard'); }), /disk_guard/);
  assert.equal(calls, 1);
  calls = 0;
  assert.throws(() => measureAllocation(root, () => { calls++; throw error(); }, () => {}), /du/);
  assert.equal(calls, 2);
  for (const issue of [error(missing.replace('t72_', '')), error(missing.replace('Ab3dE6', 'else00')),
    error(missing + 'du: failed\n'), error(missing.replace('No such file or directory', 'Permission denied')),
    error(''), Object.assign(error(), { signal: 'SIGTERM' }), Object.assign(error(), { status: 3 })]) {
    calls = 0;
    assert.throws(() => measureAllocation(root, () => { calls++; throw issue; }, () => {}), /du/);
    assert.equal(calls, 1);
  }
  assert.throws(() => measureAllocation(root, () => '10\tanother-path\n', () => {}), /disk_measurement/);
});
