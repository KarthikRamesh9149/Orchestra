-- Derived state only. Stop older writers before migrating. A v1 reader will
-- see the new format as incomplete and can still use its scoped fallback.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.sparse_chunk_index ADD COLUMN frequencies jsonb;

-- Reuse the existing invalidation trigger to clear the old postings. Keep
-- unsupported inputs failed. A bounded worker re-tokenizes current chunks.
UPDATE public.sparse_chunk_index SET format = 0, token_length = NULL WHERE format = 1;
ALTER TABLE public.sparse_chunk_terms ADD CONSTRAINT sparse_v1_retired CHECK (false);

ALTER TABLE public.sparse_chunk_index
  DROP CONSTRAINT sparse_chunk_index_format_check,
  DROP CONSTRAINT sparse_chunk_index_check,
  ADD CONSTRAINT sparse_chunk_format CHECK (format IN (-1, 0, 2)),
  ADD CONSTRAINT sparse_chunk_compact CHECK (
    (format = 2 AND token_length IS NOT NULL AND token_length >= 0
      AND frequencies IS NOT NULL AND jsonb_typeof(frequencies) = 'object'
      AND (token_length = 0) = (frequencies = '{}'::jsonb)
      -- Lax JSON paths silently unwrap a one-element array such as [1].
      AND jsonb_path_exists(frequencies,
        'strict $.* ? (@.type() != "number" || @ < 1 || @ > 2147483647 || @.floor() != @)',
        '{}'::jsonb, true) IS FALSE)
    OR (format <> 2 AND token_length IS NULL AND frequencies IS NULL)
  );

-- The source, title and version triggers already reset format and length.
-- Clear the frequency map in the same row version, before CHECK evaluation.
CREATE OR REPLACE FUNCTION public.sparse_clear_terms() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.frequencies := NULL;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER sparse_clear_terms BEFORE UPDATE OF format ON public.sparse_chunk_index
  FOR EACH ROW WHEN (NEW.format <> 2) EXECUTE FUNCTION public.sparse_clear_terms();
REVOKE ALL ON FUNCTION public.sparse_clear_terms() FROM PUBLIC;

-- Eligibility needs all four identities, including a missing derived row.
-- An index-only plan can avoid reading every large passage and its vector.
CREATE INDEX sparse_chunk_eligibility ON public.document_chunks
  (project_id, document_version_id, parse_revision, id);
CREATE INDEX sparse_project_maps ON public.sparse_chunk_index (project_id);

-- A normalized ASCII title must begin with a word in the question. Keep
-- every non-ASCII title for the application's exact Unicode case folding.
CREATE INDEX sparse_active_title_prefix ON public.documents
  (project_id, (CASE WHEN octet_length(title) <> length(title) THEN ''
    ELSE left(lower(substring(title COLLATE "C" FROM '[a-zA-Z0-9]+')), 32) END), id)
  WHERE archived_at IS NULL AND current_version_id IS NOT NULL;
COMMIT;
