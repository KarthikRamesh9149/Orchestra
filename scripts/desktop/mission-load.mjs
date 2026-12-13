// Offline shared workspace load study. No database arguments, .env loader,
// personal profile, provider credentials or listener. Only the newly created
// socket-only cluster under our private directory is eligible for cleanup.
import { execFileSync, fork } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { arch, cpus, getPriority, loadavg, release, setPriority, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { MiB, measureAllocation, parseOptions, repoRoot, round, targetMs, verifySpace, warmVerdict, workloadName } from './mission-load-model.mjs';

const repo = fileURLToPath(repoRoot);
const bundle = join(repo, '.desktop/runtime');
const worker = join(repo, 'scripts/desktop/mission-load-worker.mjs');
const loader = import.meta.resolve('tsx');
const inputs = ['src', 'prisma', 'package.json', 'package-lock.json', 'tsconfig.json',
  'apps/desktop/src/integrity.ts', 'scripts/desktop/benchmark-scale-native.mjs',
  'scripts/desktop/mission-load.mjs', 'scripts/desktop/mission-load-model.mjs', 'scripts/desktop/mission-load-worker.mjs'];
const hash = value => createHash('sha256').update(value).digest('hex');
const freeBytes = root => { const fs = statfsSync(root); return fs.bavail * fs.bsize; };

function identity() {
  const git = args => execFileSync('/usr/bin/git',args,{ cwd: repo, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0' }, timeout: 15_000 });
  const files = git(['ls-files','-c','-o','--exclude-standard','-z','--',...inputs]).split('\0').filter(Boolean).sort();
  const values = createHash('sha256');
  for (const file of files) {
    const path = join(repo,file);
    values.update(file).update('\0').update(existsSync(path) ? hash(readFileSync(path)) : 'absent');
  }
  return { head: git(['rev-parse','HEAD']).trim(), sourceFiles: files.length, sourceAndHarnessSha256: values.digest('hex'),
    modifiedWorktreeInputs: git(['status','--porcelain','--untracked-files=all','--',...inputs]).length > 0,
    nativeManifestSha256: hash(readFileSync(join(bundle,'native-manifest.json'))) };
}

function processMemory(postmaster,workerPid) {
  // ps reports shared pages for each PostgreSQL process. This is a summed RSS
  // estimate, not private memory or an allocation profile. No command lines.
  const rows = execFileSync('/bin/ps',['-axo','pid=,ppid=,rss='],{encoding:'utf8',timeout:5000})
    .trim().split('\n').map(row => row.trim().split(/\s+/).map(Number));
  const scope = rows.filter(([pid,parent]) => pid === postmaster || parent === postmaster);
  if (!scope.length) throw new Error('postgres_missing');
  if (workerPid && rows.some(([pid,,rss]) => pid === workerPid && rss > 1280*1024)) throw new Error('worker_memory');
  return round(scope.reduce((n,row) => n + row[2], 0) / 1024);
}

async function run(options) {
  const report = { version: 1, workload: workloadName(options), startedAt: new Date().toISOString(),
    options, scope: 'Source engine and signed in-process Fastify requests. Fresh backend and PostgreSQL per lane. Warm OS caches. SQL corpus, no UI, model, embedding or external provider.',
    hardware: { node: process.version, os: release(), arch: arch(), logicalCpus: cpus().length, memoryBytes: totalmem() },
    missionRetrievalP95Ms: targetMs, lanes: [], safeCleanup: false, qualifiedRelease: false };
  let stage = 'preflight', root, data, started = false, child, interrupted = false, postmaster, runPg;
  const start = performance.now();
  const deadline = start + options.maxRuntimeMs;
  const stopSignal = () => { interrupted = true; child?.kill('SIGTERM'); };
  process.on('SIGINT', stopSignal);
  process.on('SIGTERM', stopSignal);
  const checkpoint = () => {
    if (interrupted || performance.now() > deadline) throw new Error('budget');
    if (root) verifySpace(options, freeBytes(root), 0);
  };
  report.storageRescans = 0;
  const allocated = path => measureAllocation(path, target =>
    execFileSync('/usr/bin/du', ['-sk', target], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8', timeout: 15000, stdio: 'pipe'
    }), partial => {
      checkpoint();
      verifySpace(options, freeBytes(root), partial);
      report.storageRescans++;
    });
  try {
    if (process.platform !== 'darwin' || process.getuid() === 0) throw new Error('unsupported_host');
    process.umask(0o077);
    setPriority(0, Math.max(10, getPriority(0)));
    report.initialFreeBytes = freeBytes('/private/tmp');
    verifySpace(options, report.initialFreeBytes, 0, true);
    stage = 'native_integrity';
    const unregister = register();
    try {
      const { verifyNativeBundle } = await import('../../apps/desktop/src/integrity.ts');
      await verifyNativeBundle(bundle);
    } finally { unregister(); }
    report.identity = identity();
    stage = 'isolated_cluster';
    root = mkdtempSync('/private/tmp/orch-load-');
    data = join(root,'pg');
    const dir = lstatSync(root);
    if ((dir.mode & 0o077) || dir.uid !== process.getuid() || !dir.isDirectory()) throw new Error('invalid_root');
    const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', LANG: 'C',
      NODE_ENV: 'production', CHECKPOINT_DISABLE: '1', RAYON_NUM_THREADS: '1', UV_THREADPOOL_SIZE: '1', TOKIO_WORKER_THREADS: '1' };
    const invoke = (file,args,input,timeout = 60_000) => execFileSync(file,args,{
      cwd: root, env, encoding: 'utf8', input, timeout, stdio: ['pipe','pipe','pipe']
    });
    runPg = (command,args,input) => invoke(join(bundle,'native/pgsql/bin',command),args,input);
    const sql = input => runPg('psql',['-X','-q','-w','-U','builder','-h',root,'-d','postgres','-At','-v','ON_ERROR_STOP=1'],input).trim();
    const startDb = () => {
      runPg('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-w','start']);
      started = true;
      if (sql('SHOW data_directory') !== data || sql('SHOW listen_addresses') !== '') throw new Error('wrong_cluster');
      postmaster = Number(readFileSync(join(data,'postmaster.pid'),'utf8').split('\n')[0]);
      if (!Number.isSafeInteger(postmaster) || postmaster <= 1) throw new Error('invalid_postmaster');
    };
    const stopDb = () => {
      runPg('pg_ctl',['-D',data,'-m','fast','-w','stop']);
      started = false;
    };
    runPg('initdb',['-D',data,'--username=builder','--no-locale','-E','UTF8','--auth-local=trust','--auth-host=reject']);
    appendFileSync(join(data,'postgresql.conf'), [
      '', "listen_addresses = ''", "unix_socket_directories = '" + root + "'", 'unix_socket_permissions = 0700',
      "shared_buffers = '64MB'", "work_mem = '4MB'", "temp_file_limit = '256MB'", 'max_parallel_workers_per_gather = 0',
      "statement_timeout = '45s'", "lock_timeout = '10s'", "max_wal_size = '512MB'", ''
    ].join('\n'));
    startDb();
    stage = 'migrations';
    sql('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE SCHEMA extensions; ALTER DATABASE postgres SET search_path=public,extensions;');
    cpSync(join(repo,'prisma'),join(root,'prisma'),{recursive:true});
    execFileSync(process.execPath,[join(repo,'node_modules/prisma/build/index.js'),'migrate','deploy','--schema',join(root,'prisma/schema.prisma')], {
      cwd: root, env: { ...env, DATABASE_URL: 'postgresql://builder@localhost/postgres?schema=public&host=' + encodeURIComponent(root) },
      timeout: 120_000, stdio: 'pipe'
    });
    sql([
      'CREATE ROLE load_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;',
      'GRANT USAGE ON SCHEMA public,extensions TO load_runtime;',
      'GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO load_runtime;',
      "DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP",
      " EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO load_runtime', t.tablename);",
      " EXECUTE format('CREATE POLICY load_runtime_access ON public.%I TO load_runtime USING (true) WITH CHECK (true)', t.tablename);",
      'END LOOP; END $$;'
    ].join('\n'));
    report.postgres = { version: sql('SHOW server_version'), migrations: Number(sql('SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')) };
    const secret = randomBytes(32).toString('hex');
    let workspace;
    for (const phase of ['seed',...options.lanes]) {
      stage = phase;
      checkpoint();
      if (!started) startDb();
      const laneStart = performance.now(), initialLoad = loadavg()[0];
      let maxPostgresRssMiB = processMemory(postmaster);
      let maxSampledDiskBytes = 0, maxSampledWalBytes = 0;
      const measureStorage = () => {
        const diskBytes = allocated(root);
        verifySpace(options,freeBytes(root),diskBytes);
        const walBytes = allocated(join(data,'pg_wal'));
        if (!Number.isSafeInteger(walBytes) || walBytes < 0) throw new Error('wal_measurement');
        maxSampledDiskBytes = Math.max(maxSampledDiskBytes,diskBytes);
        maxSampledWalBytes = Math.max(maxSampledWalBytes,walBytes);
        return { diskBytes, walBytes, maxSampledDiskBytes, maxSampledWalBytes };
      };
      measureStorage();
      const result = await new Promise((done, fail) => {
        let outcome, forced, ticks = 0;
        child = fork(worker,[],{ cwd: root, env, stdio: ['ignore','ignore','ignore','ipc'],
          execArgv: ['--max-old-space-size=768','--import',loader] });
        const watch = setInterval(() => {
          try {
            checkpoint();
            maxPostgresRssMiB = Math.max(maxPostgresRssMiB, processMemory(postmaster,child?.pid));
            if (maxPostgresRssMiB > 3072) throw new Error('memory_guard');
            if (++ticks % 4 === 0) measureStorage();
          } catch {
            stage = interrupted ? 'interrupted' : performance.now() >= deadline ? 'runtime_guard' : 'resource_guard';
            child?.kill('SIGTERM');
            if (!forced) forced = setTimeout(() => child?.kill('SIGKILL'), 5000);
          }
        },1000);
        const finish = (code) => {
          clearInterval(watch);
          clearTimeout(forced);
          child = undefined;
          if (outcome?.failure) stage = phase + '-' + outcome.failure;
          if (code !== 0 || !outcome?.result || forced || interrupted) fail(new Error('incomplete_lane'));
          else done(outcome);
        };
        child.on('message', value => {
          if (value?.progress) {
            process.stderr.write(JSON.stringify(value.progress) + '\n');
          } else outcome = value;
        });
        child.once('error', () => finish(-1));
        child.once('exit', finish);
        child.send({ phase, options, secret, identity: workspace });
      });
      const elapsedMs = round(performance.now() - laneStart);
      // Collect actual relation sizes after each phase. These exclude WAL,
      // whose on-disk size may exceed PostgreSQL's checkpoint target.
      const relations = JSON.parse(sql([
        "SELECT json_build_object('databaseBytes', pg_database_size(current_database()),",
        " 'documentRelationBytes', pg_total_relation_size('documents') + pg_total_relation_size('document_versions'),",
        " 'chunkRelationBytes', pg_total_relation_size('document_chunks') + pg_total_relation_size('document_sections'),",
        " 'sparseRelationBytes', pg_total_relation_size('sparse_chunk_index') + pg_total_relation_size('sparse_chunk_terms'))"
      ].join('\n')));
      const resource = { elapsedMs, load1mAtStart: initialLoad, load1mAtEnd: loadavg()[0],
        maxWorkerRssMiB: result.maxWorkerRssMiB, maxSampledPostgresSummedRssMiB: Math.max(maxPostgresRssMiB,processMemory(postmaster)),
        ...relations, ...measureStorage(), freeBytes: freeBytes(root) };
      verifySpace(options,resource.freeBytes,resource.diskBytes);
      if (phase === 'seed') { workspace = result.internal; report.seed = { ...result.result, resource }; }
      else report.lanes.push({ ...result.result, resource });
      process.stderr.write(JSON.stringify({phase, elapsedMs:resource.elapsedMs,diskMiB: round(resource.diskBytes / MiB)}) + '\n');
      stopDb();
    }
    stage = 'identity';
    report.sourceStable = JSON.stringify(identity()) === JSON.stringify(report.identity);
    const [serial, shared, ingestion] = report.lanes;
    const compare = (baseline, stressed) => {
      const ratio = (a,b) => a !== null && b !== null && a > 0 ? round(b/a) : null;
      return { retrievalP95Ratio: ratio(baseline.retrieval.p95Ms,stressed.retrieval.p95Ms),
        requestP95Ratio: ratio(baseline.total.p95Ms,stressed.total.p95Ms),
        retrievalMedianRatio: ratio(baseline.retrieval.p50Ms,stressed.retrieval.p50Ms) };
    };
    report.comparison = { fourVsOne: compare(serial.warm,shared.warm),
      fourDuringIngestionVsFour: ingestion ? compare(shared.warm,ingestion.duringIngestion) : null };
    report.correctness = report.lanes.every(lane => lane.passed);
    Object.assign(report, warmVerdict(report.lanes, options));
    checkpoint();
  } catch {
    report.failure = {stage};
  } finally {
    process.off('SIGINT',stopSignal);
    process.off('SIGTERM',stopSignal);
    try {
      if (child) throw new Error('worker_still_running');
      if (data && (started || existsSync(join(data,'postmaster.pid')))) runPg('pg_ctl',['-D',data,'-m','fast','-w','stop']);
      if (data && existsSync(join(data,'postmaster.pid'))) throw new Error('database_still_running');
      if (root) rmSync(root,{recursive:true,force:true});
      report.safeCleanup = true;
    } catch { report.cleanupFailure = true; }
    report.elapsedMs = round(performance.now() - start);
  }
  report.smokeOnly = options.samples < 20;
  report.successfulRun = !!(report.safeCleanup && report.correctness && report.sourceStable && !report.failure &&
    (report.smokeOnly || report.allMeasuredWarmP95Within250ms === true));
  return report;
}

if (process.argv.includes('--help')) {
  console.log('node scripts/desktop/mission-load.mjs [--documents 100|256|1000|10000|100000] [--samples 4|20] [--allow-100k] [--sustained-upload | --continuous-upload] [--max-runtime-ms 60000..1800000]');
} else {
  try {
    const report = await run(parseOptions(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(report,null,2) + '\n');
    if (!report.successfulRun) process.exitCode = 1;
  } catch {
    console.error('Invalid isolated load study options. See --help.');
    process.exitCode = 2;
  }
}
