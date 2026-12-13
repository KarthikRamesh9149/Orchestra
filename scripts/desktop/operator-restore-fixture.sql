-- Synthetic qualification ONLY. Run with psql -X -v ON_ERROR_STOP=1 on the
-- disposable source after verify-shared-runtime and before taking the backup.
-- Never apply this fixture to the restored DB. It would mask missing history.
BEGIN;
SET LOCAL search_path = pg_catalog, public, extensions;
DO $fixture$
DECLARE
  actor uuid;
  org uuid;
  project uuid;
  old_decision constant uuid := '772dfd20-917f-4a00-9400-0d4652e30001';
  decision constant uuid := '772dfd20-917f-4a00-9400-0d4652e30002';
  proposal constant uuid := '772dfd20-917f-4a00-9400-0d4652e30003';
  receipt constant uuid := '772dfd20-917f-4a00-9400-0d4652e30004';
  wording constant text := 'Synthetic export retains the owner column.';
  content jsonb;
  digest text;
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE email !~ '^[a-zA-Z0-9._+-]+@qualification[.]invalid$'
    OR normalized_email<>lower(email)) THEN
    RAISE EXCEPTION 'Disposable synthetic users required';
  END IF;
  SELECT u.id,p.org_id,p.id INTO STRICT actor,org,project FROM users u
    JOIN organization_memberships om ON om.user_id=u.id AND om.is_active AND om.global_role='owner'
    JOIN projects p ON p.org_id=om.organization_id AND p.created_by=u.id AND p.name LIKE 'Synthetic renamed %'
    JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=u.id AND pm.is_active AND pm.project_role='manager'
    JOIN documents d ON d.project_id=p.id AND d.uploaded_by=u.id AND d.archived_at IS NULL
      AND d.title='Synthetic shared acceptance'
    JOIN document_versions v ON v.id=d.current_version_id AND v.document_id=d.id AND v.project_id=p.id
      AND v.status IN ('ready','partial')
    WHERE u.email='owner@qualification.invalid' AND u.is_active AND u.global_role='owner'
    ORDER BY d.created_at,d.id LIMIT 1;

  INSERT INTO decision_records(id,project_id,title,statement,status,accepted_by,accepted_at,updated_at)
    VALUES (old_decision,project,'Synthetic recovery v1','Synthetic export omits the owner column.',
      'superseded',actor,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
      (decision,project,'Synthetic recovery v2',wording,'accepted',actor,'2026-01-02T00:00:00Z','2026-01-02T00:00:00Z')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO spec_change_proposals(id,project_id,title,summary,proposal_type,status,
    decision_record_id,accepted_by,accepted_at,updated_at)
    VALUES (proposal,project,'Synthetic recovery v2',wording,'decision_change','accepted',
      decision,actor,'2026-01-02T00:00:00Z','2026-01-02T00:00:00Z')
    ON CONFLICT (id) DO NOTHING;

  -- Only scalars and empty arrays. Hash the same sorted compact JSON as the
  -- delivery service. This is an inserted fixture, never proof of API approval.
  content := jsonb_build_object('version',1,'projectId',project,'proposalId',proposal,
    'decisionRecordId',decision,'originalRequest',wording,'supportingEvidence','[]'::jsonb,
    'approvedBy','Synthetic owner','approvedAt','2026-01-02T00:00:00.000Z','acceptedWording',wording,
    'affectedScope','[]'::jsonb,'responsibleOwners','[]'::jsonb,'implementationEvidence','[]'::jsonb,
    'testEvidence','[]'::jsonb,'deploymentEvidence','[]'::jsonb,'knownLimitations','[]'::jsonb,
    'remainingFollowUp','[]'::jsonb,'issuedAt','2026-01-03T00:00:00.000Z');
  SELECT encode(sha256(convert_to('{' || string_agg(to_json(key)::text || ':' || value::text,
    ',' ORDER BY key COLLATE "C") || '}','UTF8')),'hex') INTO digest FROM jsonb_each(content);
  INSERT INTO decision_receipts(id,org_id,project_id,proposal_id,decision_record_id,
    issued_by_user_id,content_hash,receipt_json,issued_at)
    VALUES (receipt,org,project,proposal,decision,actor,digest,content,'2026-01-03T00:00:00Z')
    ON CONFLICT (id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM decision_receipts WHERE id=receipt AND project_id=project
    AND content_hash=digest AND receipt_json=content AND issued_by_user_id=actor) THEN
    RAISE EXCEPTION 'Existing fixture conflicts with the selected project';
  END IF;
END $fixture$;
COMMIT;
