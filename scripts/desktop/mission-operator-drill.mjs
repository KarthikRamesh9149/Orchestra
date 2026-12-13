// Local manufactured-data drill. The operator command itself is unchanged.
// Never start a VM here or use Docker's default context, credentials or project.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, readdir, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { join, resolve, dirname, relative } from 'node:path';
import { loadavg } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { restoreSource, syntheticGuardSql } from './operator-restore-check.ts';
import { exerciseInterruptedProjection, exerciseProjectionRetry } from './operator-projection-drill.mjs';

const prepare = process.argv[2] === '--prepare';
const preflight = process.argv[2] === '--preflight';
if (process.argv.length !== 3 || !prepare && !preflight && process.argv[2] !== '--run') {
  throw Error('Use --prepare for offline staging, --preflight to render Compose offline, --run for the active mission VM');
}
process.umask(0o077);
const sha = data => createHash('sha256').update(data).digest('hex');
const nonce = randomBytes(10).toString('hex');
const id = 'orchestra-operator-restore-' + nonce;
const { project: source, configDir } = restoreSource(id, nonce);
const pendingTarget = 'orchestra-operator-queue-' + nonce;
const projects = [source, id, pendingTarget];
const base = resolve('artifacts/mission/ten');
const dir = join(base, 'restore-' + nonce);
const scratch = join(dir, 'scratch');
const context = join(scratch, 'context');
const config = resolve(configDir);
const override = join(scratch, 'override.yml');
const pass = join(scratch, 'private-passphrase');
const archive = join(scratch, 'archives');
const image = 'orchestra-mission-' + nonce;
const tags = [image + ':migrations', image + ':app'];
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', COMPOSE_DISABLE_ENV_FILE: '1',
  ORCHESTRA_RECOVERY_COMPOSE_OVERRIDE: override, SELF_HOST_CONFIG_DIR: config, SELF_HOST_WEB_PORT: '0',
  ORCHESTRA_HTTPS_ORIGIN: 'https://localhost:4446', ORCHESTRA_DRILL_NONCE: nonce,
  DOCKER_CONFIG: join(scratch, 'docker'), BUILDKIT_PROGRESS: 'plain', COMPOSE_PARALLEL_LIMIT: '1'
};
const report = { phase: 'preflight', checks: [], completed: false, apiCostUsd: 0, startedAt: new Date().toISOString() };
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
const expect = (condition, reason) => { if (!condition) throw Error(reason); };
const note = line => { report.checks.push(line); console.log(line); };
const phase = name => { report.phase = name; console.log('Starting ' + name); };
const privateWrite = (file, data) => writeFile(file, data, { mode: 0o600, flag: 'wx' });
const script = name => join('scripts/desktop', name);
const own = new Set();
let configCreated = false;
let tagsOwned = false;
let cleanup = false;
const execute = async (name, args, input, timeout = 150_000, allowFailure = false, onLocked) => {
  if (interrupted && !cleanup) throw Error('interrupted');
  return new Promise((accept, reject) => {
    const p = spawn(name, args, { env, stdio: ['pipe', 'pipe', 'pipe'], timeout });
    let out = '', diagnostic = '', size = 0, held, lockError;
    const tick = setInterval(() => { if (interrupted && !cleanup) p.kill(); }, 1000);
    p.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) p.kill();
      else out += chunk;
      if (onLocked && !held && out.trim() === 'projection_locked') {
        held = Promise.resolve().then(onLocked).then(
          () => p.stdin.end('COMMIT;\n'),
          error => { lockError = error; p.stdin.end('ROLLBACK;\n'); }
        );
      }
    });
    // Do not print private paths, deployment configuration, request bodies or
    // raw container output. Surface only known safe diagnostic codes.
    p.stderr.on('data', chunk => {
      for (const m of chunk.toString().matchAll(/DRILL_API [a-z0-9_]{1,90}|error TS\d+|npm error code [A-Z0-9_]+|no space left on device|out of memory|failed to resolve source metadata|COPY failed|TLS handshake timeout|context deadline exceeded|connection refused|service [a-z]+ (?:failed|exited)|error getting credentials|failed to solve|no such file or directory|permission denied|rate limit|no matching manifest/gi)) {
        if (diagnostic.length < 250) diagnostic += ' ' + m[0];
      }
    });
    p.stdin.on('error', () => {});
    p.on('error', () => { clearInterval(tick); reject(Error('command_unavailable')); });
    p.on('close', async code => {
      clearInterval(tick);
      if (onLocked) {
        if (!held) return reject(Error('projection_lock_missing'));
        await held;
        if (lockError) return reject(lockError);
      }
      if (code === 0 && size <= 4 * 1024 * 1024) accept(out.trim());
      else if (allowFailure && code === 1) accept(null);
      else reject(Error('command_exit_' + (code ?? 'signal') + diagnostic));
    });
    if (onLocked) p.stdin.write(input);
    else p.stdin.end(input);
  });
};
const docker = (...args) => execute('docker', args);
const optional = (...args) => execute('docker', args, undefined, 45000, true);
const runNode = (...args) => execute(process.execPath, ['--import', 'tsx', ...args]);
const compose = (project, ...args) => {
  expect(projects.includes(project), 'unknown_project');
  return docker('compose', '-f', 'infra/self-host/v1/compose.yaml', '-f', override, '-p', project, ...args);
};
const sql = (project, query) => compose(project, 'exec', '-T', 'postgres', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'orchestra_migrator', '-d', 'orchestra_shared', '-c', query);

