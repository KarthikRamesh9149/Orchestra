-- Dependencies are distinct from mutable action payload and display links.
ALTER TABLE "live_doc_comments" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "project_diagrams" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "project_responsibilities" ADD COLUMN "lineage_json" JSONB;
ALTER TABLE "socrates_suggestions" ADD COLUMN "lineage_json" JSONB;
