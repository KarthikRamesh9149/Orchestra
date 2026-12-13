import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpAgentSetup } from "./McpAgentSetup";

const mocks = vi.hoisted(() => ({
  readiness: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  revoke: vi.fn()
}));

vi.mock("../../lib/api/mcp", () => ({
  getMcpReadiness: mocks.readiness,
  listMcpTokens: mocks.list,
  createMcpToken: mocks.create,
  revokeMcpToken: mocks.revoke
}));

const readiness = {
  enabled: true,
  mode: "team_internal",
  readOnlyDefault: true,
  controlledWritesEnabled: true,
  transport: "streamable_http_json_response",
  protocolVersions: ["2025-11-25"],
  endpoint: "/v1/mcp",
  tokenStorage: "hashed_at_rest",
  limitations: []
};

describe("McpAgentSetup", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  beforeEach(() => {
    mocks.readiness.mockReset().mockResolvedValue(readiness);
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.create.mockReset().mockResolvedValue({
      token: "mcp_one-time-secret",
      tokenSecretShownOnce: true,
      tokenRecord: { id: "token-1", contextPackId: "pack-1", label: "Cursor", tokenPrefix: "mcp_one-time", mode: "team_internal", status: "active", projectIds: ["project-1"], allowedTools: ["orchestra.get_context_pack", "orchestra.record_agent_run"], readOnly: false, allowControlledWrites: true, expiresAt: null, lastUsedAt: null, revokedAt: null, createdAt: new Date().toISOString() }
    });
    mocks.revoke.mockReset();
  });

  it("provides a project-scoped Cursor configuration using an environment variable", async () => {
    render(<McpAgentSetup projectId="project-1" packId="pack-1" targetAgent="cursor" toast={vi.fn()} />);
    expect(await screen.findByText("Connect Cursor to this Preflight")).toBeVisible();
    expect(screen.getByText(/Bearer \$\{env:ORCHESTRA_MCP_TOKEN\}/)).toBeVisible();
    expect(screen.getByText(/pack-1/)).toBeVisible();
  });

  it("shows a token exactly once and requests only the selected project's Preflight and Postflight tools", async () => {
    const user = userEvent.setup();
    render(<McpAgentSetup projectId="project-1" packId="pack-1" targetAgent="codex" toast={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    expect(await screen.findByText("mcp_one-time-secret")).toBeVisible();
    expect(mocks.create).toHaveBeenCalledWith({ label: expect.stringContaining("Codex"), projectId: "project-1", contextPackId: "pack-1", includePostflight: true });
    await waitFor(() => expect(screen.getByText(/Preflight \+ Postflight/)).toBeVisible());
    mocks.revoke.mockResolvedValue({ id: "token-1", label: "Cursor", status: "revoked", tokenPrefix: "mcp_one-time" });
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    expect(mocks.revoke).toHaveBeenCalledWith("token-1");
    expect(screen.queryByText("mcp_one-time-secret")).not.toBeInTheDocument();
  });

  it("removes a displayed secret immediately when the Preflight changes", async () => {
    const user = userEvent.setup();
    const props = { projectId: "project-1", packId: "pack-1", targetAgent: "codex" as const, toast: vi.fn() };
    const view = render(<McpAgentSetup {...props} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    expect(await screen.findByText("mcp_one-time-secret")).toBeVisible();
    view.rerender(<McpAgentSetup {...props} packId="pack-2" />);
    expect(screen.queryByText("mcp_one-time-secret")).not.toBeInTheDocument();
    expect(await screen.findByText("pack-2")).toBeVisible();
  });

  it("retires an undisplayed token if its request finishes after navigation", async () => {
    const user = userEvent.setup();
    let resolve!: (value: unknown) => void;
    mocks.create.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const props = { projectId: "project-1", packId: "pack-1", targetAgent: "codex" as const, toast: vi.fn() };
    const view = render(<McpAgentSetup {...props} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    view.rerender(<McpAgentSetup {...props} projectId="project-2" packId="pack-2" />);
    resolve({ token: "unused-token", tokenRecord: { id: "unused-id", contextPackId: "pack-1" } });
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("unused-id"));
    expect(screen.queryByText("unused-token")).not.toBeInTheDocument();
  });

  it("revokes a broader grant from an older server without displaying it", async () => {
    const user = userEvent.setup();
    mocks.create.mockResolvedValueOnce({ token: "too-broad", tokenRecord: { id: "unbound" } });
    render(<McpAgentSetup projectId="project-1" packId="pack-1" targetAgent="codex" toast={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("unbound"));
    expect(screen.queryByText("too-broad")).not.toBeInTheDocument();
  });

  it("lets an owner revoke an older token beyond the first eight entries", async () => {
    const user = userEvent.setup();
    mocks.list.mockResolvedValueOnce(Array.from({ length: 9 }, (_, i) => ({
      id: "token-" + i, label: "Agent " + i, projectIds: ["project-1"], status: i < 8 ? "revoked" : "active"
    })));
    mocks.revoke.mockResolvedValue({ id: "token-8", label: "Agent 8", status: "revoked" });
    render(<McpAgentSetup projectId="project-1" packId="pack-1" targetAgent="codex" toast={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Show all project tokens" }));
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    expect(mocks.revoke).toHaveBeenCalledWith("token-8");
  });

  it("limits copy to active desktop pairings and keeps expired and legacy entries revocable", async () => {
    const user = userEvent.setup();
    const rows = ["active", "expired", "pair_again"].map((status, i) => ({
      id: "native-" + i, projectId: "project-1", packId: "pack-1", client: "codex", status,
      expiresAt: new Date(status === "expired" ? 0 : Date.now() + 60_000).toISOString(), setup: "setup-" + i
    }));
    const scoped = (pairings: unknown[]) => ({ ok: true, data: { version: 1, actorUserId: "actor-1", projectId: "project-1", pairings } });
    const inspect = vi.fn().mockResolvedValueOnce(scoped(rows)).mockResolvedValue(scoped(rows.slice(0, 2)));
    const revoke = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("orchestra", { mcp: { inspect, revoke } });
    render(<McpAgentSetup actorUserId="actor-1" projectId="project-1" packId="pack-1" targetAgent="codex" toast={vi.fn()} />);
    expect(await screen.findByText("setup-0")).toBeVisible();
    expect(screen.queryByText("setup-1")).not.toBeInTheDocument();
    expect(screen.queryByText("setup-2")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Copy agent configuration" })).toHaveLength(1);
    await user.click(screen.getAllByRole("button", { name: "Revoke pairing" })[2]);
    expect(revoke).toHaveBeenCalledWith("native-2");
    expect(screen.getAllByRole("button", { name: "Revoke pairing" })).toHaveLength(2);
  });

  it.each([false, true])("keeps shared desktop token-free, including mixed preloads (local bridge %s)", async local => {
    const inspect = vi.fn();
    vi.stubGlobal("orchestraShared", { connection: { id: "shared" } });
    if (local) vi.stubGlobal("orchestra", { mcp: { inspect } });
    const props = { actorUserId: "owner", projectId: "project-1", packId: "pack-1", targetAgent: "codex" as const, toast: vi.fn() };
    const view = render(<McpAgentSetup {...props} />);
    expect(screen.getByText(/unavailable in shared desktop sessions/)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    view.rerender(<McpAgentSetup {...props} packId={null} />);
    expect(screen.queryByRole("button")).toBeNull();
    for (const request of [inspect, mocks.readiness, mocks.list, mocks.create, mocks.revoke]) expect(request).not.toHaveBeenCalled();
  });

  it("keeps only project-scoped revocation after losing the selected hosted pack", async () => {
    const user = userEvent.setup();
    const props = { actorUserId: "owner", projectId: "project-1", packId: "pack-1", targetAgent: "codex" as const, toast: vi.fn() };
    const view = render(<McpAgentSetup {...props} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    expect(await screen.findByText("mcp_one-time-secret")).toBeVisible();
    mocks.list.mockResolvedValue([
      { id: "token-1", label: "previous task name", tokenPrefix: "prefix", projectIds: ["project-1"], status: "active" },
      { id: "other", label: "foreign task", tokenPrefix: "other-prefix", projectIds: ["project-2"], status: "active" },
    ]);
    mocks.revoke.mockResolvedValue({ id: "token-1", status: "revoked" });
    view.rerender(<McpAgentSetup {...props} packId={null} />);
    expect(screen.queryByText("mcp_one-time-secret")).toBeNull();
    expect(await screen.findByText("Revoke existing project tokens")).toBeVisible();
    expect(screen.queryByText(/previous task name|foreign task|other-prefix|ORCHESTRA_MCP_TOKEN/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Create|Copy/ })).toBeNull();
    expect(mocks.readiness).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    expect(mocks.revoke).toHaveBeenCalledWith("token-1");
  });

  it("retires a token with the right pack but an unexpected project scope", async () => {
    const user = userEvent.setup();
    mocks.create.mockResolvedValueOnce({ token: "too-broad", tokenRecord: {
      id: "over-scoped", contextPackId: "pack-1", projectIds: ["project-1", "project-2"]
    } });
    render(<McpAgentSetup projectId="project-1" packId="pack-1" targetAgent="codex" toast={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Create Codex token" }));
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("over-scoped"));
    expect(screen.queryByText("too-broad")).toBeNull();
  });

});