async function stage(copy = true) {
  const targets = [
    'package.json', 'package-lock.json', '.npmrc', 'src', 'prisma/schema.prisma', 'prisma/migrations',
    'scripts/ops/ensure-prisma-client-link.mjs', 'scripts/desktop/tooling-glob', 'scripts/desktop/build-notices.mjs',
    'infra/self-host/v1', 'apps/desktop/assets/orchestra-logo.png', 'apps/beta-web/src',
    ...['package.json', 'package-lock.json', '.npmrc', 'index.html', 'vite.config.ts', 'tsconfig.json',
      'tsconfig.app.json', 'tailwind.config.ts', 'postcss.config.js', 'server.mjs', 'proxy.mjs'].map(name => 'apps/beta-web/' + name)
  ];
  const manifest = {};
  const visit = async path => {
    const info = await lstat(path);
    expect(!info.isSymbolicLink() && !path.startsWith('/') && !path.includes('..'), 'invalid_stage_path');
    if (info.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await visit(join(path, child));
      return;
    }
    expect(info.isFile(), 'unexpected_stage_entry');
    if (path.endsWith('.npmrc')) {
      const npm = await readFile(path, 'utf8');
      expect(/^install-links\s*=\s*(true|false)\s*$/.test(npm), 'only_nonsecret_npm_config_allowed');
    }
    if (!copy) {
      manifest[path] = sha(await readFile(path));
      return;
    }
    const staged = join(context, path);
    await mkdir(dirname(staged), { recursive: true });
    await copyFile(path, staged, constants.COPYFILE_EXCL);
    manifest[path] = sha(await readFile(staged));
  };
  for (const target of targets) await visit(target);
  for (const name of ['mission-operator-drill.mjs', 'operator-restore-manufacture.mjs', 'operator-projection-drill.mjs', 'operator-restore-check.ts',
    'operator-restore-schema.ts', 'operator-restore-fixture.sql', 'operator-restore-readback.sql',
    'operator-restore-probe.mjs', 'verify-operator-restore.ts', 'self-host-recovery.ts', 'recovery-volume.cjs', 'init-self-host.mjs']) {
    manifest[script(name)] = sha(await readFile(script(name)));
  }
  if (!copy) return manifest;
  const json = JSON.stringify(manifest, null, 2) + '\n';
  await privateWrite(join(dir, 'manifest.json'), json);
  report.manifestSha256 = sha(json);
  report.baseCommit = await execute('git', ['rev-parse', 'HEAD']);
  note('Prepared ' + Object.keys(manifest).length + ' input hashes, including a private build copy');
  return manifest;
}

