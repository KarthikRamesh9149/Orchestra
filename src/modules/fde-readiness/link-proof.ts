import type { FdeDecisionEngineeringLink, Prisma } from "@prisma/client";
import { lineageDigest } from "../../lib/retrieval/lineage-digest.js";
import { readLineage, unavailableEvidence, type LineageRef } from "../../lib/retrieval/lineage.js";
import type { ActiveProjectAuthorization } from "../../lib/auth/authorization.js";
import { lockDecisionAuthority, lockInternalProjectActor } from "../changes/decision-authority.js";
import { dashboardSnapshot, dashboardSourceVersions, verifyDashboardViewer } from "../dashboard/delivery.js";

type Subject = Pick<FdeDecisionEngineeringLink, "orgId" | "projectId" | "decisionId" | "targetType" |
  "targetRef" | "relationshipType" | "confidence"> & { evidenceIdsJson: unknown; metadataJson: unknown };

// Provider authorization alone does not attest to a relationship, a check
// result or a deployment environment. Bind those facts at link creation.
export const providerSelect = {
  id: true, orgId: true, projectId: true, repositoryId: true, repositoryLinkId: true, installationId: true,
  providerId: true, evidenceType: true, repositoryOwner: true, repositoryName: true, githubRepositoryId: true,
  repository: { select: { owner: true, name: true, installationId: true, githubRepositoryId: true } },
  repositoryLink: { select: { installationId: true, repositoryId: true } },
  branch: true, path: true, pullRequestNumber: true, sha: true, status: true, payloadJson: true,
  title: true, summary: true, occurredAt: true, sourceUrl: true, updatedAt: true
} as const satisfies Prisma.GitHubEngineeringEvidenceSelect;

export type LinkedProvider = Prisma.GitHubEngineeringEvidenceGetPayload<{select: typeof providerSelect}>;
export function linkProof(link: Subject, providers: readonly LinkedProvider[]) {
  const { orgId, projectId, decisionId, targetType, targetRef, relationshipType, confidence, evidenceIdsJson } = link;
  return lineageDigest({ v: 1, orgId, projectId, decisionId, targetType, targetRef, relationshipType, confidence,
    evidenceIdsJson, refs: readLineage(link.metadataJson), providers });
}

export function implementationLink(link: Subject) {
  return link.relationshipType === "implements_decision" && link.confidence === "exact_link" &&
    !!link.targetRef.trim() && Array.isArray(link.evidenceIdsJson) && link.evidenceIdsJson.length > 0 &&
    link.evidenceIdsJson.length <= 100 && link.evidenceIdsJson.every(id => typeof id === "string" && id.length) &&
    new Set(link.evidenceIdsJson).size === link.evidenceIdsJson.length &&
    ["agent_run", "pull_request", "branch", "file"].includes(link.targetType);
}

// Preserve typed IDs. A registry copy may lead to an authorized GitHub row
// but cannot supply or override the provider's status, type or environment.
export async function linkProviders(db: Prisma.TransactionClient, projectId: string, orgId: string, links: Subject[]) {
  const roots = links.map(link => {
    if (!implementationLink(link)) return [];
    const ids = Array.isArray(link.evidenceIdsJson) ? link.evidenceIdsJson : [];
    const manifest = readLineage(link.metadataJson) ?? [];
    return ids.flatMap(id => {
      const matches = manifest.filter(ref => ref.id === id && ref.hash &&
        (ref.kind === "github_evidence" || ref.kind === "engineering_evidence"));
      return matches.length === 1 ? matches : [];
    });
  });
  const listed = roots.flat();
  const registryIds = [...new Set(listed.filter(ref => ref.kind === "engineering_evidence").map(ref => ref.id))];
  const registry = registryIds.length ? await db.engineeringEvidenceItem.findMany({
    where: { orgId, projectId, id: { in: registryIds }, provider: "github", sourceType: "github", archivedAt: null }
  }) : [];
  const originals = new Map<string, string>();
  for (const entry of registry) {
    const metadata = entry.metadataJson;
    if (entry.provider === "github" && entry.sourceType === "github" && metadata && typeof metadata === "object" &&
        !Array.isArray(metadata) && typeof metadata.githubEvidenceId === "string")
      originals.set(entry.id, metadata.githubEvidenceId);
  }
  const source = (ref: {kind: string; id: string}) => ref.kind === "github_evidence" ? ref.id : originals.get(ref.id);
  const ids = [...new Set(listed.flatMap(ref => source(ref) ?? []))];
  const active = { orgId, status: "active" as const, archivedAt: null };
  const rows = ids.length ? await db.gitHubEngineeringEvidence.findMany({
    where: { orgId, projectId, id: { in: ids }, evidenceStatus: "active", repository: active,
      installation: { ...active, suspendedAt: null }, repositoryLink: { ...active, projectId } },
    select: providerSelect
  }) : [];
  const byId = new Map(rows.filter(row => row.orgId === orgId && row.projectId === projectId &&
    row.repository.installationId === row.installationId && row.repositoryLink.installationId === row.installationId &&
    row.repositoryLink.repositoryId === row.repositoryId && row.githubRepositoryId === row.repository.githubRepositoryId &&
    row.repositoryOwner === row.repository.owner && row.repositoryName === row.repository.name && row.providerId.trim()
  ).map(row => [row.id,row]));
  const copies = new Map(registry.map(row => [row.id,row]));
  return roots.map((group,index) => {
    const pins = readLineage(links[index].metadataJson) ?? [];
    return group.flatMap(ref => {
      const id = source(ref);
      const row = id && byId.get(id);
      if (!row || !pins.some(pin => pin.kind === "github_evidence" && pin.id === row.id && pin.hash)) return [];
      if (ref.kind === "engineering_evidence") {
        const copy = copies.get(ref.id);
        if (!copy || copy.providerRawId !== row.providerId || copy.repositoryLinkId !== row.repositoryLinkId ||
            copy.sha !== row.sha || copy.repositoryOwner !== row.repositoryOwner ||
            copy.repositoryName !== row.repositoryName || copy.status !== (row.status ?? "active")) return [];
      }
      return [row];
    });
  });
}

