import type { PrismaClient } from "@prisma/client";
import { authorizeProjectLineage, sealProjectLineage, unavailableEvidence } from "../../lib/retrieval/lineage.js";
import { DASHBOARD_SAMPLE_LIMIT, dashboardEvidenceRefs, parseDashboardEvidence,
  type DashboardEvidenceSource } from "../../lib/retrieval/dashboard-evidence.js";

const recent = { orderBy: [{ updatedAt: "desc" as const }, { id: "asc" as const }], take: DASHBOARD_SAMPLE_LIMIT };
const title = (item: { id: string; title: string }) => ({ id: item.id, title: item.title.slice(0, 300) });

// Keep values and their source revisions in one database view. This is a
// separate projection from the interactive dashboard. Never overwrite a dated
// snapshot that may already be cited by a conversation or an agent pack.
export function createProjectEvidenceSnapshot(prisma: PrismaClient, projectId: string, orgId: string) {
  return prisma.$transaction(async db => {
    const computedAt = new Date();
    const project = await db.project.findFirstOrThrow({ where: { id: projectId, orgId }, select: { name: true } });
    const [decisions, changes, documents, responsibilities, warnings] = await Promise.all([
      db.decisionRecord.findMany({ ...recent, where: { projectId, status: "accepted",
        acceptedBy: { not: null }, acceptedAt: { not: null } }, select: { id: true, title: true } }),
      db.specChangeProposal.findMany({ ...recent, where: { projectId, OR: [
        { status: { in: ["detected", "needs_review"] } },
        { status: "accepted", acceptedBy: { not: null }, acceptedAt: { not: null } }
      ] }, select: { id: true, title: true, status: true } }),
      db.document.findMany({ ...recent, where: { projectId, archivedAt: null, currentVersionId: { not: null } },
        select: { id: true, title: true } }),
      db.projectResponsibility.findMany({ ...recent, where: { projectId, orgId, status: { not: "done" } },
        select: { id: true, title: true, status: true } }),
      db.fdeReadinessFinding.findMany({ ...recent, where: { projectId, orgId, archivedAt: null, dismissedAt: null, OR: [
        { findingType: "conflict", severity: "blocking" },
        { findingType: "safe_to_touch", OR: [{ status: "red" },
          { status: { notIn: ["green", "yellow", "unknown"] }, severity: "blocking" }] }
      ] }, select: { id: true, findingType: true } })
    ]);
    const candidates: DashboardEvidenceSource = {
      scope: "project", evidenceVersion: 1, dashboardKind: "fde_readiness", computedAt: computedAt.toISOString(),
      project: { id: projectId, name: project.name.slice(0, 300) },
      decisions: decisions.map(row => ({ ...title(row), status: "accepted" })),
      changes: changes.flatMap(row => row.status === "detected" || row.status === "needs_review" || row.status === "accepted"
        ? [{ ...title(row), status: row.status }] : []),
      documents: documents.map(title),
      responsibilities: responsibilities.flatMap(row => row.status !== "done" ? [{ ...title(row), status: row.status }] : []),
      findings: warnings.map(row => ({ id: row.id, warning: row.findingType === "conflict" ? "blocking_conflict" : "unsafe_to_touch" }))
    };
    const refs = dashboardEvidenceRefs(candidates);
    const allowed = await authorizeProjectLineage(db, projectId, refs.map(ref => [ref]));
    const visible = new Set(refs.filter((_, i) => allowed[i]).map(ref => ref.kind + ":" + ref.id));
    const eligible = (kind: string) => (row: { id: string }) => visible.has(kind + ":" + row.id);
    const source = {
      ...candidates,
      decisions: candidates.decisions.filter(eligible("decision_record")),
      changes: candidates.changes.filter(eligible("change_proposal")),
      documents: candidates.documents.filter(eligible("document_identity")),
      responsibilities: candidates.responsibilities.filter(eligible("responsibility")),
      findings: candidates.findings.filter(eligible("fde_finding"))
    };
    const __lineage = await sealProjectLineage(db, projectId, dashboardEvidenceRefs(source));
    const payloadJson = { ...source, __lineage };
    if (!parseDashboardEvidence(projectId, payloadJson)) throw unavailableEvidence();
    return db.dashboardSnapshot.create({ data: { orgId, projectId, scope: "project", computedAt, payloadJson },
      select: { id: true, computedAt: true } });
  }, { isolationLevel: "RepeatableRead" });
}