async function setup() {
  const socket = process.env.DOCKER_HOST;
  const home = process.env.COLIMA_HOME;
  expect(home && socket === 'unix://' + join(home, 'default/docker.sock') &&
    resolve(home) !== resolve(env.HOME, '.colima') && await realpath(home) === resolve(home), 'private_mission_runtime_only');
  if (!preflight) {
    expect((await lstat(socket.slice(7))).isSocket(), 'mission_socket_unavailable');
    expect(loadavg()[0] < 10, 'host_load_above_limit');
  }
  const fs = await statfs(base);
  expect(fs.bavail * fs.bsize >= 12 * 1024 ** 3, 'host_disk_below_limit');
  const ctx = 'mission-' + nonce;
  await mkdir(env.DOCKER_CONFIG, { mode: 0o700 });
  const plugins = process.env.DOCKER_CONFIG;
  expect(plugins && resolve(plugins) !== resolve(env.HOME, '.docker'), 'private_docker_config_required');
  await mkdir(join(env.DOCKER_CONFIG, 'cli-plugins'), { mode: 0o700 });
  for (const name of ['docker-compose', 'docker-buildx']) {
    await symlink(await realpath(join(plugins, 'cli-plugins', name)), join(env.DOCKER_CONFIG, 'cli-plugins', name));
  }
  await docker('context', 'create', ctx, '--docker', 'host=' + socket);
  env.DOCKER_CONTEXT = ctx;
  expect(await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}') === socket, 'wrong_socket');
  if (!preflight) expect(await docker('ps', '-q') === '', 'unexpected_active_services');
  await docker('compose', 'version');
  if (!preflight) for (const project of projects) {
    expect(!await docker('ps', '-aq', '--filter', 'name=' + project), 'prior_containers');
    expect(!await docker('volume', 'ls', '-q', '--filter', 'name=' + project), 'prior_volumes');
    expect(!await docker('network', 'ls', '-q', '--filter', 'name=' + project), 'prior_network');
  }
  if (!preflight) for (const tag of tags) expect(!await docker('image', 'ls', '-q', tag), 'prior_image');
  expect(await realpath(dirname(config)) === dirname(config), 'unsafe_configuration_root');
  await execute('git', ['check-ignore', configDir + '/bootstrap-account.json']);
  await runNode(script('init-self-host.mjs'), config, env.ORCHESTRA_HTTPS_ORIGIN, '--synthetic-account');
  configCreated = true;
  expect(((await lstat(config)).mode & 0o777) === 0o700, 'private_permissions');
  await mkdir(archive, { mode: 0o700 });
  await privateWrite(pass, randomBytes(32).toString('hex'));
  // Explicit overrides keep services off external networks. No published port,
  // existing tag, volume, network, TLS profile or default Compose project.
  const services = ['migrate', 'api', 'web', 'worker', 'bootstrap', 'postgres', 'redis'];
  const overrideLines = services.map(service => {
    const tag = ['postgres', 'redis'].includes(service) ? '' : '\n    image: ' + tags[service === 'migrate' ? 0 : 1];
    const noPorts = service === 'web' ? '\n    ports: !reset []' : '';
    return '  ' + service + ':\n    restart: "no"' + tag + noPorts;
  });
  await privateWrite(override, 'services:\n' + overrideLines.join('\n') + '\nnetworks:\n  default:\n    internal: true\n');
  for (const project of projects) {
    const spec = JSON.parse(await compose(project, 'config', '--format', 'json'));
    expect(spec.name === project && spec.networks.default.internal === true &&
      spec.networks.default.name === project + '_default' && !spec.services.web.ports?.length &&
      spec.services.api.image === tags[1] && spec.services.migrate.image === tags[0] &&
      Object.values(spec.volumes).every(v => !v.external && v.name.startsWith(project + '_')), 'unsafe_compose_config');
  }
  const account = JSON.parse(await readFile(join(config, 'bootstrap-account.json'), 'utf8'));
  expect(account.email === 'owner@qualification.invalid', 'expected_synthetic_account');
  return { email: account.email, password: account.password };
}

async function build() {
  const spec = JSON.parse(await compose(source, 'config', '--format', 'json'));
  for (const service of ['postgres', 'redis']) {
    const image = spec.services[service].image;
    expect(/@sha256:[a-f0-9]{64}$/.test(image), 'unversioned_service');
    if (await optional('image', 'inspect', '--format', '{{.Id}}', image) === null) await docker('pull', image);
    report[service] = image;
  }
  tagsOwned = true;
  for (const [index, tag] of tags.entries()) {
    phase(index ? 'runtime image build' : 'migration image build');
    await execute('docker', ['build', '--file', join(context, 'infra/self-host/v1/Dockerfile'),
      ...(index === 0 ? ['--target', 'migrations'] : []), '--tag', tag, context], undefined, 900_000);
    const digest = await docker('image', 'inspect', '--format', '{{.Id}}', tag);
    expect(/^sha256:[a-f0-9]{64}$/.test(digest), 'invalid_image_digest');
    report[index ? 'appImage' : 'migrationImage'] = digest;
    note('Built ' + tag.split(':')[1] + ' ' + digest);
  }
}

