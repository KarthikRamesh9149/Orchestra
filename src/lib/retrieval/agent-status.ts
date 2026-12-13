import type { AgentQualityReview, AgentRun, Prisma } from "@prisma/client";
import { selectedDigest, reviewIdentity, runIdentity } from "./lineage-digest.js";

// Use exactly the values shown in the answer to construct its pin. Neither
// generated Markdown nor provider credentials belong in the status prompt.
const latest = { take: 1, orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }] };
const relation = { id: true, projectId: true, orgId: true, fileSetId: true } as const;
export const fileSetStatusSelect = {
  id: true, name: true, projectId: true, orgId: true, targetBranch: true, branchProfile: true,
  files: {
    where: { archivedAt: null }, orderBy: [{ generationOrder: "asc" }, { id: "asc" }],
    select: {
      ...relation, filePath: true, status: true,
      versions: { take: 1, orderBy: { versionNumber: "desc" },
        select: { ...relation, fileId: true, versionNumber: true, generatedFromProductBrainVersionId: true } }
    }
  },
  syncRuns: { ...latest, select: { ...relation, mode: true, status: true } },
  qualityReports: { ...latest, select: { ...relation, scoreLabel: true, overallScore: true, criticalIssueCount: true } },
  driftReports: { ...latest, select: { ...relation, status: true, highestSeverity: true, criticalFindingCount: true } }
} satisfies Prisma.AgentMarkdownFileSetSelect;

type FileSetStatus = Prisma.AgentMarkdownFileSetGetPayload<{ select: typeof fileSetStatusSelect }>;
export function fileSetStatusParents(row: FileSetStatus) {
  const belongs = (item: { orgId: string; projectId: string; fileSetId: string }) =>
    item.orgId === row.orgId && item.projectId === row.projectId && item.fileSetId === row.id;
  if (![...row.files, ...row.syncRuns, ...row.qualityReports, ...row.driftReports].every(belongs) ||
      row.files.some(file => file.versions.some(v => !belongs(v) || v.fileId !== file.id))) return null;
  return [
    ...row.files.flatMap(file => file.versions.map(v => ({ kind: "agent_file", id: v.id }))),
    ...row.syncRuns.map(v => ({ kind: "agent_sync", id: v.id })),
    ...row.qualityReports.map(v => ({ kind: "agent_quality", id: v.id })),
    ...row.driftReports.map(v => ({ kind: "agent_drift", id: v.id }))
  ];
}

export function runStatusRef(row: Pick<AgentRun, keyof typeof runIdentity>) {
  return { kind: "agent_run", id: row.id, hash: selectedDigest(row, runIdentity) };
}

export function reviewStatusRef(row: Pick<AgentQualityReview, keyof typeof reviewIdentity>) {
  return { kind: "agent_review", id: row.id, hash: selectedDigest(row, reviewIdentity) };
}
