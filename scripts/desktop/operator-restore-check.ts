import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { transferIndexSql } from '../../src/desktop/project-transfer-index.js';

export const ownerEmail = 'owner@qualification.invalid';
export type IndexMode = 'embedded' | 'lexical' | 'partial';

export function restoreSource(target: string, nonce?: string) {
  const root = '.desktop/self-host-v1-qualification';
  if (nonce === undefined) return { project: 'orchestra-shared-v1', configDir: root };
  if (!/^[a-f0-9]{20}$/.test(nonce) || target !== 'orchestra-operator-restore-' + nonce) {
    throw Error('Isolated source and destination must share the same synthetic identifier');
  }
  return { project: 'orchestra-operator-source-' + nonce, configDir: root + '/drill-' + nonce };
}

export function restoreOptions([target, flag = '--index=embedded', ...rest]: string[]) {
  if (!/^orchestra-operator-restore-[a-z0-9][a-z0-9-]*$/.test(target ?? '')) {
    throw Error('Explicit synthetic restore project required');
  }
  if (rest.length || !['--index=embedded', '--index=lexical', '--index=partial'].includes(flag)) {
    throw Error('Specify a single --index=embedded, --index=lexical or --index=partial');
  }
  return { target, mode: flag.slice('--index='.length) as IndexMode };
}

// Run before exporting any metadata from either database. Require the designated
// owner and a closed synthetic namespace, including the login lookup column.
export const syntheticGuardSql = `SELECT count(*) FILTER (WHERE normalized_email='${ownerEmail}'
    AND email=normalized_email AND is_active AND global_role='owner') = 1
  AND bool_and(email ~ '^[a-zA-Z0-9._+-]+@qualification[.]invalid$'
    AND normalized_email=lower(email)) FROM public.users`;

const jobTypes = "('parse_document','chunk_document','embed_document_chunks')";
const relations: Record<string, string> = {
  users: '(SELECT id, org_id, email, normalized_email, global_role, workspace_role_default, is_active FROM public.users)',
  projects: 'public.projects',
  organization_memberships: 'public.organization_memberships',
  project_members: 'public.project_members',
  documents: 'public.documents',
  document_versions: 'public.document_versions',
  document_sections: 'public.document_sections',
  document_chunks: 'public.document_chunks',
  job_runs: `(SELECT * FROM public.job_runs WHERE job_type IN ${jobTypes})`,
  project_transfer_imports: `(SELECT * FROM public.audit_events WHERE event_type='desktop.project_transfer.imported')`,
  artifact_versions: 'public.artifact_versions',
  brain_nodes: 'public.brain_nodes',
  brain_edges: 'public.brain_edges',
  brain_section_links: 'public.brain_section_links',
  spec_change_proposals: 'public.spec_change_proposals',
  spec_change_links: 'public.spec_change_links',
  decision_records: 'public.decision_records',
  decision_receipts: 'public.decision_receipts',
  live_doc_section_revisions: 'public.live_doc_section_revisions',
  live_doc_section_drafts: 'public.live_doc_section_drafts',
  live_doc_comments: 'public.live_doc_comments',
  project_live_doc_sources: 'public.project_live_doc_sources',
  project_context_entries: 'public.project_context_entries',
  project_drive_files: 'public.project_drive_files',
  project_drive_sync_roots: 'public.project_drive_sync_roots',
  project_notion_resources: 'public.project_notion_resources'
};

// Only compile-time relation names enter the SQL. Order and hash fixed-size row
// digests inside PostgreSQL so text, vectors and decision bodies stay in the DB.
export const fingerprintNames = Object.keys(relations);
const fingerprints = Object.entries(relations).map(([name, relation]) => `
  SELECT '${name}' AS name, count(*) AS n,
    encode(sha256(convert_to(coalesce(string_agg(
      encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'),'' ORDER BY t.id),''),'UTF8')),'hex') AS hash
  FROM ${relation} t`).join('\nUNION ALL\n');