const guid = s => typeof s === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(s);
const expectRejected = async args => {
  const result = await execute(process.execPath, ['--import', 'tsx', script('self-host-recovery.ts'), ...args], null, 150_000, true);
  expect(result === null, 'negative_control_was_accepted');
};
const recover = async (operation, project, path) => {
  const result = await runNode(script('self-host-recovery.ts'), operation, project, path, pass);
  expect(result.includes(operation === 'backup' ? 'PASS encrypted backup created' : 'PASS restore written'), 'operator_failure');
};
async function start(project) {
  own.add(project);
  await compose(project, 'up', '--no-build', '--pull', 'never', '-d', '--wait', '--wait-timeout', '120', 'api', 'worker', 'web');
  for (const service of ['api', 'worker', 'web', 'postgres', 'redis']) {
    const metadata = await docker('inspect', '--format',
      '{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}/{{.State.Running}}',
      project + '-' + service + '-1');
    expect(metadata === project + '/' + service + '/true', 'wrong_service_identity');
  }
}
async function drop(project) {
  expect(own.has(project), 'project_not_owned');
  await compose(project, 'down', '--volumes', '--timeout', '15');
  expect(!await docker('volume', 'ls', '-q', '--filter', 'name=' + project), 'leftover_drill_volume');
  own.delete(project);
}
async function whenProcessed(project, version) {
  expect(guid(version), 'invalid_version');
  const until = Date.now() + 100_000;
  while (Date.now() < until) {
    const state = await sql(project, "SELECT status::text FROM document_versions WHERE id='" + version + "'");
    if (state === 'partial') return;
    if (!['pending', 'processing'].includes(state)) throw Error('unexpected_ingestion_status');
    await wait(800);
  }
  throw Error('ingestion_timeout');
}

