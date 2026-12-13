-- Older rows have no verifiable pin to their historical input. Each reader
-- must validate the available immutable sources before displaying them.
ALTER TABLE "live_doc_section_drafts" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "live_doc_section_revisions" ADD COLUMN "lineage_json" JSONB;