export const restoreSnapshotSql = `
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL search_path = pg_catalog, public, extensions;
WITH actor AS (
  SELECT id FROM public.users WHERE normalized_email = '${ownerEmail}' AND is_active
), accessible AS (
  SELECT p.id FROM projects p
  JOIN organization_memberships om ON om.organization_id=p.org_id AND om.is_active
  JOIN actor a ON a.id=om.user_id
  JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=a.id AND pm.is_active
), fingerprints AS (${fingerprints}
), versions AS (
  SELECT v.id, v.document_id, v.project_id, v.file_key, v.checksum_sha256, v.file_size,
    v.status, v.parse_revision,
    (d.id IS NOT NULL AND d.archived_at IS NULL AND d.current_version_id=v.id) AS is_current,
    (ap.id IS NOT NULL) AS accessible,
    c.chunks, c.vectors, c.valid_index, j.completed_jobs, j.present_jobs,
    (v.file_key LIKE 'transfers/%' AND j.present_jobs=0 AND
      NOT EXISTS (SELECT 1 FROM public.job_runs jr WHERE jr.job_type IN ${jobTypes}
        AND jr.payload_json @> jsonb_build_object('documentVersionId',v.id,'parseRevision',v.parse_revision))
      AND (SELECT count(*)=1 FROM public.audit_events e
        JOIN public.projects dest ON dest.id=e.project_id AND dest.org_id=e.org_id
        WHERE e.project_id=v.project_id AND e.entity_type='project' AND e.entity_id=v.project_id::text
          AND e.event_type='desktop.project_transfer.imported' AND e.actor_user_id IS NOT NULL
          AND e.payload_json @> '{"historicalTruthAcknowledged":true,"indexReceipt":{"version":1,"mode":"lexical"}}'
          AND e.payload_json->>'digest' ~ '^[a-f0-9]{64}$'
          AND jsonb_typeof(e.payload_json->'source')='object'
          AND jsonb_typeof(e.payload_json->'identityMap')='object'
          AND e.payload_json#>>'{indexReceipt,attempt}' ~ '^[a-f0-9-]{36}$'
          AND v.file_key='transfers/'||v.project_id||'/'||(e.payload_json#>>'{indexReceipt,attempt}')||'/'||v.checksum_sha256
          AND e.payload_json->'indexReceipt'->'versions'->>v.id::text =
            encode(sha256(convert_to(c.index_digest||':'||(e.payload_json->>'digest'),'UTF8')),'hex'))
    ) AS verified_import
  FROM document_versions v
  JOIN documents d ON d.id=v.document_id AND d.project_id=v.project_id
  LEFT JOIN accessible ap ON ap.id=v.project_id
  CROSS JOIN LATERAL (${transferIndexSql}) c
  CROSS JOIN LATERAL (
    SELECT count(*) AS present_jobs, count(*) FILTER (
      WHERE jr.job_type=k.job_type AND jr.status='completed' AND jr.finished_at IS NOT NULL AND jr.last_error IS NULL
        AND jr.started_at IS NOT NULL AND jr.attempt_count>0
        AND jr.payload_json @> jsonb_build_object('documentVersionId',v.id,'parseRevision',v.parse_revision)
    ) AS completed_jobs
    FROM (VALUES ('parse','parse_document'), ('chunk','chunk_document'),
      ('embed','embed_document_chunks')) k(prefix, job_type)
    JOIN job_runs jr ON jr.idempotency_key=k.prefix || ':' || v.id || ':' || v.parse_revision
  ) j
)
SELECT jsonb_build_object(
  'synthetic', (${syntheticGuardSql}),
  'owner', (SELECT id FROM actor),
  'active_documents', (SELECT count(*) FROM documents WHERE archived_at IS NULL),
  'forbidden_projects', (SELECT coalesce(jsonb_agg(p.id ORDER BY p.id),'[]') FROM projects p
    WHERE NOT EXISTS (SELECT 1 FROM organization_memberships om JOIN actor a ON a.id=om.user_id
      WHERE om.organization_id=p.org_id AND om.is_active)),
  'fingerprints', (SELECT jsonb_object_agg(name,jsonb_build_object('n',n,'hash',hash)) FROM fingerprints),
  'files', (SELECT coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.id),'[]') FROM versions v)
);
COMMIT;`;