async function exercise(account) {
  const program = await readFile(script('operator-restore-manufacture.mjs'), 'utf8') + `
    let raw = '';
    for await (const bytes of process.stdin) raw += bytes;
    try { process.stdout.write(JSON.stringify(await manufacture(JSON.parse(raw)))); }
    catch (error) {
      process.stderr.write('DRILL_API ' + drillFailureCode(error));
      process.exitCode = 1;
    }`;
  const api = async (project, operation, args = {}) => JSON.parse(await execute('docker',
    ['exec', '-i', project + '-api-1', 'node', '--input-type=module', '-e', program],
    JSON.stringify({ account, operation, nonce, ...args })));
  phase('source boot and owner bootstrap');
  await start(source);
  await compose(source, '--profile', 'setup', 'run', '--rm', '--no-deps', 'bootstrap');
  expect(await sql(source, syntheticGuardSql) === 't', 'owner_identity');
  const { projectId, userId } = await api(source, 'create');
  expect(guid(projectId) && guid(userId), 'project_identity');
  const title = 'Synthetic shared acceptance';
  phase('real API upload and version replacement');
  const old = await api(source, 'upload', { projectId, title, text: 'Original synthetic instructions. Retain the owner.' });
  await whenProcessed(source, old.documentVersionId);
  const current = await api(source, 'upload', { projectId, title, text: '# Revised export\nRetain the owner and apply manager approval.\n'.repeat(3) });
  await whenProcessed(source, current.documentVersionId);
  expect(guid(old.documentId) && old.documentId === current.documentId &&
    old.documentVersionId !== current.documentVersionId, 'synthetic_history_missing');
  await api(source, 'pause');
  const other = randomUUID();
  await sql(source, `BEGIN;
    INSERT INTO organizations(id,name,slug,updated_at) VALUES ('${other}','Synthetic foreign','foreign-${other}',now());
    INSERT INTO projects(id,org_id,name,slug,status,created_by,updated_at)
       VALUES ('${other}','${other}','Synthetic foreign project','other-${other}','active','${userId}',now());
    COMMIT;`);
  const fixture = await readFile(script('operator-restore-fixture.sql'), 'utf8');
  const readback = await readFile(script('operator-restore-readback.sql'), 'utf8');
  await sql(source, fixture);
  const expected = await sql(source, readback);
  expect(/^PASS accepted=1 superseded=1 proposal=1 receipt=1 sha256=[0-9a-f]{64}$/.test(expected), 'source_decision_history');
  await sql(source, fixture);
  expect(await sql(source, readback) === expected, 'non_idempotent_fixture');
  note(expected);
  phase('operator backup and negative controls');
  const good = join(archive, 'first.orchbk');
  await recover('backup', source, good);
  const encrypted = await readFile(good);
  report.archiveSha256 = sha(encrypted);
  report.encryptedBytes = encrypted.length;
  const incorrect = join(scratch, 'wrong-passphrase');
  const changed = join(archive, 'changed.orchbk');
  await privateWrite(incorrect, randomBytes(32).toString('hex'));
  encrypted[encrypted.length - 1] ^= 1;
  await privateWrite(changed, encrypted);
  await expectRejected(['restore', id, good, incorrect]);
  await expectRejected(['restore', id, changed, pass]);
  expect(!await docker('ps', '-aq', '--filter', 'name=' + id) &&
    !await docker('volume', 'ls', '-q', '--filter', 'name=' + id), 'negative_control_created_resources');
  note('PASS wrong passphrase and altered ciphertext rejected before creating target resources');
  phase('current schema restore and authenticated comparison');
  own.add(id);
  await recover('restore', id, good);
  await expectRejected(['restore', id, good, pass]);
  note('PASS repeat restore into populated volumes rejected');
  await start(id);
  expect(await sql(id, readback) === expected, 'restored_decision_history');
  const summary = await runNode(script('verify-operator-restore.ts'), id, '--index=lexical');
  expect(summary.includes('absent=none') && summary.includes('PASS lexical') &&
    summary.includes('pending backfill=0') && summary.includes('unsupported=0') &&
    summary.includes('denials=2') && summary.includes('decisions=2, receipts=1'), 'incomplete_operator_comparison');
  for (const line of summary.split('\n')) if (/^(PASS |Matched migrations=|Sparse index matched, )/.test(line)) note(line);
  await drop(id);

  phase('operator backup with a real paused BullMQ document upload');
  const text = 'Synthetic job recovery. The reviewed date is 24 November.';
  const pending = await api(source, 'upload', { projectId, title: 'Synthetic deferred job', text });
  expect(guid(pending.documentId) && guid(pending.documentVersionId), 'invalid_pending_ids');
  expect((await api(source, 'pending', pending)).pending, 'source_job_missing');
  const queued = join(archive, 'pending.orchbk');
  await recover('backup', source, queued);
  report.queuedArchiveSha256 = sha(await readFile(queued));
  own.add(pendingTarget);
  await recover('restore', pendingTarget, queued);
  await start(pendingTarget);
  expect(await sql(pendingTarget, readback) === expected, 'pending_restore_decision_history');
  expect(await sql(pendingTarget, "SELECT status FROM document_versions WHERE id='" + pending.documentVersionId + "'") === 'pending',
    'pending_status_not_preserved');
  expect((await api(pendingTarget, 'resume', pending)).resumed, 'job_resume_failed');
  await whenProcessed(pendingTarget, pending.documentVersionId);
  expect((await api(pendingTarget, 'download', { ...pending, projectId, text })).exact, 'pending_file_invalid');
  const jobs = await sql(pendingTarget, `SELECT count(*) FROM job_runs WHERE status='completed'
    AND idempotency_key IN ('parse:${pending.documentVersionId}:1','chunk:${pending.documentVersionId}:1','embed:${pending.documentVersionId}:1')`);
  expect(jobs === '3', 'pending_job_not_completed');
  expect((await api(source, 'pending', pending)).pending, 'source_queue_was_affected');
  note('PASS real pending BullMQ upload restored, completed three document jobs and returned exact authenticated bytes');
  note('PASS independent source queue stayed paused and restored decision receipt matched');

  phase('retained shared decision retries on the disposable restored queue');
  const lockPending = async (key, onLocked) => {
    expect(own.has(pendingTarget) && /^(apply-change|live-doc):[a-f0-9:-]+(:accepted_change_applied)?$/.test(key),
      'invalid_projection_lock');
    // Block just this pending claim until the real worker owns the Redis job.
    // Bounded server and client timeouts also release the lock after a crash.
    await execute('docker', ['exec', '-i', pendingTarget + '-postgres-1', 'psql', '-XqAt',
      '-v', 'ON_ERROR_STOP=1', '-U', 'orchestra_migrator', '-d', 'orchestra_shared'],
    `BEGIN;
      SET LOCAL lock_timeout='4s';
      SET LOCAL idle_in_transaction_session_timeout='20s';
      SELECT 'projection_locked' FROM job_runs WHERE idempotency_key='${key}' AND status='pending' FOR UPDATE;
    `, 25_000, false, onLocked);
  };
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
  report.projectionRetry = await exerciseProjectionRetry({
    target: pendingTarget, nonce, lockPending, note, bullmq: lock.packages['node_modules/bullmq'].version,
    guard: async () => own.has(pendingTarget) && await sql(pendingTarget, syntheticGuardSql) === 't',
    sql: statement => sql(pendingTarget, statement),
    api: (operation, args) => api(pendingTarget, operation, args)
  });
  expect((await api(source, 'pending', pending)).pending && await sql(pendingTarget, readback) === expected,
    'projection_touched_original_fixture');
  note('PASS source queue still paused and original decision receipt unchanged after projection retries');

  phase('interrupted shared decision receipts in a separate disposable project');
  report.interruptedProjection = await exerciseInterruptedProjection({
    target: pendingTarget, nonce, lockPending, note, bullmq: lock.packages['node_modules/bullmq'].version,
    guard: async () => own.has(pendingTarget) && await sql(pendingTarget, syntheticGuardSql) === 't',
    sql: statement => sql(pendingTarget, statement),
    api: (operation, args) => api(pendingTarget, operation, args)
  });
  expect((await api(source, 'pending', pending)).pending && await sql(pendingTarget, readback) === expected,
    'interruption_touched_original_fixture');
  note('PASS source queue still paused and original decision receipt unchanged after both interruptions');
}

