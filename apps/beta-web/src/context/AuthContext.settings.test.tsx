import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, expect, it } from "vitest";
import { clearAuth, getWorkspace, getMembersList, listWorkspaceInvites, updateWorkspace } from "../lib/api";
import { useWorkspaceStore } from "../store/workspaceStore";
import { server } from "../test/server";
import { AuthProvider, useAuth } from "./AuthContext";

const api = "http://localhost:3000/v1";
const user = { id: "one", orgId: "tenant", email: "one@example.test", displayName: "First", globalRole: "member", workspaceRoleDefault: "manager" };
const first = { projectId: "first", name: "First", organizationId: "tenant", role: "manager", current: true };
const second = { ...first, projectId: "second", name: "Second", current: false };
let auth: ReturnType<typeof useAuth>;
function Consumer() {
  auth = useAuth();
  return <div>{auth.activeProject?.name}</div>;
}
beforeEach(() => clearAuth());

it.each(["refreshProject", "refreshProjects"] as const)("ignores a late %s after switching workspace", async (reader) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user, workspaces: [first, second] } })),
    http.get(api + "/me/workspaces", async () => {
      started();
      await pending;
      return HttpResponse.json({ data: [first] });
    }),
    http.post(api + "/me/workspaces/switch", () => HttpResponse.json({ data: { user, workspace: { ...second, current: true } } })),
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await screen.findByText("First");
  const stale = auth[reader]();
  await received;
  await act(async () => { await auth.selectProject("second"); });
  expect(screen.getByText("Second")).toBeVisible();
  await act(async () => { release(); await stale; });
  expect(auth.activeProject?.id).toBe("second");
  expect(auth.projects).toHaveLength(2);
  expect(useWorkspaceStore.getState().activeProjectId).toBe("second");
});

it("does not persist a stale settings response over a later selection", async () => {
  useWorkspaceStore.getState().setActiveProject("second", "Second");
  server.use(http.patch(api + "/projects/first/settings", () => HttpResponse.json({ data: first })));
  await updateWorkspace("first", { name: "Old" });
  expect(useWorkspaceStore.getState().workspaceName).toBe("Second");
});

it("applies a verified rename to React and persistent workspace selection together", async () => {
  const updated = { ...first, name: "Confirmed" };
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user, workspaces: [first] } })),
    http.get(api + "/me/workspaces", () => HttpResponse.json({ data: [updated] })),
    http.patch(api + "/projects/first/settings", () => HttpResponse.json({ data: updated })),
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await screen.findByText("First");
  await updateWorkspace("first", { name: "Confirmed" });
  expect(useWorkspaceStore.getState().workspaceName).toBe("First");
  await act(async () => { await auth.refreshProject(); });
  expect(screen.getByText("Confirmed")).toBeVisible();
  expect(useWorkspaceStore.getState().workspaceName).toBe("Confirmed");
});

it("discards a refresh whose initiating panel lost access even if the selection did not change", async () => {
  let current = true;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user, workspaces: [first] } })),
    http.get(api + "/me/workspaces", async () => {
      started();
      await pending;
      return HttpResponse.json({ data: [{ ...first, name: "Stale name" }] });
    }),
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await screen.findByText("First");
  const stale = auth.refreshProject(() => current);
  await received;
  current = false;
  await act(async () => { release(); await stale; });
  expect(auth.activeProject?.name).toBe("First");
  expect(useWorkspaceStore.getState().workspaceName).toBe("First");
});

it("does not let a late successful settings refresh restore a signed-out workspace", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user, workspaces: [first] } })),
    http.post(api + "/auth/logout", () => HttpResponse.json({ data: { ok: true } })),
    http.get(api + "/me/workspaces", async () => {
      started();
      await pending;
      return HttpResponse.json({ data: [first] });
    }),
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await screen.findByText("First");
  const stale = auth.refreshProject();
  await received;
  await act(async () => { await auth.signOut(); });
  await act(async () => { release(); await stale; });
  expect(auth.status).toBe("anonymous");
  expect(auth.activeProject).toBeNull();
  expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
});

it.each([
  ["settings", getWorkspace], ["members", getMembersList], ["join-codes", listWorkspaceInvites],
] as const)("checks fresh %s authority even for immediate repeat reads", async (route, read) => {
  await read("local-project");
  server.use(http.get(api + "/projects/local-project/" + route, () =>
    HttpResponse.json({ error: { code: "project_access_denied", message: "Denied" } }, { status: 403 })));
  await expect(read("local-project")).rejects.toMatchObject({ status: 403 });
});

it.each(["actor", "organization"] as const)("rejects replacement %s before committing a switch", async changed => {
  const orgId = changed === "organization" ? "unexpected" : user.orgId;
  const replaced = { ...user, id: changed === "actor" ? "other" : user.id, orgId };
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user, workspaces: [first, second] } })),
    http.post(api + "/me/workspaces/switch", () => HttpResponse.json({ data: {
      user: replaced, workspace: { ...second, organizationId: orgId, current: true }
    } })),
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await screen.findByText("First");
  await act(async () => { await expect(auth.selectProject("second", { optimistic: true })).rejects.toThrow(/confirm/); });
  expect(screen.getByRole("alert")).toHaveTextContent(/confirm/);
  expect(screen.queryByText("First")).toBeNull();
  expect(screen.queryByText("Second")).toBeNull();
  expect(auth.user?.id).toBe(user.id);
  expect(auth.activeProject?.id).toBe("first");
  expect(useWorkspaceStore.getState().activeProjectId).toBe("first");
  expect(useWorkspaceStore.getState().profileEmail).toBe(user.email);
  await act(async () => { screen.getByRole("button", { name: "Retry connection" }).click(); });
  await screen.findByText("First");
});
