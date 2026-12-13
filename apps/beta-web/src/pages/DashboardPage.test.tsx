import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api/client";
import type { DashboardData } from "../lib/api/dashboard";
import type { Subscription } from "../lib/types/dashboard";
import { DashboardPage, monthlyEquivalent, safeExternalUrl } from "./DashboardPage";

const mocks = vi.hoisted(() => ({
  projectId: "project-1", role: "manager",
  getDashboard: vi.fn(), refreshDashboard: vi.fn(), listSubscriptions: vi.fn(),
  createSubscription: vi.fn(), updateSubscription: vi.fn(), deleteSubscription: vi.fn(),
}));

vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ activeProject: { id: mocks.projectId, projectRole: mocks.role } }),
}));
vi.mock("../lib/api/dashboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api/dashboard")>();
  return { ...actual, ...mocks };
});

const created: Subscription = {
  id: "sub-1", name: "Supabase Pro", category: "DATABASE", cost: 25, billingType: "monthly", status: "active",
  provider: "Supabase", externalRef: "https://supabase.com/dashboard", renewsAt: null,
  iconLabel: "S", iconBg: "#eee", iconTextColor: "#111",
};
const dashboard: DashboardData = {
  stats: [], team: [], changes: [], calendarEvents: [], slackMessages: [], gitCommits: [], activity: [], socratesQueries: [],
  subscriptions: [], updatedAt: "2026-08-20T02:00:00.000Z",
};

describe("Dashboard backend actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectId = "project-1";
    mocks.role = "manager";
    mocks.getDashboard.mockResolvedValue(dashboard);
    mocks.listSubscriptions.mockResolvedValue([created]);
    mocks.createSubscription.mockResolvedValue(created);
  });

  it("only links safe provider URLs and computes comparable monthly active cost", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("https://provider.example/account")).toBe("https://provider.example/account");
    expect(monthlyEquivalent({ ...created, cost: 120, billingType: "annual" })).toBe(10);
    expect(monthlyEquivalent({ ...created, status: "paused" })).toBe(0);
  });

  it("creates through the backend and reloads the authoritative list", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: /add subscription/i }));
    await user.type(screen.getByLabelText("Service name"), "Supabase Pro");
    await user.type(screen.getByLabelText("Cost"), "25");
    await user.type(screen.getByLabelText("Provider"), "Supabase");
    await user.type(screen.getByLabelText("External reference"), "https://supabase.com/dashboard");
    await user.click(screen.getByRole("button", { name: /^add subscription$/i }));

    await waitFor(() => expect(mocks.createSubscription).toHaveBeenCalledWith("project-1", expect.objectContaining({ name: "Supabase Pro", cost: 25, provider: "Supabase" })));
    expect(mocks.listSubscriptions).toHaveBeenCalledWith("project-1");
    expect(await screen.findByText("Supabase Pro")).toBeInTheDocument();
  });

  it("hides unverifiable data and reports refresh failures with the backend code", async () => {
    mocks.getDashboard.mockResolvedValue({ ...dashboard, subscriptions: [created] });
    mocks.refreshDashboard.mockRejectedValue(new ApiError({ status: 503, code: "dashboard_refresh_failed", message: "Fresh data is temporarily unavailable." }));
    const user = userEvent.setup();
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    expect(await screen.findByText("Supabase Pro")).toBeVisible();
    await user.click(await screen.findByRole("button", { name: /updated/i }));
    expect(await screen.findByText("Fresh data is temporarily unavailable.")).toBeInTheDocument();
    expect(screen.getByText(/dashboard_refresh_failed/)).toBeInTheDocument();
    expect(screen.queryByText("Supabase Pro")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
  });

  it("omits expenses and their actions when the deployment has disabled them", async () => {
    mocks.getDashboard.mockResolvedValue({...dashboard, subscriptions:[created], subscriptionsEnabled:false});
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByRole("heading", {name:"Recent changes"});
    expect(screen.queryByText("Supabase Pro")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name:/add subscription/i})).not.toBeInTheDocument();
  });

  it("updates and deletes through the backend, reloading after each mutation", async () => {
    const updated = { ...created, cost: 30, status: "paused" as const };
    mocks.getDashboard.mockResolvedValue({ ...dashboard, subscriptions: [created] });
    mocks.updateSubscription.mockResolvedValue(updated);
    mocks.deleteSubscription.mockResolvedValue(undefined);
    mocks.listSubscriptions.mockResolvedValueOnce([updated]).mockResolvedValueOnce([]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: "Edit Supabase Pro" }));
    await user.clear(screen.getByLabelText("Cost"));
    await user.type(screen.getByLabelText("Cost"), "30");
    await user.selectOptions(screen.getByLabelText("Status"), "paused");
    fireEvent.input(screen.getByLabelText("Renewal date"), { target: { value: "2026-09-15" } });
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mocks.updateSubscription).toHaveBeenCalledWith("project-1", "sub-1", expect.objectContaining({
      cost: 30,
      status: "paused",
      renewsAt: "2026-09-15T00:00:00.000Z",
    })));
    expect(await screen.findByText("$30.00")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete Supabase Pro" }));
    await waitFor(() => expect(mocks.deleteSubscription).toHaveBeenCalledWith("project-1", "sub-1"));
    expect(await screen.findByText("No project subscriptions have been added.")).toBeInTheDocument();
  });
});

