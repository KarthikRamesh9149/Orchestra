import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, expect, it } from "vitest";
import { AuthProvider, useAuth } from "../context/AuthContext";
import { clearAuth } from "../lib/api";
import { useWorkspaceStore } from "../store/workspaceStore";
import { server } from "../test/server";
import { WorkspacesPage } from "./WorkspacesPage";

const api = "http://localhost:3000/v1";
const owner = { id: "owner", orgId: "tenant", displayName: "Owner", email: "owner@example.invalid",
  globalRole: "owner", workspaceRoleDefault: "manager" };
const created = { projectId: "cedar-1", name: "Cedar", organizationId: owner.orgId, role: "manager", current: true };
const previous = { ...created, projectId: "previous", name: "Previous" };
const unavailable = () => HttpResponse.json({ error: { code: "unavailable", message: "Try again." } }, { status: 503 });

function Chooser() {
  const { status } = useAuth();
  return status === "authenticated" ? <WorkspacesPage /> : null;
}
function Destination() {
  const { activeProject } = useAuth();
  return <div>Upload to {useLocation().state?.addEvidenceTo} in {activeProject?.id}</div>;
}

async function submit(fault: "denied" | "uncertain" | "switch" | "refresh" | "wrong" | "owner" | "organization" |
  "demotion" | "foreignCreator" | "foreignOrg") {
  const calls = { create: 0, switches: [] as string[], reads: 0 };
  server.use(
    http.post(api + "/auth/bootstrap", () => HttpResponse.json({ data: { user: owner, workspaces: [previous] } })),
    http.get(api + "/auth/csrf", () => HttpResponse.json({ data: { csrfToken: "synthetic" } })),
    http.post(api + "/projects", () => {
      calls.create++;
      if (fault === "denied") return HttpResponse.json({ error: { code: "forbidden", message: "Manager access required." } }, { status: 403 });
      if (fault === "uncertain") return HttpResponse.error();
      return HttpResponse.json({ data: {
        id: created.projectId, name: created.name,
        orgId: fault === "foreignOrg" ? "other" : owner.orgId,
        createdBy: fault === "foreignCreator" ? "other" : owner.id,
      } });
    }),
    http.post(api + "/me/workspaces/switch", async ({request}) => {
      calls.switches.push((await request.json() as { projectId: string }).projectId);
      if (calls.switches.length === 1) {
        if (fault === "switch") return unavailable();
        if (fault === "owner") return HttpResponse.json({ data: { user: { ...owner, id: "other" }, workspace: created } });
        if (fault === "organization") return HttpResponse.json({ data: {
          user: { ...owner, orgId: "other" }, workspace: { ...created, organizationId: "other" },
        } });
      }
      return HttpResponse.json({ data: { user: owner, workspace: created } });
    }),
    http.get(api + "/me/workspaces", () => {
      calls.reads++;
      if (calls.reads === 1) {
        if (fault === "refresh") return unavailable();
        if (fault === "wrong") return HttpResponse.json({ data: [previous] });
        if (fault === "demotion") return HttpResponse.json({ data: [{ ...created, role: "client" }] });
      }
      return HttpResponse.json({ data: [created] });
    }),
  );
  render(<MemoryRouter initialEntries={["/workspaces"]}><AuthProvider><Routes>
    <Route path="/workspaces" element={<Chooser />} />
    <Route path="/memory" element={<Destination />} />
  </Routes></AuthProvider></MemoryRouter>);
  const user = userEvent.setup();
  await user.type(await screen.findByRole("textbox", { name: "New workspace name" }), "Cedar{Enter}");
  return { user, calls };
}

beforeEach(() => clearAuth());

it.each(["switch", "refresh", "wrong", "owner", "organization", "demotion"] as const)(
  "retries only opening the confirmed ID after %s fails", async (fault) => {
    const { user, calls } = await submit(fault);
    const retry = await screen.findByRole("button", { name: "Retry opening" });
    expect(screen.getByRole("alert")).toHaveTextContent(/Cedar.*created/i);
    expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
    expect(screen.queryByText(/Upload to/)).toBeNull();
    expect(useWorkspaceStore.getState().activeProjectId).toBe("previous");
    await user.click(retry);
    expect(await screen.findByText("Upload to cedar-1 in cedar-1")).toBeVisible();
    expect(calls.create).toBe(1);
    expect(calls.switches).toEqual(["cedar-1", "cedar-1"]);
  },
);

it.each(["uncertain", "foreignOrg", "foreignCreator"] as const)("only refreshes the list after %s, without choosing by name", async (fault) => {
  const { user, calls } = await submit(fault);
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry opening" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Refresh list" }));
  expect(await screen.findByRole("button", { name: /Cedar.*manager/i })).toBeVisible();
  expect(screen.getByLabelText("New workspace name")).toHaveValue("");
  expect(calls).toEqual({ create: 1, switches: [], reads: 1 });
});

it("preserves the typed name after an explicit denial, without an opening request", async () => {
  const { calls } = await submit("denied");
  expect(await screen.findByRole("alert")).toHaveTextContent("Manager access required.");
  expect(screen.getByLabelText("New workspace name")).toHaveValue("Cedar");
  expect(calls).toEqual({ create: 1, switches: [], reads: 0 });
});