const id = z.string().guid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const snapshotSchema = z.object({
  synthetic: z.literal(true),
  owner: id,
  active_documents: count.positive(),
  forbidden_projects: z.array(id),
  fingerprints: z.record(z.string(), z.object({ n: count, hash })),
  files: z.array(z.object({
    id, document_id: id, project_id: id, file_key: z.string().min(1),
    checksum_sha256: hash, file_size: count.positive(), status: z.string(), parse_revision: count.positive(),
    is_current: z.boolean(), accessible: z.boolean(), chunks: count, vectors: count,
    valid_index: z.boolean(), completed_jobs: count, present_jobs: count.optional(), verified_import: z.boolean().optional()
  }))
});

export type RestoreSnapshot = z.infer<typeof snapshotSchema>;

export function verifySnapshots(source: unknown, restored: unknown, mode: IndexMode) {
  const before = snapshotSchema.safeParse(source);
  const after = snapshotSchema.safeParse(restored);
  if (!before.success || !after.success) throw Error('Incomplete synthetic restore snapshot or invalid current revision');
  const snapshot = before.data;
  for (const name of fingerprintNames) {
    if (!snapshot.fingerprints[name] || !isDeepStrictEqual(snapshot.fingerprints[name], after.data.fingerprints[name])) {
      throw Error(`Restore fingerprint mismatch for ${name}`);
    }
  }
  if (!isDeepStrictEqual(snapshot, after.data)) throw Error('Restore metadata or permissions differ');
  const current = snapshot.files.filter(file => file.is_current);
  if (snapshot.files.length !== snapshot.fingerprints.document_versions.n ||
      current.length !== snapshot.active_documents || new Set(current.map(file => file.document_id)).size !== current.length) {
    throw Error('Missing or misbound version in the synthetic workspace');
  }
  if (!current.some(file => file.accessible)) throw Error('No authorised current source for the owner');
  let chunks = 0, vectors = 0, completedJobs = 0, imports = 0;
  for (const file of current) {
    if (file.completed_jobs !== 3) {
      const parts = file.file_key.split('/');
      if (parts[0] !== 'transfers') throw Error('Current parse, chunk and embed jobs must have completed');
      if (parts.length !== 4 || parts[1] !== file.project_id || !id.safeParse(parts[2]).success ||
          parts[3] !== file.checksum_sha256 || !file.verified_import || file.present_jobs !== 0 ||
          file.completed_jobs !== 0 || file.vectors !== 0 || file.status !== 'partial') {
        throw Error('Missing or inconsistent transfer evidence. Reprocess the document locally or import a fresh archive into an empty project.');
      }
      imports++;
    }
    completedJobs += file.completed_jobs;
    if (!file.valid_index || !file.chunks || file.vectors > file.chunks) throw Error('Invalid current search index');
    if (file.status !== (file.vectors === file.chunks ? 'ready' : 'partial')) {
      throw Error('Document status disagrees with vector coverage');
    }
    chunks += file.chunks;
    vectors += file.vectors;
  }
  const observed = !vectors ? 'lexical' : vectors === chunks ? 'embedded' : 'partial';
  if (mode !== observed) throw Error(`Expected ${mode} indexing, observed ${observed}`);
  // Both API probes must use original source metadata, never a target-supplied checksum.
  return { snapshot, chunks, vectors, completedJobs, imports, documents: current.length };
}
