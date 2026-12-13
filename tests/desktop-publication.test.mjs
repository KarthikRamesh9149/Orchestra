import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { register } from "tsx/esm/api";
register();
const { PublicationThread } = await import("../src/desktop/publication.ts");
const { executeDesktopClaim, PostgresWorker } = await import("../src/lib/jobs/postgres-worker.ts");
const { publicationJobs, createPublicationHandlers, createJobHandlers } = await import("../src/lib/jobs/handlers.ts");
const { JobNames } = await import("../src/lib/jobs/types.ts");
const { createPublisher } = await import("../src/desktop/publication-runtime.ts");
const claim = {
  name: JobNames.generateSourcePackage, id: "A", owner_token: "owner",
  fence: 42n, attempts: 1, payload: { projectId: "c5dd9fe5-e563-4199-8d29-bc2a12024bd3" }
};
const fixture = `
  const {parentPort,workerData} = require('node:worker_threads');
  parentPort.on('message', task => {
    if (task === null) return parentPort.close();
    const {id,fence,payload:{mode}} = task;
    if (mode === "crash") throw new Error("never send this synthetic secret");
    if (mode === "stop") Atomics.wait(workerData, 0, 0, 100);
    parentPort.postMessage({id,fence:mode==="replacement" ? fence+1n : fence,
      failure: mode==="stop" && !Atomics.load(workerData,0) ? "missed" : mode==="db" ? "P2028" : null});
  });
`;
const launch = stopped => new Worker(fixture, { eval: true, workerData: stopped, env: {}, execArgv: [] });
const task = mode => ({ ...claim, payload: { mode } });

test("five offline publication stages reuse one worker, with no second queue", async t => {
  let count = 0;
  const thread = new PublicationThread(stop => { count++; return launch(stop); });
  t.after(() => thread.close());
  for (const name of Object.values(JobNames).filter(name => !publicationJobs.includes(name))) {
    assert.equal(thread.run({ ...claim, name }), undefined);
  }
  assert.equal(count, 0);
  assert.deepEqual(publicationJobs, [
    "generate_source_package","generate_clarified_brief","generate_brain_graph",
    "generate_product_brain","generate_live_doc"
  ]);
  const first = thread.run(claim);
  assert.equal(thread.run(claim), undefined);
  assert.equal(await first, null);
  for (const name of publicationJobs) assert.equal(await thread.run({ ...claim, name }), null);
  assert.equal(count, 1);
  assert.equal(await thread.run(task("db")), "P2028");
});

test("shutdown is observable during a blocked thread and drains the pending result", async () => {
  const thread = new PublicationThread(launch);
  const active = thread.run(task("stop"));
  const close = thread.close();
  assert.equal(close, thread.close());
  assert.equal(thread.run(claim), undefined);
  assert.equal(await active, null);
  await close;
  assert.equal(thread.run(claim), undefined);
});

for (const mode of ["crash", "replacement"]) {
  test("a worker " + mode + " returns no success and cannot consume a future claim", async t => {
    let launches = 0;
    const thread = new PublicationThread(stop => { launches++; return launch(stop); });
    t.after(() => thread.close());
    await assert.rejects(thread.run(task(mode)), { message: "Publication worker stopped" });
    assert.equal(launches, 1);
    assert.equal(await thread.run({ ...claim, id: "B", fence: 43n }), null);
    assert.equal(launches, 2);
  });
}

test("publication never runs the claimed handler again on dispatch error", async () => {
  const writes = [];
  const db = {
    $executeRaw: async (sql, ...values) => { writes.push([sql.join(""),values]); return 1; },
    $queryRaw: async () => [claim],
    $transaction: async () => assert.fail("unexpected in-process retry")
  };
  const thread = new PublicationThread(launch);
  const dispatcher = new PostgresWorker(db, () => assert.fail("unexpected local handler"),
    undefined, undefined, thread);
  for (const mode of ["crash", "db"]) {
    const current = { ...task(mode) };
    db.$queryRaw = async () => [current];
    assert.equal(await dispatcher.runOnce(), true);
  }
  const failed = writes.filter(([sql]) => sql.includes("failure_code=") && sql.includes("owner_token=")
    && !sql.includes("worker_lease_expired"));
  assert.deepEqual(failed.map(([,values]) => values), [
    ["handler_failed","A","owner",42n], ["P2028","A","owner",42n]
  ]);
  dispatcher.stopClaims();
  assert.equal(await dispatcher.runOnce(), false);
  await dispatcher.close();
});

