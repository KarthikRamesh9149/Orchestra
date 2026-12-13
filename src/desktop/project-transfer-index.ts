// The importer and the operator verifier must agree on the current parse.
// This fixed SQL fragment is a lateral query against document_versions v.
// No archive text, IDs or other caller-supplied values enter its source.
export const transferIndexSql = `
  SELECT count(*) AS chunks, count(dc.embedding) AS vectors,
    coalesce(min(dc.chunk_index)=0 AND max(dc.chunk_index)=count(*)-1
      AND count(DISTINCT dc.chunk_index)=count(*)
      AND bool_and(dc.project_id=v.project_id AND length(trim(dc.content))>0 AND length(trim(dc.lexical_content))>0
        AND ds.id IS NOT NULL AND ds.project_id=v.project_id
        AND ds.document_version_id=v.id AND ds.parse_revision=v.parse_revision
        AND dc.lexical_search_vector IS NOT NULL
        AND dc.lexical_search_vector=to_tsvector('english'::regconfig,dc.lexical_content)
        AND (dc.embedding IS NULL OR
          (extensions.vector_dims(dc.embedding)=1536 AND extensions.vector_norm(dc.embedding)>0))), false) AS valid_index,
    encode(sha256(convert_to(jsonb_build_array(
      v.project_id,v.document_id,v.id,v.uploaded_by,v.parse_revision,v.file_key,
      v.file_size,v.checksum_sha256,v.status,
      string_agg(encode(sha256(convert_to(jsonb_build_array(
        to_jsonb(dc)-'embedding'-'created_at', to_jsonb(ds)-'created_at'
      )::text,'UTF8')),'hex'),'' ORDER BY dc.chunk_index)
        FILTER (WHERE v.file_key LIKE 'transfers/%')
    )::text,'UTF8')),'hex') AS index_digest
  FROM public.document_chunks dc
  LEFT JOIN public.document_sections ds ON ds.id=dc.section_id
  WHERE dc.document_version_id=v.id AND dc.parse_revision=v.parse_revision`;
