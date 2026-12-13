import type { EngineeringEvidenceItem, Prisma } from "@prisma/client";
export { runStatusRef as agentRef } from "../../lib/retrieval/agent-status.js";
import { authorizeLineage, authorizeProjectLineage, type LineageRef } from "../../lib/retrieval/lineage.js";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";

// Pin the same projections loaded by the shared resolver. An older copy must
// not be displayed under permission for a different version of the same row.
export function registryRef({
  id, provider, sourceType, sourceSubType, metadataJson, providerRawId, repositoryLinkId,
  repositoryOwner, repositoryName, sha, status, updatedAt
}: Pick<EngineeringEvidenceItem, "id"|"provider"|"sourceType"|"sourceSubType"|"providerRawId"|
  "repositoryLinkId"|"repositoryOwner"|"repositoryName"|"sha"|"status"|"updatedAt"> & {metadataJson:unknown}): LineageRef {
  return { kind:"engineering_evidence", id, hash:lineageDigest({
    id, provider, sourceType, sourceSubType, metadataJson, providerRawId, repositoryLinkId,
    repositoryOwner, repositoryName, sha, status, updatedAt
  }) };
}


export function githubRef({id,installationId,repositoryId,updatedAt,repository,repositoryLink}: {
  id:string; installationId:string; repositoryId:string; updatedAt:Date;
  repository:{installationId:string}; repositoryLink:{installationId:string;repositoryId:string}
}): LineageRef {
  return { kind:"github_evidence",id,hash:lineageDigest({id,installationId,repositoryId,updatedAt,repository,repositoryLink}) };
}

export function manualRef({id,updatedAt}: {id:string;updatedAt:Date}): LineageRef {
  return {kind:"manual_evidence",id,hash:lineageDigest({id,updatedAt})};
}

// Registry views, rationale traces and findings are project-wide surfaces.
// A reader's private sources may not supply the authority for those rows.
export async function visibleEngineering<T>(
  db:Prisma.TransactionClient, projectId:string, actorUserId:string, rows:T[],
  refs:(row:T)=>readonly LineageRef[]|null
) {
  if (!rows.length) return [];
  const groups = rows.map(refs);
  const [reader,shared] = await Promise.all([
    authorizeLineage(db,projectId,actorUserId,groups), authorizeProjectLineage(db,projectId,groups)
  ]);
  return rows.filter((_,index)=>reader[index] && shared[index]);
}
