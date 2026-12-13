-- Nullable for existing installations. NULL never certifies a derived source.
-- Keep the dependency record after SET NULL on a deleted provider, run or chat.
ALTER TABLE "document_versions" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "project_context_entries" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "spec_change_proposals" ADD COLUMN "lineage_json" JSONB;
