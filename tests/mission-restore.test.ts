import { compareHistory, compareSparse, compactMigration, sparseSql, verifyCompactBackfill } from '../scripts/desktop/operator-restore-schema.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fingerprintNames, restoreOptions, restoreSource, verifySnapshots, type RestoreSnapshot } from '../scripts/desktop/operator-restore-check.js';

const target = 'orchestra-operator-restore-demo';
function fixture(vectors = [2]): RestoreSnapshot {
  const files = vectors.map((vectors, index) => ({
    id: randomUUID(), document_id: randomUUID(), project_id: randomUUID(), file_key: 'sources/' + index,
    checksum_sha256: 'f'.repeat(64), file_size: 14, parse_revision: 2, status: vectors === 2 ? 'ready' : 'partial',
    chunks: 2, vectors, valid_index: true, completed_jobs: 3, accessible: true, is_current: true
  }));
  return { synthetic: true, owner: randomUUID(), active_documents: files.length, forbidden_projects: [randomUUID()],
    fingerprints: Object.fromEntries(fingerprintNames.map(name => [name, { hash: 'a'.repeat(64), n: files.length }])), files };
}

describe('strict operator recovery', () => {
  it('limits isolated reruns to a matching source, config and destination', () => {
    const nonce = '76ae50120caba15137e9';
    const target = 'orchestra-operator-restore-' + nonce;
    expect(restoreSource(target)).toMatchObject({ project: 'orchestra-shared-v1' });
    expect(restoreSource(target, nonce)).toEqual({ project: 'orchestra-operator-source-' + nonce,
      configDir: '.desktop/self-host-v1-qualification/drill-' + nonce });
    for (const bad of ['', '../other', '0'.repeat(20), 'orchestra-shared-v1']) {
      expect(() => restoreSource(target, bad)).toThrow();
    }
  });

  it('requires fully embedded evidence by default and explicit alternatives', () => {
    expect(restoreOptions([target])).toEqual({ target, mode: 'embedded' });
    for (const mode of ['embedded', 'lexical', 'partial']) expect(restoreOptions([target, '--index=' + mode]).mode).toBe(mode);
    for (const args of [[], ['orchestra-shared-v1'], [target, '--index=auto'], [target, '--index=lexical', '--index=partial']]) {
      expect(() => restoreOptions(args)).toThrow();
    }
  });

  it.each([
    ['embedded', [2, 2]], ['lexical', [0, 0]], ['partial', [1]], ['partial', [0, 2]]
  ] as const)('requires exact %s coverage for %j', (expected, coverage) => {
    const data = fixture([...coverage]);
    for (const mode of ['embedded', 'lexical', 'partial'] as const) {
      const run = () => verifySnapshots(data, structuredClone(data), mode);
      if (mode === expected) expect(run().documents).toBe(coverage.length);
      else expect(run).toThrow(/Expected/);
    }
  });

  it('accepts only exact, receipt-backed lexical imports without any current ingestion jobs', () => {
    const data = fixture([0]);
    const file = data.files[0]!;
    file.file_key = ['transfers', file.project_id, randomUUID(), file.checksum_sha256].join('/');
    Object.assign(file, { completed_jobs: 0, present_jobs: 0, verified_import: true });
    expect(verifySnapshots(data, structuredClone(data), 'lexical')).toMatchObject({ completedJobs: 0, imports: 1 });
    expect(() => verifySnapshots(data, data, 'embedded')).toThrow(/observed lexical/);
    for (const change of [
      { verified_import: false }, { verified_import: undefined }, { file_key: 'sources/old' },
      { file_key: file.file_key.replace(file.project_id, randomUUID()) }, { file_key: file.file_key + 'a' },
      { present_jobs: 1 }, { completed_jobs: 2 }, { vectors: 1 }, { status: 'ready' }, { valid_index: false }
    ]) {
      const invalid = structuredClone(data);
      Object.assign(invalid.files[0], change);
      expect(() => verifySnapshots(invalid, invalid, 'lexical')).toThrow();
    }
    const altered = structuredClone(data);
    altered.fingerprints.project_transfer_imports.hash = 'b'.repeat(64);
    expect(() => verifySnapshots(data, altered, 'lexical')).toThrow(/project_transfer_imports/);
  });

  it('does not substitute a historical ready version for the current lexical revision', () => {
    const data = fixture([2, 0]);
    data.files[0].document_id = data.files[1].document_id;
    data.files[0].is_current = false;
    data.active_documents = 1;
    expect(() => verifySnapshots(data, data, 'embedded')).toThrow(/observed lexical/);
    expect(verifySnapshots(data, data, 'lexical').snapshot.files).toHaveLength(2);
    data.files[1].is_current = false;
    expect(() => verifySnapshots(data, data, 'lexical')).toThrow(/misbound/);
  });

  it.each([
    { status: 'failed' }, { status: 'pending' }, { status: 'partial' }, { completed_jobs: 2 },
    { valid_index: false }, { chunks: 0 }, { vectors: 1 }, { vectors: 3 }, { file_size: 0 },
    { accessible: false }, { checksum_sha256: 'invalid' }, { parse_revision: 0 }
  ])('rejects matching snapshots with invalid current evidence %j', change => {
    const data = fixture();
    Object.assign(data.files[0], change);
    expect(() => verifySnapshots(data, data, 'embedded')).toThrow();
  });

  it('rejects missing fingerprints and inconsistent or unauthorised targets', () => {
    const data = fixture(Array(11).fill(2));
    expect(verifySnapshots(data, data, 'embedded').documents).toBe(11);
    const restored = structuredClone(data);
    restored.files[10].checksum_sha256 = '1'.repeat(64);
    expect(() => verifySnapshots(data, restored, 'embedded')).toThrow(/metadata/);
    expect(() => verifySnapshots(data, { ...data, synthetic: false }, 'embedded')).toThrow(/synthetic/);
    expect(() => verifySnapshots(data, { ...data, owner: randomUUID() }, 'embedded')).toThrow(/metadata/);
    delete data.fingerprints.decision_records;
    expect(() => verifySnapshots(data, data, 'embedded')).toThrow(/decision_records/);
  });
});