async function run() {
  const files = await stage();
  if (!prepare) {
    phase('private mission Docker preflight');
    const account = await setup();
    note('PASS private context and three isolated Compose configurations, zero published ports');
    if (!preflight) {
      await build();
      await exercise(account);
    }
    const live = await stage(false);
    const paths = new Set([...Object.keys(files), ...Object.keys(live)]);
    const drift = [...paths].filter(path => live[path] !== files[path]);
    report.changedAfterCopy = drift;
    if (drift.length) {
      note('DIAGNOSTIC ONLY. ' + drift.length + ' input hashes changed after the build copy');
      process.exitCode = 2;
    }
  }
  report.completed = true;
}

await mkdir(base, { recursive: true });
expect(await realpath(base) === base, 'evidence_root_symlink');
await mkdir(dir, { mode: 0o700 });
await mkdir(scratch, { mode: 0o700 });
console.log('Isolated evidence ' + relative(process.cwd(), dir));
try { await run(); }
catch (error) {
  const message = String(error?.message ?? '');
  report.error = /^[a-z_]+$/.test(message) || /^command_exit_/.test(message) ? message : 'local_prerequisite_failed';
  console.error('Drill stopped in ' + report.phase + ' (' + report.error + ')');
  process.exitCode = 1;
} finally {
  cleanup = true;
  const failures = [];
  for (const project of [...own].reverse()) {
    try { await drop(project); } catch { failures.push('drill project'); }
  }
  if (tagsOwned) for (const tag of tags) {
    try {
      if (await docker('image', 'ls', '-q', tag)) await docker('image', 'rm', tag);
    } catch { failures.push('drill image tag'); }
  }
  if (configCreated) {
    try { await rm(config, { recursive: true }); } catch { failures.push('new configuration'); }
  }
  try { await rm(scratch, { recursive: true }); } catch { failures.push('scratch directory'); }
  report.cleanupFailures = failures;
  if (failures.length) { console.error('Cleanup incomplete ' + failures.join(', ')); process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  report.prepareOnly = prepare || preflight;
  await privateWrite(join(dir, 'result.json'), JSON.stringify(report, null, 2) + '\n');
}
