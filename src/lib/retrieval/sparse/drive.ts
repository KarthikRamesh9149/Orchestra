import { Prisma } from "@prisma/client";

/**
 * Only an unambiguous, non-desktop Drive binding is classified here. An
 * absent row means the caller must invoke the full lineage resolver. A row
 * with permitted=false is a denied binding, never an ordinary upload.
 *
 * Keep this branch in differential tests with authorizeDocumentEvidence.
 * Keep native desktop, retained, mixed, derived and ambiguous bindings on
 * that canonical reader, including those with only one desktop marker.
 */
export function hostedDriveScope(projectId: string) {
  // Match ECMAScript trim() even when PostgreSQL uses the C locale.
  const whitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  // Let PostgreSQL prune the roots and permission expression in the first
  // query, which only needs to classify rows for the canonical resolver.
  return Prisma.sql`
    drive_roots AS MATERIALIZED (
      SELECT r.connection_id,
        jsonb_object_agg(r.google_file_id, true) FILTER (WHERE r.root_type = 'selected_file') AS files,
        jsonb_object_agg(r.google_file_id, true) FILTER (WHERE r.root_type = 'folder') AS folders,
        jsonb_object_agg(r.id::text, true) FILTER (WHERE r.root_type = 'folder') AS folder_ids
      FROM public.project_drive_sync_roots r
      WHERE r.project_id = ${projectId}::uuid AND r.selected AND r.google_file_id <> ''
        AND r.root_type IN ('selected_file', 'folder')
      GROUP BY r.connection_id
    ), hosted_drive AS NOT MATERIALIZED (
      SELECT f.document_version_id AS id, f.document_id,
        (NOT f.trashed AND f.metadata_json->'desktopWithdrawn' IS DISTINCT FROM 'true'::jsonb
        AND connection.status IN ('connected', 'syncing')
        AND connection.disconnected_at IS NULL AND btrim(connection.credential_ref, ${whitespace}) <> ''
        AND (
          roots.files ? f.drive_file_id
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.parents_json) = 'array' THEN f.parents_json ELSE '[]'::jsonb END
            ) parent WHERE jsonb_typeof(parent.value) = 'string' AND roots.folders ? (parent.value #>> '{}')
          )
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.metadata_json->'allowedRootIds') = 'array'
                THEN f.metadata_json->'allowedRootIds' ELSE '[]'::jsonb END
            ) allowed WHERE jsonb_typeof(allowed.value) = 'string' AND roots.folder_ids ? (allowed.value #>> '{}')
          )
        )) IS TRUE AS permitted
      FROM (
        SELECT b.document_version_id, b.document_id, b.project_id, b.org_id, b.connection_id,
               b.drive_file_id, b.trashed, b.metadata_json, b.parents_json,
               count(*) OVER (PARTITION BY b.document_version_id) AS bindings
        FROM public.project_drive_files b WHERE b.project_id = ${projectId}::uuid AND b.document_version_id IS NOT NULL
      ) f
      JOIN public.projects project ON project.id = f.project_id AND project.org_id = f.org_id
      JOIN public.project_drive_connections connection ON connection.id = f.connection_id
        AND connection.project_id = f.project_id AND connection.org_id = f.org_id
      LEFT JOIN drive_roots roots ON roots.connection_id = f.connection_id
      WHERE f.bindings = 1 AND connection.provider = 'google_drive'
        AND connection.metadata_json->'desktop' IS DISTINCT FROM 'true'::jsonb
        AND connection.metadata_json->'desktopRetained' IS DISTINCT FROM 'true'::jsonb
        AND f.metadata_json->'desktop' IS DISTINCT FROM 'true'::jsonb
        AND f.document_version_id NOT IN (
          SELECT r.document_version_id FROM public.project_notion_resources r
          WHERE r.project_id = ${projectId}::uuid AND r.document_version_id IS NOT NULL
        )
    )
  `;
}
