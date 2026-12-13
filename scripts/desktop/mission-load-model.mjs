// Version 1. The packaged scale workload and its acceptance rules are unchanged.
import { summarize, buildScaleFixture, fixtureId } from './benchmark-scale-native.mjs';

export const MiB = 1024 ** 2;
export const GiB = 1024 ** 3;
export const targetMs = 250;
export const uploadCards = 3000;
export const lanes = ['serial', 'shared', 'ingestion'];
// One stable in-process Fastify client per manager. The signed ask route
// limits each client to 60 requests/minute, including cold reads and checks.
export const continuousClients = Object.freeze(['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4']);
export const continuousLimits = Object.freeze({ maxReadsPerClient: 50, maxReaderMs: 120_000 });
export const repoRoot = new URL('../../', import.meta.url);
export const round = n => Math.round(n * 100) / 100;
export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export function parseOptions(args) {
  const flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (flags.has(key)) throw new Error('duplicate_option');
    if (['--allow-100k','--sustained-upload','--continuous-upload'].includes(key)) { flags.set(key, true); continue; }
    if (!['--documents', '--samples', '--max-runtime-ms'].includes(key) || !/^[1-9]\d{0,7}$/.test(args[i+1] ?? ''))
      throw new Error('invalid_option');
    flags.set(key, Number(args[++i]));
  }
  const documents = flags.get('--documents') ?? 100;
  const samples = flags.get('--samples') ?? 4;
  const maxRuntimeMs = flags.get('--max-runtime-ms') ?? 900_000;
  if (![100, 256, 1000, 10000, 100000].includes(documents) || flags.has('--allow-100k') !== (documents === 100000) ||
      ![4, 20].includes(samples) || maxRuntimeMs < 60_000 || maxRuntimeMs > 1_800_000) throw new Error('invalid_scale');
  const sustained = flags.has('--sustained-upload');
  const continuous = flags.has('--continuous-upload');
  if (sustained && continuous) throw new Error('conflicting_upload_modes');
  if ((sustained || continuous) && (samples !== 20 || ![1000,10000].includes(documents))) throw new Error('invalid_sustained_scale');
  const chunksPerControl = documents === 1000 ? 10 : 4;
  const chunksPerExtra = documents === 100000 ? 1 : chunksPerControl;
  return { ...(sustained ? { sustainedUpload: true } : {}), ...(continuous ? { continuousUpload: true } : {}),
    documents, samples, chunksPerControl, chunksPerExtra, maxRuntimeMs,
    chunks: 100 * chunksPerControl + (documents - 100) * chunksPerExtra,
    lanes: documents === 100000 ? lanes.slice(0, 2) : [...lanes],
    diskCapBytes: (documents === 100000 ? 5 : documents === 10000 ? 3 : 2) * GiB,
    minimumFreeBytes: 6 * GiB };
}

export function workloadName(options) {
  if (options.continuousUpload) return 'offline-shared-continuous-v1';
  return options.sustainedUpload ? 'offline-shared-sustained-v2' : 'offline-shared-operations-v1';
}

// Only materialize the varied, adversarial control set. Everything else is
// generated in bounded transactions on the disposable server.
export function controls(options, projectId, ownerId) {
  if (!uuid(projectId) || !uuid(ownerId)) throw new Error('invalid_fixture_id');
  const fixture = buildScaleFixture({documents: 100, chunksPerDocument: options.chunksPerControl},
    projectId, ownerId, fixtureId('load-v1-foreign-project'));
  const visible = new Set(fixture.chunks.filter(row => row.allowed).flatMap(row => [row.versionid, row.documentid]));
  fixture.deniedIds = [fixture.foreignProjectId, ...fixture.chunks.filter(row => !row.allowed)
    .flatMap(row => [row.id, row.sectionid, row.versionid, row.documentid]).filter(id => !visible.has(id))];
  return fixture;
}

export function leaks(body, fixture) {
  return /__lineage|TENANT_SEALED_ORCHID|FOREIGN_OWNER_IRON|ARCHIVED_OWNER_ZED|ARCHIVED_NIMBUS_999|STALE_PARSE_RETENTION_918|OBSOLETE_RETENTION_743/i.test(body)
    || fixture.deniedIds.some(id => body.includes(id));
}

export function* batches(options) {
  const size = Math.min(256, Math.floor(512 / options.chunksPerExtra));
  for (let start = 100; start < options.documents; start += size) {
    yield { start, end: Math.min(start + size, options.documents), per: options.chunksPerExtra };
  }
}

