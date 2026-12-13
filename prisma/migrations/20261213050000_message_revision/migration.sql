-- Derived search data only. A connector refresh, raw import or edit cannot
-- leave a previous excerpt searchable under the new source's identity.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.invalidate_message_chunks() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.communication_message_chunks WHERE message_id = OLD.id;
  RETURN NEW;
END;
$$;

-- The desktop reconciliation watermark is bookkeeping, never indexed text.
CREATE TRIGGER message_revision_invalidates_chunks
AFTER UPDATE ON public.communication_messages
FOR EACH ROW WHEN (
  (OLD.body_hash, OLD.body_text, OLD.body_html, OLD.sender_label, OLD.sender_email,
   OLD.sent_at, OLD.provider_message_id, OLD.provider_permalink, OLD.provider,
   OLD.project_id, OLD.thread_id, OLD.connector_id, OLD.is_deleted_by_provider,
   CASE WHEN jsonb_typeof(OLD.raw_metadata_json) = 'object'
     THEN OLD.raw_metadata_json - 'desktopSnapshotMs' ELSE OLD.raw_metadata_json END)
  IS DISTINCT FROM
  (NEW.body_hash, NEW.body_text, NEW.body_html, NEW.sender_label, NEW.sender_email,
   NEW.sent_at, NEW.provider_message_id, NEW.provider_permalink, NEW.provider,
   NEW.project_id, NEW.thread_id, NEW.connector_id, NEW.is_deleted_by_provider,
   CASE WHEN jsonb_typeof(NEW.raw_metadata_json) = 'object'
     THEN NEW.raw_metadata_json - 'desktopSnapshotMs' ELSE NEW.raw_metadata_json END)
) EXECUTE FUNCTION public.invalidate_message_chunks();

CREATE FUNCTION public.invalidate_thread_chunks() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.communication_message_chunks WHERE thread_id = OLD.id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER thread_revision_invalidates_chunks
AFTER UPDATE OF subject, participants_json ON public.communication_threads
FOR EACH ROW WHEN (
  (OLD.subject, OLD.participants_json) IS DISTINCT FROM (NEW.subject, NEW.participants_json)
) EXECUTE FUNCTION public.invalidate_thread_chunks();

CREATE FUNCTION public.invalidate_attachment_chunks() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    ids := ARRAY[NEW.message_id];
  ELSIF TG_OP = 'DELETE' THEN
    ids := ARRAY[OLD.message_id];
  ELSIF (OLD.message_id, OLD.filename) IS DISTINCT FROM (NEW.message_id, NEW.filename) THEN
    ids := ARRAY[OLD.message_id, NEW.message_id];
  ELSE
    RETURN NULL;
  END IF;
  -- Serialize attachment-name changes with the worker's short publish lock.
  PERFORM id FROM public.communication_messages WHERE id = ANY(ids) ORDER BY id FOR UPDATE;
  DELETE FROM public.communication_message_chunks WHERE message_id = ANY(ids);
  RETURN NULL;
END;
$$;

CREATE TRIGGER attachment_revision_invalidates_chunks
AFTER INSERT OR UPDATE OF filename, message_id OR DELETE ON public.communication_attachments
FOR EACH ROW EXECUTE FUNCTION public.invalidate_attachment_chunks();

COMMIT;
