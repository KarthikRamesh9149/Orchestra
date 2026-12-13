-- Backend-only derived state. A chunk mutation and removal of its old terms
-- commit atomically. No actor/session or visibility decision is persisted.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE TABLE public.sparse_chunk_index (
  chunk_id uuid PRIMARY KEY REFERENCES public.document_chunks(id) ON DELETE CASCADE ON UPDATE CASCADE,
  project_id uuid NOT NULL,
  document_version_id uuid NOT NULL,
  parse_revision integer NOT NULL,
  -- 0 pending, 1 indexed using the first tokenizer format, -1 input exceeds bounds.
  format smallint NOT NULL DEFAULT 0 CHECK (format IN (-1, 0, 1)),
  token_length integer,
  CHECK ((format = 1 AND token_length IS NOT NULL AND token_length >= 0)
      OR (format <> 1 AND token_length IS NULL))
);
CREATE INDEX sparse_chunk_pending ON public.sparse_chunk_index (project_id, document_version_id, parse_revision, chunk_id)
  WHERE format = 0;
CREATE INDEX sparse_chunk_version ON public.sparse_chunk_index (document_version_id, parse_revision, chunk_id);
CREATE INDEX sparse_current_documents ON public.documents (project_id, id) INCLUDE (current_version_id)
  WHERE archived_at IS NULL AND current_version_id IS NOT NULL;

CREATE TABLE public.sparse_chunk_terms (
  project_id uuid NOT NULL,
  term text COLLATE "C" NOT NULL,
  chunk_id uuid NOT NULL REFERENCES public.sparse_chunk_index(chunk_id) ON DELETE CASCADE ON UPDATE CASCADE,
  frequency integer NOT NULL CHECK (frequency > 0),
  PRIMARY KEY (project_id, term, chunk_id)
);
CREATE INDEX sparse_terms_by_chunk ON public.sparse_chunk_terms (chunk_id);
ALTER TABLE public.sparse_chunk_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sparse_chunk_terms ENABLE ROW LEVEL SECURITY;
CREATE POLICY sparse_chunk_index_owner ON public.sparse_chunk_index TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY sparse_chunk_terms_owner ON public.sparse_chunk_terms TO CURRENT_USER USING (true) WITH CHECK (true);
REVOKE ALL ON public.sparse_chunk_index, public.sparse_chunk_terms FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.sparse_queue_chunk() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.sparse_chunk_index (chunk_id, project_id, document_version_id, parse_revision)
  VALUES (NEW.id, NEW.project_id, NEW.document_version_id, NEW.parse_revision)
  ON CONFLICT (chunk_id) DO UPDATE SET
    project_id = EXCLUDED.project_id, document_version_id = EXCLUDED.document_version_id,
    parse_revision = EXCLUDED.parse_revision, format = 0, token_length = NULL;
  RETURN NULL;
END
$$;
CREATE TRIGGER sparse_queue_chunk AFTER INSERT OR UPDATE OF content, project_id, document_version_id, parse_revision
  ON public.document_chunks FOR EACH ROW EXECUTE FUNCTION public.sparse_queue_chunk();

CREATE FUNCTION public.sparse_clear_terms() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.sparse_chunk_terms WHERE chunk_id = NEW.chunk_id;
  RETURN NULL;
END
$$;
CREATE TRIGGER sparse_clear_terms AFTER UPDATE OF format ON public.sparse_chunk_index
  FOR EACH ROW WHEN (OLD.format = 1 AND NEW.format <> 1) EXECUTE FUNCTION public.sparse_clear_terms();

CREATE FUNCTION public.sparse_queue_title() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.sparse_chunk_index s SET format = 0, token_length = NULL
  FROM public.document_versions v WHERE v.document_id = NEW.id AND s.document_version_id = v.id;
  RETURN NULL;
END
$$;
CREATE TRIGGER sparse_queue_title AFTER UPDATE OF title ON public.documents
  FOR EACH ROW WHEN (OLD.title IS DISTINCT FROM NEW.title) EXECUTE FUNCTION public.sparse_queue_title();

CREATE FUNCTION public.sparse_queue_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.sparse_chunk_index SET format = 0, token_length = NULL WHERE document_version_id = NEW.id;
  RETURN NULL;
END
$$;
CREATE TRIGGER sparse_queue_version AFTER UPDATE OF document_id, project_id ON public.document_versions
  FOR EACH ROW WHEN (OLD.document_id IS DISTINCT FROM NEW.document_id OR OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.sparse_queue_version();

REVOKE ALL ON FUNCTION public.sparse_queue_chunk(), public.sparse_clear_terms(),
  public.sparse_queue_title(), public.sparse_queue_version() FROM PUBLIC;

-- Existing chunks are only queued here. A bounded worker performs tokenization.
INSERT INTO public.sparse_chunk_index (chunk_id, project_id, document_version_id, parse_revision)
SELECT id, project_id, document_version_id, parse_revision FROM public.document_chunks;
COMMIT;