export function extraSql({ start, end, per }, projectId, ownerId) {
  if (!uuid(projectId) || !uuid(ownerId) || ![start,end,per].every(Number.isSafeInteger) ||
      start < 100 || start >= end || end > 100000 || ![1,4,10].includes(per) || end - start > 256 ||
      (end - start) * per > 512) throw new Error('invalid_batch');
  return [
    'BEGIN;',
    // Stable IDs make ties in rank and recency repeatable across clusters.
    'CREATE TEMP TABLE inputs ON COMMIT DROP AS SELECT n,',
    "  ('f33df001-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid doc,",
    "  ('f33df002-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid ver,",
    "  timestamp with time zone '2022-01-01 00:00:00+00' + n * interval '1 second' stamp",
    '  FROM generate_series(' + start + ',' + (end - 1) + ') n;',
    'CREATE TEMP TABLE passages ON COMMIT DROP AS SELECT i.*, k,',
    "  ('f33df003-0000-4000-8000-'||lpad((n*10+k)::text,12,'0'))::uuid section,",
    "  ('f33df004-0000-4000-8000-'||lpad((n*10+k)::text,12,'0'))::uuid chunk,",
    "  format('Warehouse %s roster %s. Scheduled inspections require %s signed receipts. Shift %s reconciles inventory variances and reports damaged pallets before dispatch.',",
    '   n % 1024, n, 2 + (n + k) % 53, k) body FROM inputs i CROSS JOIN generate_series(0,' + (per-1) + ') k;',
    'INSERT INTO documents(id,project_id,kind,title,current_version_id,uploaded_by,visibility,created_at,updated_at)',
    " SELECT doc,'" + projectId + "','reference','Inventory memo '||n,ver,'" + ownerId + "','internal',stamp,stamp FROM inputs;",
    'INSERT INTO document_versions(id,document_id,project_id,file_key,checksum_sha256,mime_type,file_size,status,parse_revision,source_label,uploaded_by,created_at,processed_at)',
    " SELECT ver,doc,'" + projectId + "','load-v1/'||ver,encode(sha256(convert_to(string_agg(body,E'\\n' ORDER BY k),'UTF8')),'hex'),",
    " 'text/plain',sum(octet_length(body)),'partial',2,'Synthetic load fixture','" + ownerId + "',stamp,stamp FROM passages GROUP BY doc,ver,stamp;",
    'INSERT INTO document_sections(id,document_version_id,project_id,parse_revision,section_key,heading_path,anchor_id,normalized_text,order_index,created_at)',
    " SELECT section,ver,'" + projectId + "',2,'stock-'||k,ARRAY['Inventory'],'stock-'||k,body,k,stamp FROM passages;",
    'INSERT INTO document_chunks(id,document_version_id,project_id,section_id,parse_revision,chunk_index,content,lexical_content,token_count,created_at)',
    " SELECT chunk,ver,'" + projectId + "',section,2,k,body,body,ceil(length(body)/4.0),stamp FROM passages;",
    'COMMIT;'
  ].join('\n');
}

// Same prompt sequence and total request count per lane. Rotate which of the
// four actors gets a particular question. The single actor uses identical grants.
export function workload(lane, samples) {
  if (!lanes.includes(lane) || ![4,20].includes(samples)) throw new Error('invalid_workload');
  const prompts = [0, 1, 2, 5];
  const width = lane === 'serial' ? 1 : 4;
  return Array.from({length: samples / width}, (_, wave) => Array.from({length: width}, (_, slot) =>
    ({ actor: (wave + slot) % width, prompt: prompts[(wave * width + slot) % prompts.length] })));
}

// No wave barrier. Each actor repeats its original four-prompt rotation as
// soon as its last response arrives. The work never waits for a sample count.
export async function runContinuousReaders(work, read, now = () => performance.now()) {
  const rotation = workload('shared', 20).slice(0, 4);
  const samples = [];
  const startedMs = now();
  let open = true, stoppedBy = null;
  function stop(reason) {
    open = false;
    stoppedBy ??= reason;
  }
  async function reader(actor) {
    for (let wave = 0; open; wave++) {
      if (wave >= continuousLimits.maxReadsPerClient) return stop('request_budget');
      if (now() - startedMs >= continuousLimits.maxReaderMs) return stop('duration_budget');
      const { prompt } = rotation[wave % rotation.length].find(entry => entry.actor === actor);
      const index = samples.length;
      samples.push(null); // Preserve issuance order when responses race.
      const record = await read(actor, prompt, wave);
      samples[index] = record;
      if (record.sample.status !== 200) stop(record.sample.status === 429 ? 'rate_limit' : 'request_failed');
    }
  }
  const readers = continuousClients.map((_, actor) => reader(actor).catch(error => { open = false; throw error; }));
  const driver = (async () => {
    try { return await work(); }
    finally { open = false; }
  })();
  // Let the outstanding requests settle even when an upload or a reader fails.
  const outcomes = await Promise.allSettled([driver, ...readers]);
  const failure = outcomes.find(item => item.status === 'rejected');
  if (failure) throw failure.reason;
  return { result: outcomes[0].value, samples, stoppedBy };
}

