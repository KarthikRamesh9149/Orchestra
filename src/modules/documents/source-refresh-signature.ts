import type { Prisma } from "@prisma/client";

export async function sourceRefreshSignature(db: Prisma.TransactionClient, projectId: string) {
  // Hash the ordered document projection in one statement. Reproduce the
  // existing compact UTF-8 JSON and millisecond UTC dates, including nulls.
  // Only the queue identity crosses the driver, never a project's contents.
  const [row] = await db.$queryRaw<Array<{ signature: string }>>`
    SELECT left(encode(sha256(convert_to('[' || coalesce(string_agg(
      '{"id":' || to_json(v.id)::text ||
      ',"checksumSha256":' || to_json(v.checksum_sha256)::text ||
      ',"parseRevision":' || v.parse_revision::text ||
      ',"processedAt":' || coalesce(to_json(to_char(v.processed_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text, 'null') || '}',
      ',' ORDER BY d.created_at, d.id), '') || ']', 'UTF8')), 'hex'), 16) AS signature
    FROM public.documents d
    JOIN public.document_versions v ON v.id = d.current_version_id
      AND v.document_id = d.id AND v.project_id = d.project_id
    WHERE d.project_id = ${projectId}::uuid AND d.archived_at IS NULL AND v.status IN ('ready', 'partial')
  `;
  if (!row || !/^[a-f0-9]{16}$/.test(row.signature)) throw new Error("Incomplete source package signature");
  return row.signature;
}
