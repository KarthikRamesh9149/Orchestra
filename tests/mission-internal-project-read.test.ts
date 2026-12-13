import { describe, expect, it, vi } from "vitest";
import type { FastifyRequest } from "fastify";
import { verifyInternalProjectRead } from "../src/modules/dashboard/internal-project-read.js";
import { LiveDocService } from "../src/modules/live-doc/service.js";

function fixture() {
  const authUser = { userId: "actor", orgId: "tenant" };
  const params = { projectId: "project" };
  const projectAuthorization = { ...params, id: "member", userId: authUser.userId,
    projectRole: "manager", isActive: true, canApproveTruthChanges: true };
  const query = vi.fn().mockResolvedValueOnce([{ snapshot: "first" }])
    .mockResolvedValueOnce([{ id: authUser.userId, snapshot: "busy" }])
    .mockResolvedValueOnce([{ digest: "scoped" }]);
  const request = { authUser, params, projectAuthorization, appContext: { prisma: { $queryRaw: query } } };
  return { request: request as unknown as FastifyRequest, query, projectAuthorization };
}

describe("signed project delivery", () => {
  it("retries only once, exposes the read-only phase and returns the new identical content", async () => {
    const { request, query } = fixture();
    query.mockResolvedValueOnce([{ id: "actor", snapshot: "scoped" }]);
    const read = vi.fn(async (_request: FastifyRequest, retry: boolean) => ({
      data: { total: 2, rows: ["shared"], updatedAt: retry ? 2 : 1 }
    }));
    await expect(verifyInternalProjectRead(request, read, ({ data: { updatedAt, ...content } }) => content))
      .resolves.toMatchObject({ data: { updatedAt: 2 } });
    expect(read.mock.calls.map(([, retry]) => retry)).toEqual([false, true]);
  });

  it.each(["count", "grant", "source", "content"])("denies when %s changed during delivery", async reason => {
    const { request, query } = fixture();
    query.mockResolvedValueOnce(reason === "grant" ? [] : [{ id: "actor", snapshot: reason === "source" ? "new" : "scoped" }]);
    const read = vi.fn(async (_request: FastifyRequest, retry: boolean) => ({
      total: retry && reason === "count" ? 2 : 1, rows: [retry && reason === "content" ? "changed" : "shared"]
    }));
    await expect(verifyInternalProjectRead(request, read)).rejects.toMatchObject({ statusCode: reason === "grant" ? 403 : 409 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("never reads on another project or through a client role", async () => {
    const { request, projectAuthorization } = fixture();
    const read = vi.fn();
    for (const grant of [{ projectId: "other" }, { projectId: "project", projectRole: "client" }]) {
      Object.assign(projectAuthorization, grant);
      await expect(verifyInternalProjectRead(request, read)).rejects.toMatchObject({ code: "source_access_changed" });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["missing", "stale", "forced"])("cannot publish during a %s Live Doc retry", async reason => {
    const findFirst = vi.fn().mockResolvedValueOnce({ id: "current" })
      .mockResolvedValueOnce(reason === "stale" ? { id: "doc", changeSummary: "prior" } : null);
    const service = new LiveDocService({ artifactVersion: { findFirst } } as never, {} as never, {} as never, {} as never, {} as never);
    const create = vi.spyOn(service, "refreshCurrentArtifact").mockRejectedValue(new Error("publication attempted"));
    await expect(service["ensureCurrentArtifact"]("project", "actor", reason === "forced", true))
      .rejects.toMatchObject({ code: "source_access_changed" });
    expect(create).not.toHaveBeenCalled();
  });
});