// Acquire these after any write or audit that can wait. A provider status,
// binding or review that changed during the wait must win. Keep locks on
// the live roots and validate the full transitive graph again below.
async function lockEvidence(tx: Prisma.TransactionClient, projectId: string, orgId: string, refs: LineageRef[]) {
  const ids = (kind: string) => refs.filter(r => r.kind === kind).map(r => r.id);
  const decisions = ids("decision_record"), links = ids("fde_link"), registry = ids("engineering_evidence"),
    manual = ids("manual_evidence"), github = ids("github_evidence"), runs = ids("agent_run");
  if (links.length) await tx.$queryRaw`SELECT id FROM fde_decision_engineering_links
    WHERE project_id=${projectId}::uuid AND org_id=${orgId}::uuid AND id=ANY(${links}::uuid[])
    ORDER BY id FOR SHARE`;
  if (decisions.length) await tx.$queryRaw`SELECT id FROM decision_records
    WHERE project_id=${projectId}::uuid AND id=ANY(${decisions}::uuid[]) ORDER BY id FOR SHARE`;
  if (registry.length) await tx.$queryRaw`SELECT id FROM engineering_evidence_items
    WHERE project_id=${projectId}::uuid AND org_id=${orgId}::uuid AND id=ANY(${registry}::uuid[]) ORDER BY id FOR SHARE`;
  if (manual.length) await tx.$queryRaw`SELECT id FROM engineering_evidence_manual_entries
    WHERE project_id=${projectId}::uuid AND org_id=${orgId}::uuid AND id=ANY(${manual}::uuid[]) ORDER BY id FOR SHARE`;
  if (github.length) await tx.$queryRaw`SELECT e.id FROM github_engineering_evidence e
    JOIN github_repository_project_links l ON l.id=e.repository_link_id AND l.project_id=e.project_id AND l.org_id=e.org_id
    JOIN github_repositories r ON r.id=e.repository_id AND r.org_id=e.org_id
    JOIN github_installations i ON i.id=e.installation_id AND i.org_id=e.org_id
    WHERE e.project_id=${projectId}::uuid AND e.org_id=${orgId}::uuid AND e.id=ANY(${github}::uuid[])
    ORDER BY e.id FOR SHARE OF e,l,r,i`;
  if (runs.length) {
    await tx.$queryRaw`SELECT id FROM agent_runs WHERE project_id=${projectId}::uuid AND org_id=${orgId}::uuid
      AND id=ANY(${runs}::uuid[]) ORDER BY id FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM audit_events WHERE project_id=${projectId}::uuid AND org_id=${orgId}::uuid
      AND event_type='agent_run_accepted' AND entity_type='agent_run' AND entity_id=ANY(${runs}::text[]) ORDER BY id FOR SHARE`;
  }
}

// Both callers use READ COMMITTED. The normal path compares snapshots
// across one validation. With unrelated traffic, recheck once under a
// project-scoped version digest. No state survives the transaction.
export async function verifyDeliveryWrite<T>(tx: Prisma.TransactionClient, orgId: string,
  grant: ActiveProjectAuthorization, refs: LineageRef[], approval: boolean, verify: () => Promise<T>) {
  const { projectId, userId } = grant;
  await lockEvidence(tx, projectId, orgId, refs);
  const member = approval
    ? (await lockDecisionAuthority(tx, projectId, orgId, userId)).authorization
    : await lockInternalProjectActor(tx, projectId, orgId, userId);
  if (member.id !== grant.id || member.userId !== userId || member.projectId !== projectId ||
      member.projectRole !== grant.projectRole || member.canApproveTruthChanges !== grant.canApproveTruthChanges)
    throw unavailableEvidence();
  for (const scoped of [false, true]) {
    const before = scoped ? await dashboardSourceVersions(tx, orgId, userId, [projectId]) : await dashboardSnapshot(tx);
    const result = await verify();
    if (await verifyDashboardViewer(tx, userId, orgId, false, [projectId], scoped, grant) === before) return result;
  }
  throw unavailableEvidence();
}
