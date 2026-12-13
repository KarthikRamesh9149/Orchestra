import { bindRevision } from "../src/lib/retrieval/revision-identity.js";
import type { LiveDocRevisionEventType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { DashboardService } from "../src/modules/dashboard/service.js";

// Exercise the service and real recursive policy with a relational fixture.
// Database-level mutation races are checked separately by mission-decisions.
const at = new Date("2026-12-10T00:00:00.000Z");
const proof = { id: "proposal", projectId: "p", status: "accepted", title: "Recorded decision",
  acceptedAt: at, acceptedBy: "approver", accepter: { displayName: "Approver" }, createdAt: at,
  updatedAt: at, sourceMessageCount: 0, links: [],
  newUnderstandingJson: { sectionKey: "scope", content: "Approved wording" },
  impactSummaryJson: { changeSource: "live_doc_edit" },
  lineageJson: { __lineage: { v: 1, refs: [{ kind: "project", id: "p" }] } } };
function activity(eventType: LiveDocRevisionEventType, proposal: typeof proof | null, withdrawn = false, sealed = true) {
  const snapshot = { __lineage: { v: 1, refs: [
    { kind: "document_version", id: "v", hash: "vhash", revision: 1 }
  ] } };
  const revision = { id: "revision", projectId: "p", eventType, proposal, createdAt: new Date(at.getTime() + 4000),
    actorUserId: "approver", documentSectionId: null, nextContent: "Approved wording",
    actor: { displayName: "Draft writer" }, proposalId: proposal?.id ?? null, sourceDocumentVersionId: "v",
    lineageJson: snapshot, changeSummary: "Do not display if revoked", sectionKey: "scope" };
  const recorded = sealed ? bindRevision(revision) : revision;
  const db = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    $queryRaw: async () => [{ snapshot: "1:2:", id: "viewer" }],
    project: { findFirst: async () => ({ name: "Original project", description: null }) },
    projectMember: { findFirst: async () => ({ project: { orgId: "o" }, projectRole: "manager" }) },
    specChangeProposal: { findMany: async () => proposal ? [proposal] : [] },
    liveDocSectionRevision: { findMany: async () => [recorded] },
    documentVersion: { findMany: async () => [{ id: "v", sourceLabel: "google_drive",
      document: { currentVersionId: "v" }, checksumSha256: "vhash", parseRevision: 1 }] },
    projectDriveFile: { findMany: async () => [{ connectionId: "binding", driveFileId: "file",
      connection: { projectId: "p", status: "connected", provider: "google_drive", credentialRef: "synthetic-fixture" }, documentVersionId: "v", trashed: false }] },
    projectDriveSyncRoot: { findMany: async () => withdrawn ? [] :
      [{ id: "root", connectionId: "binding", rootType: "selected_file", googleFileId: "file" }] },
    projectNotionResource: { findMany: async () => [] }
  };
  const projects = { ensureProjectAccess: async () => ({ projectRole: "manager", project: { orgId: "o" } }) };
  return new DashboardService(db as never, projects as never, {} as never, {} as never).getRecentChanges("p", "viewer");
}

describe("Displayed approvals require the recorded actor, instant and event", () => {
  it.each(["draft_created", "draft_updated", "published_refresh", "proposal_created", "proposal_rejected"] as const)(
    "does not upgrade %s to approved even with a later accepted proposal", async event => {
      const rows = await activity(event, proof);
      expect(rows.find(row => row.id === "revision")).toMatchObject({
        approvalRecorded: false, revisionEvent: event, acceptedBy: null, acceptedAt: null,
        status: event === "proposal_rejected" ? "rejected" : "historical", isReviewAction: false
      });
    });
  it.each(["draft_created", "draft_updated", "published_refresh", "proposal_created", "proposal_accepted", "proposal_rejected"] as const)(
    "hides %s without its body receipt while preserving the independent proposal", async event => {
      const rows = await activity(event, proof, false, false);
      expect(rows.map(row => row.id)).toEqual(["proposal"]);
      expect(JSON.stringify(rows)).not.toContain("Do not display");
    });
  it("attributes a genuine decision to the approver and the original acceptance time", async () => {
    const rows = await activity("proposal_accepted", proof);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ approvalRecorded: true, status: "accepted", isReviewAction: false,
      acceptedBy: "Approver", acceptedAt: at.toISOString() });
  });
  it.each(["acceptedBy", "acceptedAt"])("withholds incomplete approval without %s", async field => {
    const rows = await activity("proposal_accepted", { ...proof, [field]: null });
    expect(rows.map(row => row.id)).toEqual(["proposal"]);
    expect(JSON.stringify(rows)).not.toContain("Do not display");
    for (const row of rows) expect(row).toMatchObject({ approvalRecorded: false, status: "unverified", isReviewAction: false,
      acceptedBy: null, acceptedAt: null });
  });
  it.each(["detected", "needs_review", "accepted", "rejected", "superseded"])(
    "only schedules the current proposal for review when its current status is %s", async status => {
      const proposal = { ...proof, status };
      const rows = await activity("proposal_created", proposal);
      expect(rows.find(row => row.id === "revision")).toMatchObject({
        isReviewAction: false, revisionEvent: "proposal_created", status: "historical", approvalRecorded: false,
        acceptedBy: null, acceptedAt: null
      });
      const pending = status === "detected" || status === "needs_review";
      expect(rows.filter(row => row.isReviewAction).map(row => row.id)).toEqual(pending ? ["proposal"] : []);
      expect(rows.find(row => row.id === "proposal")).toMatchObject({
        status: status === "detected" ? "pending" : status, revisionEvent: null,
        approvalRecorded: status === "accepted", isReviewAction: pending
      });
    });
  it("retains a separate decision when the underlying draft document is withdrawn", async () => {
    const rows = await activity("proposal_accepted", proof, true);
    expect(rows.map(row => row.id)).toEqual(["proposal"]);
    expect(JSON.stringify(rows)).not.toContain("Do not display");
  });
  it.each([[false, false], [true, true]])("withholds draft edits when withdrawn=%s and sealed=%s",
    async (withdrawn, sealed) => {
      const rows = await activity("draft_updated", proof, withdrawn, sealed);
      expect(rows.map(row => row.id)).toEqual(["proposal"]);
      expect(JSON.stringify(rows)).not.toContain("Do not display");
    });
  it("rejects a mismatched proposal even when the revision and document are current", async () => {
    const rows = await activity("proposal_accepted", { ...proof, projectId: "other" });
    expect(rows.some(row => row.id === "revision")).toBe(false);
  });
});
