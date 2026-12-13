import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prefetchPrimaryRoute } from "../lib/performance/prefetch";
import { WorkspacesPage } from "./WorkspacesPage";

const auth = vi.hoisted(() => ({
  selectProject: vi.fn(),
  refreshProjects: vi.fn(),
  createWorkspace: vi.fn(),
  signOut: vi.fn(),
  user: { id: "user-1", orgId: "org-1", email: "manager@example.com", globalRole: "owner", workspaceRoleDefault: "manager" },
  projects: [
    { id: "project-1", name: "Fast Workspace", organizationId: "org-1", projectRole: "manager" },
  ]
}));

vi.mock("../context/AuthContext", () => ({ useAuth: () => auth }));
vi.mock("../lib/performance/prefetch", () => ({ prefetchPrimaryRoute: vi.fn(async () => undefined) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/workspaces"]}>
      <Routes>
        <Route path="/workspaces" element={<WorkspacesPage />} />
        <Route path="/memory" element={<p>Memory opened</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe("WorkspacesPage performance", () => {
  beforeEach(() => {
    auth.selectProject.mockReset();
    auth.refreshProjects.mockReset();
    auth.createWorkspace.mockReset();
    auth.signOut.mockReset();
    auth.user.orgId = "org-1";
    auth.user.globalRole = "owner";
    auth.user.workspaceRoleDefault = "manager";
    auth.projects = [{ id: "project-1", name: "Fast Workspace", organizationId: "org-1", projectRole: "manager" }];
    vi.mocked(prefetchPrimaryRoute).mockClear();
  });

  it("keeps the workspace header intact when the browser parses its markup", () => {
    const { container } = renderPage();
    const header = container.querySelector("main header")!;
    const parsed = new DOMParser().parseFromString(header.outerHTML, "text/html");
    expect(header).toHaveTextContent("Workspace access");
    expect(parsed.querySelector("header")?.isEqualNode(header)).toBe(true);
    expect(header.querySelector("span div")).toBeNull();
  });

  it.each([
    ["client", "org-1"], ["manager", "org-2"], ["dev", "org-2"], ["unknown", "org-1"], ["", "org-1"]
  ])("skips pointer and keyboard Memory reads for %s in %s", async (projectRole, organizationId) => {
    Object.assign(auth.projects[0], { projectRole, organizationId });
    renderPage();
    const card = screen.getByRole("button", { name: /Fast Workspace/ });
    await userEvent.hover(card);
    card.focus();
    if (projectRole === "" || projectRole === "unknown") {
      expect(card).toBeDisabled();
      expect(card).not.toHaveFocus();
    } else expect(card).toHaveFocus();
    expect(prefetchPrimaryRoute).not.toHaveBeenCalled();
  });

  it.each(["dev", "manager"])("keeps same-organization %s prefetch", async projectRole => {
    auth.projects[0].projectRole = projectRole;
    renderPage();
    const card = screen.getByRole("button", { name: /Fast Workspace/ });
    await userEvent.hover(card);
    card.focus();
    expect(prefetchPrimaryRoute).toHaveBeenCalledWith("/memory", "project-1", projectRole === "manager");
  });

  it("does not infer developer rights when the grant is missing", async () => {
    Object.assign(auth.projects[0], { projectRole: undefined });
    renderPage();
    const card = screen.getByRole("button", { name: /Fast Workspace/ });
    expect(card).toHaveAccessibleName(/access unavailable/i);
    expect(card).toBeDisabled();
    await userEvent.click(card);
    expect(auth.selectProject).not.toHaveBeenCalled();
  });

  it("distinguishes identical project names in different organizations without a misleading sample name", async () => {
    const first = { ...auth.projects[0], name: "Cedar Checkout", organizationName: "First team" };
    const second = { ...first, id: "project-2", organizationId: "org-2", organizationName: "Second team" };
    auth.projects = [first, second];
    renderPage();
    for (const team of ["First", "Second"]) {
      await waitFor(() => expect(screen.getByRole("button", { name: new RegExp("Cedar Checkout.*" + team + " team") })).toBeVisible());
    }
    expect(screen.getByRole("textbox", { name: "New workspace name" })).toHaveAttribute("placeholder", "Enter a product or team name");
  });

  it.each([
    ["member", "manager", true], ["owner", "dev", false], ["admin", "client", false],
  ] as const)("uses the organization manager grant for %s with %s access", (globalRole, role, visible) => {
    auth.user.globalRole = globalRole;
    auth.user.workspaceRoleDefault = role;
    renderPage();
    expect(Boolean(screen.queryByLabelText("New workspace name"))).toBe(visible);
  });

  it("keeps a visible label and length guidance after a name is entered", async () => {
    const user = userEvent.setup();
    renderPage();
    const name = screen.getByRole("textbox", { name: "New workspace name" });
    const label = screen.getByText("New workspace name", { selector: "label" });
    await user.click(label);
    expect(name).toHaveFocus();
    await user.keyboard("Cedar");
    expect(label).toBeVisible();
    expect(name).toHaveValue("Cedar");
    expect(name).toHaveAccessibleDescription(/at least two characters/);
  });

  it("opens a workspace in the active organization before persistence finishes", async () => {
    const selection = deferred<(typeof auth.projects)[number]>();
    auth.selectProject.mockReturnValue(selection.promise);
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: /Fast Workspace/ }));

    expect(auth.selectProject).toHaveBeenCalledWith("project-1", { optimistic: true });
    expect(screen.getByText("Memory opened")).toBeInTheDocument();
    selection.resolve(auth.projects[0]);
  });

  it('shows a failed sign-out without abandoning the workspace chooser',async()=>{
    auth.signOut.mockRejectedValue(new Error('Sign-out was not confirmed'));
    renderPage();
    await userEvent.click(screen.getByRole('button',{name:'Log out'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-out was not confirmed');
    expect(screen.getByRole('heading',{name:'Choose a workspace'})).toBeInTheDocument();
  });

  it("waits for server confirmation when switching organizations", async () => {
    const selection = deferred<(typeof auth.projects)[number]>();
    auth.projects[0].organizationId = "org-2";
    auth.selectProject.mockReturnValue(selection.promise);
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: /Fast Workspace/ }));
    expect(auth.selectProject).toHaveBeenCalledWith("project-1", { optimistic: false });
    expect(screen.queryByText("Memory opened")).not.toBeInTheDocument();

    selection.resolve(auth.projects[0]);
    await screen.findByText("Memory opened");
  });

  it("returns to the chooser and reports a rejected optimistic switch", async () => {
    const selection = deferred<(typeof auth.projects)[number]>();
    auth.selectProject.mockReturnValue(selection.promise);
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: /Fast Workspace/ }));
    expect(screen.getByText("Memory opened")).toBeInTheDocument();
    selection.reject(new Error("Workspace access is no longer available."));

    await waitFor(() => expect(screen.getByText("Workspace access is no longer available.")).toBeInTheDocument());
  });
});