describe("Dashboard scope and refresh", () => {
  const old = { ...dashboard, subscriptions: [created] };
  beforeEach(() => {
    mocks.projectId = "project-1";
    mocks.role = "manager";
    mocks.getDashboard.mockResolvedValue(old);
  });

  it("withdraws previously displayed evidence and management actions after denied access", async () => {
    mocks.refreshDashboard.mockRejectedValueOnce(new ApiError({ status: 403, code: "forbidden", message: "Project access withdrawn." }));
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByText("Supabase Pro");
    const refresh = screen.getByRole("button", { name: /updated/i });
    fireEvent.click(refresh);
    await screen.findByText("Project access withdrawn.");
    expect(screen.queryByText("Supabase Pro")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add subscription/i })).not.toBeInTheDocument();
  });

  it.each(["project", "role"])("drops prior records and aborts a late refresh on a %s switch", async (scope) => {
    let resolve!: (result: DashboardData) => void;
    mocks.refreshDashboard.mockReturnValueOnce(new Promise<DashboardData>(done => { resolve = done; }));
    const view = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByText("Supabase Pro");
    fireEvent.click(screen.getByRole("button", { name: /updated/i }));
    const signal = mocks.refreshDashboard.mock.lastCall?.[1] as AbortSignal;
    mocks.getDashboard.mockResolvedValue(dashboard);
    if (scope === "role") mocks.role = "dev";
    else mocks.projectId = "project-2";
    view.rerender(<MemoryRouter><DashboardPage /></MemoryRouter>);
    expect(screen.queryByText("Supabase Pro")).not.toBeInTheDocument();
    expect(signal.aborted).toBe(true);
    resolve(old);
    await screen.findByText("No project subscriptions have been added.");
    expect(screen.queryByText("Supabase Pro")).not.toBeInTheDocument();
  });
});

describe("Subscription writes and follow-up reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectId = "project-1";
    mocks.role = "manager";
    mocks.getDashboard.mockResolvedValue({...dashboard, subscriptions:[created]});
    mocks.createSubscription.mockResolvedValue(created);
    mocks.updateSubscription.mockResolvedValue(created);
    mocks.deleteSubscription.mockResolvedValue({});
    mocks.listSubscriptions.mockResolvedValue([created]);
  });

  it.each(["create", "update", "delete", "list"] as const)("withdraws stale rows and actions on a denied %s", async cause => {
    const denied = new ApiError({status:403, code:"forbidden", message:"Access changed."});
    const request = {create:mocks.createSubscription, update:mocks.updateSubscription, delete:mocks.deleteSubscription,
      list:mocks.listSubscriptions}[cause];
    request.mockRejectedValueOnce(denied);
    const user = userEvent.setup();
    render(<MemoryRouter><DashboardPage/></MemoryRouter>);
    await screen.findByText("Supabase Pro");
    if (cause === "delete") {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      await user.click(screen.getByRole("button", {name:"Delete Supabase Pro"}));
      confirm.mockRestore();
    } else if (cause === "update") {
      await user.click(screen.getByRole("button", {name:"Edit Supabase Pro"}));
      await user.click(screen.getByRole("button", {name:"Save Changes"}));
    } else {
      await user.click(screen.getByRole("button", {name:/add subscription/i}));
      await user.type(screen.getByLabelText("Service name"), "Other");
      await user.type(screen.getByLabelText("Cost"), "5");
      await user.click(screen.getByRole("button", {name:/^add subscription$/i}));
    }
    expect(await screen.findByRole("alert")).toHaveTextContent("Access changed.");
    expect(screen.queryByText("Supabase Pro")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button",{name:/edit |delete |add subscription/i})).toBeNull();
    expect(request).toHaveBeenCalledOnce();
    if (cause === "list") expect(screen.getByRole("alert")).toHaveTextContent("Subscription saved.");
  });

  it("confirms a saved record, then retries only the failed read without duplicating the write", async () => {
    mocks.listSubscriptions.mockRejectedValueOnce(new Error("Server busy."));
    const user = userEvent.setup();
    render(<MemoryRouter><DashboardPage/></MemoryRouter>);
    await user.click(await screen.findByRole("button", {name:/add subscription/i}));
    await user.type(screen.getByLabelText("Service name"), "Other");
    await user.type(screen.getByLabelText("Cost"), "5");
    await user.click(screen.getByRole("button", {name:/^add subscription$/i}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Subscription saved. The updated list couldn’t be loaded.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Supabase Pro")).toBeNull();
    await user.click(screen.getByRole("button", {name:"Retry"}));
    expect(await screen.findByText("Supabase Pro")).toBeVisible();
    expect(mocks.createSubscription).toHaveBeenCalledOnce();
    expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
  });
});

describe("Dashboard change and metric labels", () => {
  it.each([0, 1, 2])("states exact sender, role and event counts for %d results", async count => {
    const today = new Date();
    const plural = count === 1 ? "" : "s";
    const base = {trend:[], route:"/timeline", iconBg:"", iconColor:"", label:"Legacy"};
    mocks.getDashboard.mockResolvedValue({...dashboard, stats:[
      {...base,id:"slack-today", source:"slack", value:String(count)},
      {...base,id:"active-now", source:"team", value:count+" / 3"},
    ], team:Array.from({length:count}, (_,i)=>({id:String(i),name:"Dev "+i,role:"dev"})),
    calendarEvents:Array.from({length:count}, (_,i)=>({id:String(i),title:"Meeting "+i,startsAt:today.toISOString()}))});
    render(<MemoryRouter><DashboardPage/></MemoryRouter>);
    expect(await screen.findByRole("link",{name:count+" Slack message"+plural+" today"})).toBeVisible();
    expect(screen.getByRole("link",{name:count+" active member"+plural+" of 3"})).toBeVisible();
    expect(screen.getByText(count+" developer"+plural)).toBeVisible();
    expect(screen.getByRole("button",{current:"date"})).toHaveAccessibleName(expect.stringContaining(count+" event"+plural));
  });
});
