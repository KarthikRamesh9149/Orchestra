import { describe, expect, it, vi } from "vitest";
import { authorizeDocumentEvidence } from "../src/lib/retrieval/source-access.js";

function fixture() {
  const projectId = "project";
  const connection = { projectId, status: "connected", provider: "google_drive", credentialRef: "synthetic-fixture" as string | null };
  const file = { connection, driveFileId: "selected", projectId, documentVersionId: "drive", connectionId: "conn", trashed: false };
  const page = { documentVersionId: "page", connector: { projectId, status: "connected" }, indexStatus: "ready", projectId };
  const root = { connectionId: "conn", googleFileId: "selected", rootType: "selected_file", id: "selection" };
  const db = {
    projectDriveFile: { findMany: vi.fn().mockResolvedValue([file]) },
    projectNotionResource: { findMany: vi.fn().mockResolvedValue([page]) },
    projectDriveSyncRoot: { findMany: vi.fn().mockResolvedValue([root]) }
  };
  const rows = [["drive", "google_drive"], ["page", "notion"], ["upload", "upload"]].map(([documentVersionId, sourceLabel]) =>
    ({ documentVersionId, documentVersion: { sourceLabel } }));
  const allowed = async (requireRoots = true) =>
    (await authorizeDocumentEvidence(db as any, projectId, rows, requireRoots)).map(r => r.documentVersionId);
  return { allowed, db, connection, file, page, root };
}

describe("direct evidence eligibility", () => {
  it("honours selected roots only on the same connection and project", async () => {
    const { allowed, db, root } = fixture();
    expect(await allowed()).toEqual(["drive", "page", "upload"]);
    expect(db.projectDriveSyncRoot.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "project", selected: true })
    }));
    root.connectionId = "other";
    expect(await allowed()).toEqual(["page", "upload"]);
  });
  it.each([null, "", " ", "\t"])("requires a live hosted grant even with selected roots (%j)", async credentialRef => {
    const { allowed, connection } = fixture();
    connection.credentialRef = credentialRef;
    expect(await allowed()).toEqual(["page", "upload"]);
    connection.status = "syncing";
    expect(await allowed(false)).toEqual(["page", "upload"]);
  });
  it("does not restore a withdrawn binding by mistaking it for a direct upload", async () => {
    const { allowed, db } = fixture();
    db.projectDriveFile.findMany.mockResolvedValue([]);
    db.projectNotionResource.findMany.mockResolvedValue([]);
    expect(await allowed()).toEqual(["upload"]);
  });
  it("rejects disconnected, mismatched and trashed records even with optional roots", async () => {
    const { allowed, connection, file, page } = fixture();
    connection.status = "needs_reauth";
    page.indexStatus = "unselected";
    expect(await allowed(false)).toEqual(["upload"]);
    connection.status = "connected";
    file.trashed = true;
    page.indexStatus = "ready";
    page.connector.projectId = "other";
    expect(await allowed(false)).toEqual(["upload"]);
  });
  it("does not turn a failed permission check into an unrestricted search", async () => {
    const { db, allowed } = fixture();
    db.projectDriveSyncRoot.findMany.mockRejectedValue(new Error("reader offline"));
    await expect(allowed()).rejects.toThrow("reader offline");
  });
});
