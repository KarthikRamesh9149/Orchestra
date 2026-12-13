import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { sealLineage } from "../src/lib/retrieval/lineage.js";
import { evidenceRef, visibleMessages } from "../src/modules/socrates/answer-access.js";
import { SocratesService } from "../src/modules/socrates/service.js";

const projectId = "team-project", orgId = "team-org", reader = "unchanged-reader";

function fixture(role: "dev" | "manager" = "dev") {
  // The stored assignment stays unchanged. Only the effective grant changes.
  const member = { id: "member-id", userId: "subject", projectRole: role, roleInProject: null,
    isActive: true, user: { displayName: "Test Delegate" }, canApproveTruthChanges: role === "dev" };
  const grant = { ...member, orgId, canApproveTruthChanges: true };
  const grants = vi.fn(async () => [grant]);
  const db = {
    projectMember: {
      findFirst: async ({ where }: { where: { userId: string } }) => where.userId === reader
        ? { projectRole: "dev", project: { orgId } } : null,
      findMany: async () => [member]
    },
    projectResponsibility: { findMany: async () => [] },
    decisionRecord: { findMany: async () => [{ id: "decision", status: "accepted", acceptedBy: member.userId,
      acceptedAt: new Date(0), title: "Approved schedule", statement: "Keep the original deadline" }] },
    $queryRaw: grants
  } as unknown as PrismaClient;
  const service = new SocratesService(db, {} as never, {} as never, {} as never, {} as never, {} as never);
  const collect = async () => (await service["collectSocratesV1Evidence"]({
    projectId, actorUserId: reader, question: "Who can approve?", includeHistory: false,
    selectedSources: new Set(["team"]), intent: "team_question"
  })).evidence;
  const pin = async () => {
    const [item] = await collect();
    expect(item?.text).toBe(`Test Delegate is a ${role} and can approve truth changes.`);
    const team = await sealLineage(db, projectId, reader, [evidenceRef(item!)]);
    const decision = await sealLineage(db, projectId, reader, [{ kind: "decision_record", id: "decision" }]);
    const replay = () => visibleMessages(db, projectId, reader, [team, decision].map(__lineage =>
      ({ role: "assistant", answerPayloadJson: { __lineage } })));
    expect(await replay()).toEqual([true, true]);
    return { replay, hash: item!.hash };
  };
  return { collect, grant, grants, member, pin };
}

describe("Socrates team authority with a separate internal reader", () => {
  it("withholds stale internal assignments on a workspace downgrade, preserving independent approval history", async () => {
    const { collect, grants, pin } = fixture();
    const { replay } = await pin();
    grants.mockResolvedValue([]);
    expect(await replay()).toEqual([false, true]);
    expect(await collect()).toEqual([]);
  });

  it.each(["dev", "manager"] as const)("binds current %s approval to both the excerpt and its stored identity", async role => {
    const { collect, grants, grant, member, pin } = fixture(role);
    expect(member.canApproveTruthChanges).toBe(role === "dev");
    const { replay, hash } = await pin();
    // A pause removes approval for either role. Explicit withdrawal does the
    // same for a delegated developer, even before the old row is refreshed.
    grants.mockResolvedValue([{ ...grant, canApproveTruthChanges: false }]);
    expect(await replay()).toEqual([false, true]);
    const [current] = await collect();
    expect(current?.text).toBe(`Test Delegate is a ${role}.`);
    expect(current?.hash).not.toEqual(hash);
  });

  it("drops an excerpt when approval changes between collection and authorization", async () => {
    const { collect, grants, grant } = fixture();
    grants.mockResolvedValueOnce([grant]).mockResolvedValue([{ ...grant, canApproveTruthChanges: false }]);
    expect(await collect()).toEqual([]);
    expect(grants).toHaveBeenCalledTimes(2);
  });

  it("cannot substitute a replacement assignment, different organization or different role", async () => {
    const { collect, grant, grants, pin } = fixture();
    const { replay } = await pin();
    for (const replacement of [{ id: "different" }, { orgId: "other" }, { projectRole: "manager" as const }]) {
      grants.mockResolvedValue([{ ...grant, ...replacement }]);
      expect(await replay()).toEqual([false, true]);
      expect(await collect()).toEqual([]);
    }
  });
});
