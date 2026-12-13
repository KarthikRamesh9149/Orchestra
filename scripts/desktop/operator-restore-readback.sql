-- Run independently against source and restored synthetic stacks. Output must
-- match exactly, including the receipt digest. Read-only, with no repair step.
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog, public, extensions;
DO $readback$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM decision_receipts r
    JOIN projects p ON p.id=r.project_id AND p.org_id=r.org_id
    JOIN users u ON u.id=r.issued_by_user_id AND u.email='owner@qualification.invalid' AND u.is_active
    JOIN organization_memberships om ON om.organization_id=p.org_id AND om.user_id=u.id
      AND om.is_active AND om.global_role='owner'
    JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=u.id AND pm.is_active AND pm.project_role='manager'
    JOIN spec_change_proposals s ON s.id=r.proposal_id AND s.project_id=p.id AND s.status='accepted'
      AND s.id='772dfd20-917f-4a00-9400-0d4652e30003' AND s.accepted_by=u.id
    JOIN decision_records d ON d.id=s.decision_record_id AND d.id=r.decision_record_id AND d.project_id=p.id
      AND d.id='772dfd20-917f-4a00-9400-0d4652e30002' AND d.status='accepted' AND d.accepted_by=u.id
      AND d.statement='Synthetic export retains the owner column.' AND d.statement=s.summary
    JOIN decision_records old ON old.project_id=p.id AND old.id='772dfd20-917f-4a00-9400-0d4652e30001'
      AND old.status='superseded' AND old.accepted_by=u.id AND old.accepted_at<d.accepted_at
      AND old.statement='Synthetic export omits the owner column.'
    WHERE r.id='772dfd20-917f-4a00-9400-0d4652e30004' AND r.receipt_version=1
      AND r.receipt_json->>'acceptedWording'=d.statement AND r.receipt_json->>'projectId'=p.id::text
      AND r.receipt_json->>'proposalId'=s.id::text AND r.receipt_json->>'decisionRecordId'=d.id::text
      AND r.content_hash=(SELECT encode(sha256(convert_to('{' || string_agg(to_json(key)::text || ':' || value::text,
        ',' ORDER BY key COLLATE "C") || '}','UTF8')),'hex') FROM jsonb_each(r.receipt_json))
  ) THEN RAISE EXCEPTION 'Missing or inconsistent synthetic decision history'; END IF;
END $readback$;
SELECT 'PASS accepted=1 superseded=1 proposal=1 receipt=1 sha256=' || content_hash
  FROM decision_receipts WHERE id='772dfd20-917f-4a00-9400-0d4652e30004';
COMMIT;
