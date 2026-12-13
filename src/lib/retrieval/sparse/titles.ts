import { Prisma, type PrismaClient } from "@prisma/client";

export type DocumentTitleRow = { id: string; title: string; currentVersionId: string | null };
export const documentTitlePageSize = 256;

/**
 * Filter ASCII titles beside the source and fetch only a bounded page. Keep
 * non-ASCII titles for the exact JavaScript normalization because PostgreSQL
 * case folding depends on the database collation. Rows here are candidates
 * only. A fresh document_identity authorization must precede their use.
 */
export async function matchingTitlePage(
  db: PrismaClient, projectId: string, normalizedQuestion: string, after?: string
): Promise<DocumentTitleRow[]> {
  // Match sparse_active_title_prefix. A multiword normalized title starts
  // with one of these words. Prefix collisions and every non-ASCII title
  // still pass through the complete predicate and the canonical reader.
  const prefixes = [...new Set(["", ...normalizedQuestion.split(" ").map(word => word.slice(0, 32))])];
  const question = " " + normalizedQuestion + " ";
  const page = (predicate: Prisma.Sql) => Prisma.sql`
    SELECT d.id, d.title, d.current_version_id AS "currentVersionId"
    FROM public.documents d
    WHERE d.project_id = ${projectId}::uuid AND d.archived_at IS NULL AND d.current_version_id IS NOT NULL
      ${after ? Prisma.sql`AND d.id > ${after}::uuid` : Prisma.empty}
      AND (CASE WHEN octet_length(d.title) <> length(d.title) THEN ''
        ELSE left(lower(substring(d.title COLLATE "C" FROM '[a-zA-Z0-9]+')), 32) END)
        ${predicate}
      AND CASE
        WHEN octet_length(d.title) <> length(d.title) THEN true
        WHEN d.title COLLATE "C" !~ '[^a-zA-Z0-9 ]|  ' THEN
          strpos(${question}, ' ' || lower(btrim(d.title) COLLATE "C") || ' ') > 0
        ELSE strpos(${question}, ' ' || NULLIF(btrim(regexp_replace(lower(
          regexp_replace(d.title COLLATE "C", '[.](pdf|docx?|txt|md)$', '', 'i')), '[^a-z0-9]+', ' ', 'g')), '') || ' ') > 0
      END
    ORDER BY d.id LIMIT ${documentTitlePageSize}
  `;
  // Bound the number of index probes for long questions without dropping
  // any prefixes. Both branches keep matching, cursor and page size intact.
  if (prefixes.length > 32) {
    return db.$queryRaw<DocumentTitleRow[]>(page(Prisma.sql`= ANY(${prefixes}::text[])`));
  }
  // The closed range over a single C-collated value is equality. It lets
  // a generic plan probe sparse_active_title_prefix directly, even when
  // many titles share one prefix. Prefixes are distinct, and a row past
  // its own prefix's first page cannot be on the merged first page.
  return db.$queryRaw<DocumentTitleRow[]>(Prisma.sql`
    SELECT hit.id, hit.title, hit."currentVersionId"
    FROM unnest(${prefixes}::text[]) AS q(word)
    CROSS JOIN LATERAL (
      ${page(Prisma.sql`BETWEEN (q.word COLLATE "C") AND (q.word COLLATE "C")`)}
    ) hit
    ORDER BY hit.id LIMIT ${documentTitlePageSize}
  `);
}
