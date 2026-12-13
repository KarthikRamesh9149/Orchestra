import type { Prisma, PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { currentAuthenticatedRequest, withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { lockDecisionAuthority } from "../src/modules/changes/decision-authority.js";
import { PostgresJobDispatcher } from "../src/lib/jobs/postgres.js";
import { stageDecisionProjection } from "../src/modules/changes/decision-projection.js";
import { proposalLineage } from "../src/lib/retrieval/lineage.js";
import { lockProposalSnapshot, type ProposalWithEvidence } from "../src/modules/changes/decision-snapshot.js";
import { ChangeProposalService } from "../src/modules/changes/service.js";

describe("approval request boundaries", () => {
  it("isolates simultaneous requests and retains neither the full request nor a cached role", async () => {
    const actors = ["first", "second"].map(userId => ({
      userId, orgId: "org", sessionId: userId + "-session", organizationMembershipId: userId + "-membership",
      workspaceRoleDefault: "manager"
    }));
    await Promise.all(actors.map(actor => withAuthenticatedRequest(actor, async () => {
      await new Promise(resolve => setImmediate(resolve));
      const { workspaceRoleDefault: _role, ...identity } = actor;
      expect(currentAuthenticatedRequest()).toEqual(identity);
      expect(Object.isFrozen(currentAuthenticatedRequest())).toBe(true);
    })));
    expect(currentAuthenticatedRequest()).toBeUndefined();
  });

  it("rejects a substituted organization or actor before using any database grant", async () => {
    const query = vi.fn();
    const tx = { $queryRaw: query } as unknown as Prisma.TransactionClient;
    await withAuthenticatedRequest({ userId: "user", orgId: "org" }, async () => {
      await expect(lockDecisionAuthority(tx, "project", "other", "user")).rejects.toMatchObject({ statusCode: 403 });
      await expect(lockDecisionAuthority(tx, "project", "org", "other")).rejects.toMatchObject({ statusCode: 403 });
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("reports the current delegated grant for a sessionless local actor", async () => {
    const query = vi.fn().mockResolvedValue([{
      id: "current-grant", projectRole: "dev", isActive: true, canApproveTruthChanges: true
    }]);
    const tx = { $queryRaw: query } as unknown as Prisma.TransactionClient;
    await expect(withAuthenticatedRequest({ orgId: "org", userId: "user" }, () =>
      lockDecisionAuthority(tx, "project", "org", "user")
    )).resolves.toMatchObject({ authority: "delegated_truth_approver", delegatedApproverGrantId: "current-grant" });
    expect(query).toHaveBeenCalledOnce();
  });

  it("rejects a token that expired during a blocked decision even when its session remains active", async () => {
    const tx = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([{ projectRole: "manager", isActive: true }])
        .mockResolvedValueOnce([{ id: "still-active", expiresAt: new Date(Date.now() + 60_000) }])
    } as unknown as Prisma.TransactionClient;
    await expect(withAuthenticatedRequest({
      orgId: "org", userId: "user", sessionId: "session", accessExpiresAt: 1
    }, () => lockDecisionAuthority(tx, "project", "org", "user")))
      .rejects.toMatchObject({ statusCode: 401, code: "access_token_expired" });
  });

  it("rejects a session expiring during a row lock wait even if the signed token is live", async () => {
    const tx = { $queryRaw: vi.fn()
      .mockResolvedValueOnce([{ projectRole: "manager", isActive: true }])
      .mockResolvedValueOnce([{ id: "expired", expiresAt: new Date(0) }])
    } as unknown as Prisma.TransactionClient;
    await expect(withAuthenticatedRequest({ orgId: "org", userId: "user", sessionId: "session" },
      () => lockDecisionAuthority(tx, "project", "org", "user")))
      .rejects.toMatchObject({ statusCode: 401, code: "session_revoked" });
  });

  it.each([undefined, { versionId: "historical", acceptedBy: "owner" }])(
    "does not create missing jobs when replaying an imported approval with projection %j",
    async applied => {
      const write = vi.fn().mockResolvedValue([{ id: "unexpected" }]);
      const findUnique = vi.fn().mockResolvedValue(null);
      const tx = { desktopJob: { findUnique }, jobRun: { upsert: write, updateMany: write }, $queryRaw: write } as unknown as Prisma.TransactionClient;
      const jobs = new PostgresJobDispatcher(tx as unknown as PrismaClient);
      await expect(stageDecisionProjection(tx, jobs, "project", "proposal", true, applied)).resolves.toBeUndefined();
      expect(findUnique).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
    }
  );

  it("does not dispatch an external projection until its transaction commits", async () => {
    const upsert = vi.fn();
    const enqueue = vi.fn();
    const tx = { jobRun: { upsert } } as unknown as Prisma.TransactionClient;
    const dispatch = await stageDecisionProjection(tx, { enqueue }, "project", "proposal", false);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "apply-change:proposal" } }));
    expect(enqueue).not.toHaveBeenCalled();
    await dispatch?.(tx);
    expect(enqueue).toHaveBeenCalledWith("apply_accepted_change", { projectId: "project", proposalId: "proposal" }, "apply-change:proposal");
  });

  it.each([
    { acceptedBy: null, acceptedAt: new Date() },
    { acceptedBy: "manager", acceptedAt: null }
  ])("refuses to project an incomplete approval stamp", async stamp => {
    const db = { specChangeProposal: { findFirst: vi.fn().mockResolvedValue({
      status: "accepted", ...stamp, links: []
    }) } } as unknown as PrismaClient;
    const service = new ChangeProposalService(db, { enqueue: vi.fn() }, {} as never, {} as never, {} as never);
    await expect(service.applyAcceptedProposal("project", "proposal")).rejects.toMatchObject({ code: "proposal_approval_missing" });
  });

  it("does not return an existing projection from another project or a different artifact type", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const db = {
      specChangeProposal: { findFirst: vi.fn().mockResolvedValue({
        status: "accepted", acceptedBy: "actor", acceptedAt: new Date(), acceptedBrainVersionId: "foreign", links: []
      }) },
      artifactVersion: { findFirst }
    } as unknown as PrismaClient;
    const service = new ChangeProposalService(db, { enqueue: vi.fn() }, {} as never, {} as never, {} as never);
    await expect(service.applyAcceptedProposal("project", "proposal")).rejects.toMatchObject({ code: "proposal_projection_mismatch" });
    expect(findFirst).toHaveBeenCalledWith({ where: { id: "foreign", projectId: "project", artifactType: "product_brain" } });
  });
});

