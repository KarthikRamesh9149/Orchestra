/** Synthetic-only acceptance for the operator recovery command. */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { historySql, sparseSql, expectedHistory, compareHistory, compareSparse } from './operator-restore-schema.js';
import { ownerEmail, restoreOptions, restoreSource, restoreSnapshotSql, syntheticGuardSql, verifySnapshots } from './operator-restore-check.js';

const { target, mode } = restoreOptions(process.argv.slice(2));
const { project: source, configDir } = restoreSource(target, process.env.ORCHESTRA_DRILL_NONCE);

async function docker(args: string[], input?: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on('data', (buffer: Buffer) => {
      bytes += buffer.length;
      if (bytes > 24 * 1024 * 1024) child.kill();
      else chunks.push(buffer);
    });
    child.stderr.resume();
    child.stdin.on('error', () => reject(Error('Restore input failed')));
    child.on('error', () => reject(Error('Docker unavailable')));
    child.on('close', code => code === 0 && bytes <= 24 * 1024 * 1024
      ? resolve(Buffer.concat(chunks).toString('utf8').trim())
      : reject(Error('Synthetic restore command failed')));
    child.stdin.end(input);
  });
}

const sql = (project: string, query: string) => docker(['exec', project + '-postgres-1',
  'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'orchestra_migrator', '-d', 'orchestra_shared', '-c', query]);

function parse(raw: string) {
  try { return JSON.parse(raw); }
  catch { throw Error('Invalid synthetic verification input'); }
}

const context = parse(await docker(['context', 'inspect']));
if (process.env.DOCKER_HOST || !context[0]?.Endpoints?.docker?.Host?.startsWith('unix://')) {
  throw Error('Use an explicit local Unix-socket Docker context');
}
for (const project of [source, target]) {
  for (const service of ['postgres', 'api']) {
    const identity = await docker(['inspect', '--format',
      '{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}',
      project + '-' + service + '-1']);
    if (identity !== project + '/' + service) throw Error('Unexpected Compose stack');
  }
  if (await sql(project, syntheticGuardSql) !== 't') throw Error('Synthetic fixture required on both stacks');
}
const both = async (query: string) => Promise.all([source, target].map(async project => parse(await sql(project, query))));
const [sourceHistory, targetHistory] = await both(historySql);
const schema = compareHistory(sourceHistory, targetHistory, await expectedHistory());
console.log(`Matched migrations=${schema.applied}, absent=${schema.missing.join(',') || 'none'}`);
const [before, after] = await both(restoreSnapshotSql);
const { snapshot, documents, vectors, chunks, completedJobs, imports } = verifySnapshots(before, after, mode);
let current = !schema.missing.length;
if (schema.sparse) {
  const format = schema.compact ? 2 : 1;
  const [original, restored] = await both(sparseSql(format));
  const index = compareSparse(original, restored, chunks, format);
  console.log(`Sparse index matched, format=${format}, indexed=${index.indexed}, pending backfill=${index.pending}, unsupported=${index.unsupported}`);
  current &&= index.indexed === chunks;
} else console.log('Sparse index absent from this historical schema');
const { email, password } = parse(await readFile(configDir + '/bootstrap-account.json', 'utf8'));
if (email !== ownerEmail || typeof password !== 'string' || !password) throw Error('Synthetic owner required');
const program = await readFile(new URL('./operator-restore-probe.mjs', import.meta.url), 'utf8') + `
  try {
    const { PrivateLocalStorageDriver } = await import('./dist/src/lib/storage/private-local.js');
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
    const result = await probeRestore(JSON.parse(text), new PrivateLocalStorageDriver('/var/lib/orchestra/files'));
    process.stdout.write(JSON.stringify(result));
  } catch { process.exitCode = 1; }
`;
const input = JSON.stringify({ account: { email, password }, files: snapshot.files,
  owner: snapshot.owner, forbidden_projects: snapshot.forbidden_projects });
for (const project of [source, target]) {
  const label = project === source ? 'source' : 'restored';
  const result = parse(await docker(['exec', '-i', project + '-api-1', 'node', '--input-type=module', '-e', program], input)
    .catch(() => { throw Error(`Failed ${label} storage, identity, permission or file probe`); }));
  const authorised = snapshot.files.filter(file => file.is_current && file.accessible).length;
  if (result.objects !== snapshot.files.length || result.downloads !== authorised ||
      result.denied !== 1 + documents - authorised + snapshot.forbidden_projects.length) throw Error('Incomplete restore probe');
  console.log(`PASS ${label} private objects=${result.objects}, authenticated downloads=${result.downloads}, denials=${result.denied}, logout`);
}
console.log(`PASS ${mode} current documents=${documents}, vectors=${vectors}/${chunks}, completed jobs=${completedJobs}, verified imports=${imports}`);
console.log(`PASS matched fingerprints=${Object.keys(snapshot.fingerprints).length}, decisions=${snapshot.fingerprints.decision_records.n}, receipts=${snapshot.fingerprints.decision_receipts.n}`);

if (!current) {
  console.warn('DIAGNOSTIC ONLY. Current migrations and complete sparse indexing are required for qualification.');
  process.exitCode = 2;
}
