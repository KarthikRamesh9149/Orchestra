import { Prisma } from "@prisma/client";

// The caller supplies only qualifying hits from current, authorized versions.
// One current version identifies one document. Give its best match priority
// at the cutoff, then spend spare slots in the original global order. Callers
// restore display order (and any positional tie break) on the bounded result.
export function reserveNamedMatches(matches: Prisma.Sql, order: Prisma.Sql, limit: number) {
  return Prisma.sql`
    SELECT * FROM (${matches}) matched
    ORDER BY (row_number() OVER (PARTITION BY document_version_id ORDER BY ${order}) = 1) DESC,
      ${order}
    LIMIT ${limit}
  `;
}