describe("approval snapshots and historical evidence", () => {
  it("compares all links independent of database return order and JSON key order", async () => {
    const before = {
      id: "proposal", projectId: "project", decisionRecordId: null, decisionRecord: null,
      newUnderstandingJson: { size: 3, label: "team" }, links: [
        { id: "b", linkType: "message", linkRefId: "message", relationship: "source" },
        { id: "a", linkType: "document_section", linkRefId: "section", relationship: "affected" }
      ]
    } as unknown as ProposalWithEvidence;
    const after = { ...before, newUnderstandingJson: { label: "team", size: 3 }, links: [...before.links].reverse() };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: before.id }]),
      specChangeProposal: { findFirstOrThrow: vi.fn().mockResolvedValue(after) }
    } as unknown as Prisma.TransactionClient;
    await expect(lockProposalSnapshot(tx, before)).resolves.toBe(after);
    after.links[0] = { ...after.links[0], linkRefId: "another-section" };
    await expect(lockProposalSnapshot(tx, before)).rejects.toMatchObject({ code: "proposal_state_changed" });
  });

  it("keeps standalone manual text while withholding unsealed generated Live Doc and message rows", () => {
    const manual = { sourceMessageCount: 0, lineageJson: null, links: [] };
    expect(proposalLineage("project", manual)).toEqual([]);
    expect(proposalLineage("project", { ...manual, impactSummaryJson: { changeSource: "live_doc_edit" } })).toBeNull();
    expect(proposalLineage("project", { ...manual, externalEvidenceRefsJson: ["live_doc:project:section"] })).toBeNull();
    const linked = { ...manual, sourceMessageCount: 1, links: [{ linkType: "message", linkRefId: "message" }] };
    expect(proposalLineage("project", linked)).toBeNull();
    expect(proposalLineage("project", { ...linked, lineageJson: { __lineage: { v: 1, refs: [
      { kind: "message", id: "message" }
    ] } } })).toBeNull();
  });

  it("cannot attach a different candidate or reuse a stale nested statement at read time", () => {
    const decisionRecord = { id: "decision", projectId: "project", statement: "Original", status: "open" };
    const proposal = { decisionRecordId: decisionRecord.id, sourceMessageCount: 0, links: [], decisionRecord };
    const original = proposalLineage("project", proposal);
    expect(original).toEqual([{ kind: "proposal_decision", id: decisionRecord.id, hash: expect.any(String) }]);
    expect(proposalLineage("project", { ...proposal, decisionRecordId: "another" })).toBeNull();
    expect(proposalLineage("project", { ...proposal, decisionRecord: { ...decisionRecord, statement: "Different" } }))
      .not.toEqual(original);
  });
});