describe('restore migration identity', () => {
  const migrations = [
    { name: 'initial', checksum: 'a'.repeat(64) },
    { name: '20261213010000_sparse_chunks', checksum: 'b'.repeat(64) },
    { name: compactMigration, checksum: 'c'.repeat(64) }
  ];
  const current = { history: migrations, unfinished: 0, index: true, terms: true, frequencyColumn: 'jsonb' };
  const previous = { history: migrations.slice(0, 1), unfinished: 0, index: false, terms: false, frequencyColumn: null };

  it('reports exact missing migrations for an unmodified legacy prefix', () => {
    expect(compareHistory(previous, previous, migrations)).toEqual({
      sparse: false, compact: false, applied: 1, missing: [migrations[1].name, migrations[2].name]
    });
    const normalised = { ...current, history: migrations.slice(0, 2), frequencyColumn: null };
    expect(compareHistory(normalised, normalised, migrations)).toEqual({
      sparse: true, compact: false, applied: 2, missing: [compactMigration]
    });
    expect(compareHistory(current, current, migrations)).toEqual({ sparse: true, compact: true, applied: 3, missing: [] });
  });

  it('rejects gaps, unfinished migrations, schema contradictions and incorrect file checksums', () => {
    for (const invalid of [
      { ...current, history: [migrations[0], migrations[2]] }, { ...current, unfinished: 1 },
      { ...current, frequencyColumn: null }, { ...current, frequencyColumn: 'text' },
      { ...current, history: migrations.slice(0, 2) },
      { ...current, terms: false }, { ...previous, index: true },
      { ...previous, history: [{ ...migrations[0], checksum: migrations[2].checksum }] }
    ]) expect(() => compareHistory(invalid, invalid, migrations)).toThrow();
    expect(() => compareHistory(previous, current, migrations)).toThrow();
  });
});

describe('sparse restore compatibility', () => {
  const legacy = { format: 1, indexed: 3, pending: 0, unsupported: 0, invalid: 0,
    hash: '1'.repeat(64), currentHash: 'a'.repeat(64) };
  const compact = { ...legacy, format: 2, hash: '2'.repeat(64) };

  it('never qualifies a mixed-format pair or selects an unrecognised schema', () => {
    expect(sparseSql(1)).not.toContain('i.frequencies');
    expect(sparseSql(2)).toContain('i.frequencies');
    expect(() => sparseSql(3 as 2)).toThrow();
    expect(() => compareSparse(legacy, compact, 3, 1)).toThrow();
    expect(() => compareSparse(legacy, legacy, 3, 2)).toThrow();
    expect(() => compareSparse(compact, compact, 2, 2)).toThrow();
    expect(() => compareSparse(compact, { ...compact, hash: legacy.hash }, 3, 2)).toThrow();
    expect(compareSparse(compact, compact, 3, 2)).toEqual(compact);
  });

  it('requires exact current frequencies after a verified upgrade and completed backfill', () => {
    expect(() => verifyCompactBackfill(legacy, compact, 3)).not.toThrow();
    for (const failure of [
      { currentHash: '0'.repeat(64) }, { indexed: 2 }, { invalid: 1 }, { format: 1 },
      { pending: 1 }, { unsupported: 1 }
    ]) expect(() => verifyCompactBackfill(legacy, { ...compact, ...failure }, 3)).toThrow();
    expect(() => verifyCompactBackfill(compact, compact, 3)).toThrow();
  });
});
