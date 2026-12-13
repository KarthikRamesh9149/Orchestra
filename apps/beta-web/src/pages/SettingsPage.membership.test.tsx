import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, useToastStore } from "../components/ui/Toaster";
import { ApiError } from "../lib/api/client";
import * as settings from "../lib/api/settings";
import type { Member, Workspace, WorkspaceInvite } from "../lib/types/integrations";
import { SettingsPage } from "./SettingsPage";

const auth = vi.hoisted(() => ({
  user: { id: "owner", orgId: "tenant", email: "owner@example.test", globalRole: "member" },
  activeProject: { id: "local-project", organizationId: "tenant", projectRole: "manager" },
  refreshProject: vi.fn(),
}));
vi.mock("../context/AuthContext", () => ({ useAuth: () => auth }));
vi.mock("../lib/api/settings", async (original) => ({
  ...await original<typeof import("../lib/api/settings")>(),
  getWorkspace: vi.fn(), getMembersList: vi.fn(), listWorkspaceInvites: vi.fn(),
  inviteMember: vi.fn(), revokeWorkspaceInvite: vi.fn(), removeMember: vi.fn(),
  updateWorkspace: vi.fn(), updateMemberRole: vi.fn(), setTruthApprover: vi.fn(),
  getIntegrationsList: async () => [], getProfile: async () => null, getLinkedAccounts: async () => [],
  getAppearancePreference: async () => ({ theme: "auto" }), getSessions: async () => [],
}));

const workspace: Workspace = {
  id: "local-project", name: "Confidential team", slug: "private-slug", plan: "beta", createdAt: "",
};
const member: Member = {
  id: "dev", name: "Old collaborator", email: "old@example.test", isCurrentUser: false,
  status: "active", role: "dev", initials: "OC", avatarColor: "blue", canApproveTruthChanges: false,
};
const issued: WorkspaceInvite = {
  id: "issued", code: "F8KZ42", codePrefix: "F8K", invitedEmail: "guest@example.test", state: "pending",
  projectRole: "dev", canApproveTruthChanges: false, maxUses: 1, useCount: 0,
  expiresAt: "2099-01-01T00:00:00Z", revokedAt: null, createdAt: "", emailDeliveryStatus: "sent",
  emailDeliveryProvider: "gmail", emailSentAt: null, emailDeliveryError: null,
};
const listed = { ...issued, code: null };
const denied = (status = 403) => new ApiError({ status, code: "manager_access_required", message: "Denied guest@example.test" });
const panel = () => within(screen.getByRole("region", { name: "Workspace" }));
const page = () => <><SettingsPage /><Toaster /></>;
const button = (name: string) => panel().getByRole("button", { name });

function pending<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  auth.user = { id: "owner", orgId: "tenant", email: "owner@example.test", globalRole: "member" };
  auth.activeProject = { id: "local-project", organizationId: "tenant", projectRole: "manager" };
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(settings.getWorkspace).mockResolvedValue(workspace);
  vi.mocked(settings.getMembersList).mockResolvedValue([member]);
  vi.mocked(settings.listWorkspaceInvites).mockResolvedValueOnce([]).mockResolvedValue([listed]);
  vi.mocked(settings.inviteMember).mockResolvedValue(issued);
});
afterEach(() => useToastStore.setState({ toasts: [] }));

async function open() {
  const view = render(page());
  await panel().findByText(member.name);
  return view;
}

async function issue() {
  fireEvent.click(button("Invite"));
  fireEvent.change(panel().getByLabelText("Invite email"), { target: { value: issued.invitedEmail } });
  await act(async () => { fireEvent.click(button("Create invite")); });
}

function purged() {
  expect(document.body).not.toHaveTextContent(/F8K|guest@example|Old collaborator|old@example|private-slug|Confidential team/);
  expect(panel().queryByRole("button", { name: /^(Copy|Revoke|Invite)$/ })).toBeNull();
  expect(panel().queryByDisplayValue(issued.invitedEmail)).toBeNull();
}