export function distribution(records) {
  const successful = records.filter(item => item.passed);
  const status = key => summarize(records.map(item => item[key]).filter(Number.isFinite));
  const retrieval = status('retrievalMs');
  const total = status('totalMs');
  const complete = successful.length === records.length && retrieval.samples === records.length && total.samples === records.length;
  return { attempts: records.length, successes: successful.length, complete, retrieval, total,
    retrievalP95Within250ms: complete && retrieval.p95Ms !== null ? retrieval.p95Ms <= targetMs : null };
}

export function summarizeLane(rows, ingestion) {
  const windows = ingestion?.windows ?? (ingestion ? [ingestion] : []);
  const overlap = rows.filter(row => windows.some(w => row.startedMs < w.endedMs && row.endedMs > w.startedMs));
  return { warm: distribution(rows), ...(ingestion ? { duringIngestion: distribution(overlap) } : {}) };
}

export function summarizeContinuous(rows, windows, publication, stoppedBy) {
  function interval(window) {
    const matches = rows.filter(row => row.startedMs < window.endedMs && row.endedMs > window.startedMs);
    const attemptsByReader = continuousClients.map((_, actor) => matches.filter(row => row.actor === actor).length);
    const stats = distribution(matches);
    const complete = attemptsByReader.every(n => n > 0) && stats.retrievalP95Within250ms !== null;
    return { ...stats, attemptsByReader, complete,
      retrievalP95Within250ms: complete ? stats.retrievalP95Within250ms : null };
  }
  const byUpload = windows.map((window, index) => ({ upload: index + 1, ...interval(window),
    acceptedToVerifiedPeerMs: publication.verifiedPeerMs === null ? null : round(publication.verifiedPeerMs - window.acceptedMs) }));
  const duringPublication = interval(publication.drain);
  return { ...continuousLimits, stoppedBy, byUpload, duringPublication,
    complete: stoppedBy === null && byUpload.length === 3 && byUpload.every(item => item.complete) && duringPublication.complete };
}

export function warmVerdict(measuredLanes, options) {
  const relevant = measuredLanes.flatMap(lane => lane.duringIngestion ? [lane.warm, lane.duringIngestion] : [lane.warm]);
  const coverage = options.continuousUpload && measuredLanes.find(lane => lane.phase === 'ingestion')?.continuous;
  if (coverage) relevant.push(...coverage.byUpload, coverage.duringPublication);
  const completeWarmP95 = (!options.continuousUpload || coverage?.complete === true) &&
    relevant.every(sample => sample.retrievalP95Within250ms !== null);
  return { completeWarmP95,
    allMeasuredWarmP95Within250ms: completeWarmP95 ? relevant.every(sample => sample.retrievalP95Within250ms) : null,
    measuredWarmTargetMiss: relevant.some(sample => sample.retrievalP95Within250ms === false) };
}

// A temporary PostgreSQL relation can disappear between directory listing
// and stat. A partial du total is never a successful measurement. Only retry
// that specific race once, after rechecking space and the overall deadline.
export function measureAllocation(path, scan, recheck) {
  const bytes = output => {
    const fields = /^(\d+)[ \t]+([^\n]+)\n?$/.exec(output);
    const value = Number(fields?.[1]) * 1024;
    if (!fields || fields[2] !== path || !Number.isSafeInteger(value) || value < 0) throw new Error('disk_measurement');
    return value;
  };
  try {
    return bytes(scan(path));
  } catch (error) {
    const prefix = 'du: ' + path + '/pg/base/';
    const diagnostics = typeof error?.stderr === 'string' ? error.stderr.trimEnd().split('\n') : [];
    if (error?.status !== 1 || error.signal || !/^\/private\/tmp\/orch-load-[A-Za-z0-9]{6}$/.test(path) ||
        !diagnostics.length || !diagnostics.every(line => line.startsWith(prefix) &&
          /^\d+\/t\d+_\d+(?:_(?:fsm|vm|init))?(?:\.\d+)?: No such file or directory$/.test(line.slice(prefix.length)))) {
      throw error;
    }
    // A partial total above the cap must fail even if a later scan is smaller.
    recheck(error.stdout ? bytes(error.stdout) : 0);
    return bytes(scan(path));
  }
}

export function verifySpace(options, freeBytes, usedBytes, initial = false) {
  if (![freeBytes, usedBytes].every(value => Number.isSafeInteger(value) && value >= 0) ||
      freeBytes < options.minimumFreeBytes + (initial ? options.diskCapBytes : 0) ||
      usedBytes > options.diskCapBytes) throw new Error('disk_guard');
}
