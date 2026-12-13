import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { authorizeActiveOrganization } from "../src/lib/auth/authorization.js";
import { currentAuthenticatedRequest, withAuthenticatedRequest } from "../src/lib/auth/request-context.js";
import { verifyAiDispatch, withAiDispatch } from "../src/lib/ai/dispatch.js";
import { assertAnswerCurrent } from "../src/modules/socrates/answer-access.js";

// Exercise the actual command adapter without starting a host or OS services.
const source = readFileSync(new URL("../src/desktop/native-host.ts", import.meta.url), "utf8");
const adapter = ts.transpileModule(
  source.slice(source.indexOf("async function bootstrap("), source.indexOf("process.on('message'")) + "\ncommand",
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

function fixture(change?: "dispatch" | "delivery") {
  const owner = { id: randomUUID(), orgId: randomUUID() };
  const membership = { id: randomUUID(), organizationId: owner.orgId, userId: owner.id, isActive: true,
    globalRole: "member", workspaceRoleDefault: "dev", user: { isActive: true } };
  const project = { id: randomUUID(), projectRole: "dev" };
  const principal = { userId: owner.id, orgId: owner.orgId, organizationMembershipId: membership.id };
  let current = membership.id;
  const prisma = {
    user: { findUniqueOrThrow: async () => ({ ...owner, organization: {}, workspaceRoleDefault: "manager" }) },
    organizationMembership: { findUnique: async () => membership },
    projectMember: { findFirst: vi.fn(async ({ where }) =>
      where.project.organization.memberships.some.id === current && where.project.orgId === owner.orgId ?
        { projectRole: "dev", project: { orgId: owner.orgId } } : null) }
  };
  const send = vi.fn();
  const sent = vi.fn();
  const services = {
    projectService: { listProjects: async () => { expect(currentAuthenticatedRequest()).toMatchObject(principal); return [project]; } },
    socratesService: { askV1ProjectMemory: async ({ actorUserId, projectId, onDelta }: {
      actorUserId: string; projectId: string; onDelta: (value: string) => void
    }) => {
      expect(currentAuthenticatedRequest()).toMatchObject(principal);
      expect(currentAuthenticatedRequest()?.sessionId).toBeUndefined();
      const check = () => assertAnswerCurrent(prisma as never, projectId, actorUserId, { v: 1, refs: [] });
      await withAiDispatch(check, async () => {
        if (change === "dispatch") current = randomUUID();
        await verifyAiDispatch();
        sent();
      });
      if (change === "delivery") current = randomUUID();
      await check();
      onDelta("verified");
      return "verified";
    } }
  };
  const command = runInNewContext(adapter, { engine: { context: { prisma, services } }, owner,
    authorizeActiveOrganization, withAuthenticatedRequest, send, z, streams: new Map(), AbortController,
    readLocalState: async () => ({ projectId: project.id }), stopping: false, sourceChangePending: false,
    installationRoot: "", aiConfigured: false });
  const ask = () => command({ operation: "socrates.ask", projectId: project.id, requestId: randomUUID(), question: "Review this." });
  return { ask, sent, send, command };
}

describe("native workspace and Socrates authority", () => {
  it("uses the current project and organization roles, with no synthetic session", async () => {
    const { command, ask, sent, send } = fixture();
    await expect(command({ operation: "local.bootstrap" })).resolves.toMatchObject({
      workspaces: [{ role: "dev", current: true }], user: { workspaceRoleDefault: "dev" }
    });
    await expect(ask()).resolves.toBe("verified");
    expect(sent).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(currentAuthenticatedRequest()).toBeUndefined();
  });
  it.each(["dispatch", "delivery"] as const)("rejects replacement membership before %s", async change => {
    const { ask, sent, send } = fixture(change);
    await expect(ask()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(sent).toHaveBeenCalledTimes(change === "dispatch" ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
  });
});