test("role boundary rejects a remote or overridden host before connecting", () => {
  for (const url of ["postgresql://example.org/db", "postgresql://localhost/db?host=example.org",
    "postgresql://127.0.0.1/x?host=/private/isolated&host=example.org","https://localhost"]) {
    assert.throws(() => createPublisher(url, new Int32Array(1)), /Local publication database required/);
  }
});

test("source entry declines an unrecognized job before database use and disconnects", {timeout: 15_000}, async t => {
  const worker = new Worker(new URL("../src/desktop/publication-entry.ts", import.meta.url), {
    workerData: { databaseUrl: "postgresql://fixture@localhost/database?host=/nonexistent-orchestra-socket",
      stopped: new Int32Array(new SharedArrayBuffer(4)) },
    execArgv: [], env: { PATH: "", TMPDIR: process.env.TMPDIR ?? "", NODE_ENV: "production", TSX_DISABLE_CACHE: "1" }
  });
  t.after(() => worker.terminate());
  worker.postMessage({ ...claim, name: JobNames.parseDocument });
  const [reply] = await once(worker, "message");
  assert.deepEqual(reply, { id: "A", fence: 42n, failure: "handler_failed" });
  worker.postMessage(null);
  const [exitCode] = await once(worker, "exit");
  assert.equal(exitCode, 0);
});

test("offline and regular publication share the exact dispatch and payload validation", async () => {
  const calls = [];
  const service = new Proxy({}, { get: (_, name) => async (...args) => { calls.push([name,...args]); } });
  const context = { services: { brainService: service, liveDocService: service } };
  const narrow = createPublicationHandlers(context), all = createJobHandlers(context);
  for (const name of publicationJobs) {
    await narrow[name](claim.payload);
    await all[name](claim.payload);
    const [a,b] = calls.splice(0);
    assert.deepEqual(a,b);
    assert.equal(a[1],claim.payload.projectId);
    await assert.rejects(narrow[name]({projectId:"bogus"}), {code:"job_payload_invalid"});
  }
  assert.deepEqual(Object.keys(narrow),publicationJobs);
});

function fakeDatabase(rows = [{...claim, idempotencyKey: `source-package:${claim.payload.projectId}:1234567890abcdef`}]) {
  const writes = [];
  const tx = {
    jobRun: { findUnique: async () => ({
      id: "receipt", jobType: claim.name, idempotencyKey: rows[0].idempotencyKey,
      payloadJson: claim.payload, status: "pending", attemptCount: 0
    }) },
    $queryRaw: async (sql, ...args) => {
      assert.match(sql.join(""), /lease_until>now\(\) FOR NO KEY UPDATE/);
      assert.deepEqual(args, ["A","owner",42n]);
      return rows;
    },
    $executeRaw: async (sql, ...args) => {writes.push({sql:sql.join(""), args}); return 1;}
  };
  const db = {
    $transaction: async (fn, options) => {
      assert.deepEqual(options, {isolationLevel:"Serializable",maxWait:5000,timeout:120000});
      return fn(tx);
    },
    $queryRaw: async () => [{job_id:"A"}]
  };
  return { db, writes };
}

test("an expired claim cannot enter a handler and a stopped claim returns its unused attempt", async () => {
  const never = () => assert.fail("forbidden handler construction");
  const stale = fakeDatabase([]);
  await assert.rejects(executeDesktopClaim(stale.db,never,claim,()=>false), /ownership lost/);
  assert.deepEqual(stale.writes, []);
  const stopped = fakeDatabase();
  await executeDesktopClaim(stopped.db,never,claim,()=>true);
  assert.equal(stopped.writes.length, 1);
  assert.match(stopped.writes[0].sql,/attempts=attempts-1/);
  assert.deepEqual(stopped.writes[0].args,["A","owner",42n]);
});

test("successful effects and ledger acknowledgement share one transaction", async () => {
  const {db,writes} = fakeDatabase();
  await executeDesktopClaim(db,tx => ({[claim.name]:async payload=>{
    assert.deepEqual(payload,claim.payload);
    await tx.$transaction(async nested=>{ assert.equal(nested,tx); await nested.$executeRaw`effect`; });
  }}),claim,()=>false);
  assert.equal(writes.length,2);
  assert.equal(writes[0].sql,"effect");
  assert.match(writes[1].sql,/UPDATE desktop_jobs[\s\S]*UPDATE job_runs/);
  assert.deepEqual(writes[1].args,["A","owner",42n,"receipt","receipt"]);
});

test("a cancellation during a handler leaves no completion", async () => {
  const {db,writes} = fakeDatabase();
  await assert.rejects(executeDesktopClaim(db,()=>({[claim.name]:()=>new Promise(()=>{})}),claim,()=>false),
    /Job cancellation requested/);
  assert.deepEqual(writes, []);
});