describe("workspace authority changes", () => {
  it.each(["getWorkspace", "getMembersList", "listWorkspaceInvites"] as const)(
    "renders no partial data when %s initially denies access", async reader => {
      vi.mocked(settings[reader]).mockReset().mockRejectedValue(denied());
      render(page());
      // Denial unmounts the panel. Wait on the document for its replacement.
      await screen.findByText("Access unavailable");
      expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
      purged();
    }
  );

  it("clears a typed email and skips reads if the project no longer belongs to the active organization", async () => {
    const view = await open();
    fireEvent.click(button("Invite"));
    fireEvent.change(panel().getByLabelText("Invite email"), { target: { value: issued.invitedEmail } });
    auth.activeProject.organizationId = "foreign";
    view.rerender(page());
    purged();
    expect(settings.getWorkspace).toHaveBeenCalledOnce();
  });

  it("withholds the one-time code until refresh succeeds and clears the panel on denial", async () => {
    await open();
    const refresh = pending<WorkspaceInvite[]>();
    vi.mocked(settings.listWorkspaceInvites).mockReturnValueOnce(refresh.promise);
    await issue();
    const revealedEarly = panel().queryByText("F8KZ42") !== null;
    await act(async () => refresh.reject(denied()));
    purged();
    expect(revealedEarly).toBe(false);
    expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
  });

  it("clears prior results on denied revoke, including address in the global toast", async () => {
    await open();
    await issue();
    expect(button("Copy")).toBeEnabled();
    vi.mocked(settings.revokeWorkspaceInvite).mockRejectedValueOnce(denied());
    await act(async () => { fireEvent.click(button("Revoke")); });
    purged();
    expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
  });

  it.each(["owner", "tenant", "project", "role", "authority"])("never reuses prior results after a change of %s", async (field) => {
    const view = await open();
    await issue();
    expect(button("Copy")).toBeEnabled();
    vi.mocked(settings.getMembersList).mockResolvedValue([]);
    vi.mocked(settings.listWorkspaceInvites).mockResolvedValue([]);
    if (field === "owner") auth.user.id = "different";
    if (field === "tenant") auth.user.orgId = auth.activeProject.organizationId = "different";
    if (field === "role") auth.activeProject.projectRole = "dev";
    if (field === "authority") auth.user.globalRole = "admin";
    if (field === "project") auth.activeProject.id = "different";
    vi.mocked(settings.getWorkspace).mockResolvedValue({ ...workspace, id: auth.activeProject.id, name: "Changed", slug: "changed" });
    view.rerender(page());
    expect(panel().queryByText("F8KZ42")).toBeNull();
    await panel().findByText("Changed");
    expect(document.body).not.toHaveTextContent(/F8K|guest@example|Old collaborator/);
    if (field === "role") expect(panel().queryByRole("button", { name: "Invite" })).toBeNull();
  });

  it("ignores a successful pending member refresh after a different request is denied", async () => {
    await open();
    await issue();
    const refresh = pending<Member[]>();
    vi.mocked(settings.getMembersList).mockReturnValueOnce(refresh.promise);
    vi.mocked(settings.removeMember).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(button("Remove Old collaborator")); });
    expect(settings.getMembersList).toHaveBeenCalledTimes(3);
    vi.mocked(settings.revokeWorkspaceInvite).mockRejectedValueOnce(denied());
    await act(async () => { fireEvent.click(button("Revoke")); });
    await act(async () => refresh.resolve([{ ...member, name: "Late member" }]));
    purged();
    expect(document.body).not.toHaveTextContent(/Late member|removed/);
    expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
  });

  it("withdraws a pending rename refresh if another operation denies access", async () => {
    await open();
    await issue();
    const refresh = pending<void>();
    let persisted = false;
    vi.mocked(settings.updateWorkspace).mockResolvedValueOnce(workspace);
    auth.refreshProject.mockImplementationOnce(async (isCurrent?: () => boolean) => {
      await refresh.promise;
      if (!isCurrent || isCurrent()) persisted = true;
      return auth.activeProject;
    });
    fireEvent.click(button("Edit"));
    await act(async () => { fireEvent.click(button("Save")); });
    expect(auth.refreshProject).toHaveBeenCalledOnce();
    vi.mocked(settings.revokeWorkspaceInvite).mockRejectedValueOnce(denied());
    await act(async () => { fireEvent.click(button("Revoke")); });
    purged();
    await act(async () => refresh.resolve());
    expect(persisted).toBe(false);
    expect(document.body).not.toHaveTextContent("Workspace name updated");
  });

  it.each(["remove", "role", "approval", "rename", "rename refresh", "invitation"] as const)(
    "revokes the entire panel on %s denial", async operation => {
      await open();
      await issue();
      if (operation === "remove") {
        vi.mocked(settings.removeMember).mockRejectedValueOnce(denied(404));
        await act(async () => { fireEvent.click(button("Remove Old collaborator")); });
      } else if (operation === "role") {
        vi.mocked(settings.updateMemberRole).mockRejectedValueOnce(denied(401));
        await act(async () => { fireEvent.change(panel().getByLabelText("Role for Old collaborator"), { target: { value: "client" } }); });
      } else if (operation === "approval") {
        vi.mocked(settings.setTruthApprover).mockRejectedValueOnce(denied());
        await act(async () => { fireEvent.click(button("Grant approval")); });
      } else if (operation === "invitation") {
        vi.mocked(settings.inviteMember).mockRejectedValueOnce(denied());
        await issue();
      } else {
        if (operation === "rename") vi.mocked(settings.updateWorkspace).mockRejectedValueOnce(denied());
        else {
          vi.mocked(settings.updateWorkspace).mockResolvedValueOnce(workspace);
          auth.refreshProject.mockRejectedValueOnce(denied());
        }
        fireEvent.click(button("Edit"));
        await act(async () => { fireEvent.click(button("Save")); });
      }
      purged();
      expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
    }
  );

  it("applies a late sibling denial after a transient error already rejected the refresh", async () => {
    await open();
    await issue();
    const invites = pending<WorkspaceInvite[]>();
    vi.mocked(settings.listWorkspaceInvites).mockReturnValueOnce(invites.promise);
    vi.mocked(settings.getMembersList).mockRejectedValueOnce(new Error("Temporary failure"));
    vi.mocked(settings.removeMember).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(button("Remove Old collaborator")); });
    expect(panel().getByRole("alert")).toHaveTextContent("Temporary failure");
    await act(async () => invites.reject(denied()));
    purged();
    expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
  });

  it("drops an unconfirmed code when a successful refresh reports a revoked invitation", async () => {
    await open();
    vi.mocked(settings.listWorkspaceInvites).mockResolvedValueOnce([{ ...listed, state: "revoked" }]);
    await issue();
    expect(panel().getByText("revoked")).toBeVisible();
    expect(panel().queryByText("F8KZ42")).toBeNull();
    expect(panel().queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("discards a late issue after demotion without a second team refresh or toast", async () => {
    const view = await open();
    const post = pending<WorkspaceInvite>();
    vi.mocked(settings.inviteMember).mockReturnValueOnce(post.promise);
    await issue();
    auth.activeProject.projectRole = "dev";
    vi.mocked(settings.getMembersList).mockResolvedValueOnce([]);
    view.rerender(page());
    await panel().findByText("Team (0)");
    await act(async () => post.resolve(issued));
    expect(settings.listWorkspaceInvites).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(document.body).not.toHaveTextContent(/F8K|guest@example|Old collaborator/);
  });

  it("purges a demoted manager immediately, without waiting for other reads", async () => {
    await open();
    await issue();
    const delayed = pending<WorkspaceInvite[]>();
    vi.mocked(settings.listWorkspaceInvites).mockReturnValueOnce(delayed.promise);
    vi.mocked(settings.getMembersList).mockResolvedValueOnce([{ ...member, isCurrentUser: true }]);
    vi.mocked(settings.removeMember).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(button("Remove Old collaborator")); });
    purged();
    await act(async () => delayed.resolve([listed]));
    purged();
    expect(panel().getByRole("alert")).toHaveTextContent("Access unavailable");
  });

  it("retries only with new reads and never restores a one-time code", async () => {
    await open();
    await issue();
    vi.mocked(settings.revokeWorkspaceInvite).mockRejectedValueOnce(denied());
    await act(async () => { fireEvent.click(button("Revoke")); });
    purged();
    await act(async () => { fireEvent.click(button("Retry")); });
    expect(settings.getWorkspace).toHaveBeenCalledTimes(2);
    expect(settings.listWorkspaceInvites).toHaveBeenCalledTimes(3);
    expect(button("Revoke")).toBeVisible();
    expect(panel().queryByText("F8KZ42")).toBeNull();
  });
});
