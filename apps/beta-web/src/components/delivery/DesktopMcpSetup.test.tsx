import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAgentSetup } from "./McpAgentSetup";

const props = { actorUserId: "owner", projectId: "project", packId: "current", targetAgent: "codex" as const, toast: vi.fn() };
const entry = {
  id: "pairing", projectId: props.projectId, client: "codex", packId: props.packId, status: "active",
  setup: "current-config", expiresAt: new Date(Date.now() + 3600000).toISOString()
};
const result = (pairings: unknown[], overrides = {}) => ({
  ok: true, data: { version: 1, projectId: props.projectId, actorUserId: props.actorUserId, pairings, ...overrides }
});

function install() {
  const inspect = vi.fn().mockResolvedValue(result([entry]));
  const revoke = vi.fn().mockResolvedValue({ ok: true });
  const copyText = vi.fn().mockResolvedValue({ ok: true });
  const pair = vi.fn().mockResolvedValue({ ok: true });
  const bootstrap = vi.fn().mockResolvedValue({ ok: true, data: {
    user: { id: props.actorUserId }, workspaces: [{ current: true, projectId: props.projectId }]
  } });
  vi.stubGlobal("orchestra", { mcp: { inspect, revoke, pair }, bootstrap, copyText });
  return { inspect, revoke, pair, copyText };
}

describe("desktop project pairings", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps all this project's entries revocable while limiting setup to the current pack and agent", async () => {
    const user = userEvent.setup();
    const { inspect, revoke } = install();
    const older = { ...entry, id: "old", packId: "previous", setup: "older-config" };
    const other = { ...entry, id: "other", projectId: "foreign", packId: "foreign-pack", setup: "foreign-config" };
    const differentClient = { ...entry, id: "alternate", client: "cursor", setup: "wrong-agent" };
    inspect.mockResolvedValueOnce(result([entry, older, other, differentClient]))
      .mockResolvedValue(result([entry, differentClient]));
    render(<McpAgentSetup {...props} />);
    expect(await screen.findByText("current-config")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Copy agent configuration" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Revoke pairing" })).toHaveLength(3);
    expect(screen.queryByText(/older-config|foreign-config|foreign-pack|wrong-agent/)).toBeNull();
    const old = screen.getByRole("article", { name: "Codex · previous" });
    expect(old.querySelector("time")).toHaveAttribute("datetime", older.expiresAt);
    await user.click(within(old).getByRole("button", { name: "Revoke pairing" }));
    expect(revoke).toHaveBeenCalledWith(older.id);
    expect(screen.queryByText("previous")).toBeNull();
  });

  it("rechecks the grant at copy time and clears an invalidated setup", async () => {
    const user = userEvent.setup();
    const { inspect, copyText } = install();
    inspect.mockResolvedValueOnce(result([entry])).mockResolvedValue(result([{ ...entry, status: "unverified" }]));
    render(<McpAgentSetup {...props} />);
    await user.click(await screen.findByRole("button", { name: "Copy agent configuration" }));
    expect(copyText).not.toHaveBeenCalled();
    expect(screen.queryByText(entry.setup)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("pairing changed");
    expect(screen.getByRole("button", { name: "Revoke pairing" })).toBeEnabled();
  });

  it("discards an old inspection after the user or project changes, including a pending copy", async () => {
    const user = userEvent.setup();
    const { inspect, copyText } = install();
    const view = render(<McpAgentSetup {...props} />);
    expect(await screen.findByText(entry.setup)).toBeVisible();
    let finish!: (value: unknown) => void;
    inspect.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await user.click(screen.getByRole("button", { name: "Copy agent configuration" }));
    view.rerender(<McpAgentSetup {...props} actorUserId="other-user" projectId="new-project" />);
    expect(screen.queryByText(entry.setup)).toBeNull();
    await act(async () => { finish(result([entry])); });
    expect(copyText).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Revoke pairing" })).toBeNull();
  });

  it("keeps a pre-upgrade native response revoke-only and never uses its insecure setup text", async () => {
    const { inspect } = install();
    inspect.mockResolvedValue({ ok: true, data: [entry] });
    render(<McpAgentSetup {...props} />);
    expect(await screen.findByText(/Update Orchestra/)).toBeVisible();
    expect(screen.queryByText(entry.setup)).toBeNull();
    expect(screen.getByRole("button", { name: "Create desktop pairing" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Revoke pairing" })).toBeEnabled();
  });

  it("supports retry after failed revocation without claiming success", async () => {
    const user = userEvent.setup();
    const { inspect, revoke } = install();
    revoke.mockResolvedValueOnce({ ok: false });
    render(<McpAgentSetup {...props} packId={null} />);
    await user.click(await screen.findByRole("button", { name: "Revoke pairing" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Revocation could not be confirmed");
    expect(screen.queryByText(entry.setup)).toBeNull();
    inspect.mockResolvedValue(result([]));
    await user.click(screen.getByRole("button", { name: "Revoke pairing" }));
    await waitFor(() => expect(screen.getByText("No desktop pairings in this project.")).toBeVisible());
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("pairs VS Code only when selected and verifies its own exact setup before copying", async () => {
    const user = userEvent.setup();
    const { inspect, pair, copyText } = install();
    const vsCode = { ...entry, id: "vscode-grant", client: "vscode", setup: "scoped-vscode-config" };
    inspect.mockResolvedValueOnce(result([entry])).mockResolvedValueOnce(result([entry]))
      .mockResolvedValue(result([entry, vsCode]));
    const view = render(<McpAgentSetup {...props} />);
    const clients = await screen.findByRole("combobox", { name: "Desktop MCP client" });
    expect(clients).toHaveValue("codex");
    expect(await screen.findByText("current-config")).toBeVisible();
    await user.selectOptions(clients, "vscode");
    expect(screen.queryByText("current-config")).toBeNull();
    expect(screen.getByText(/No Orchestra extension is required/)).toBeVisible();
    const scope = { projectId: props.projectId, packId: props.packId, client: "vscode" };
    expect(inspect).toHaveBeenLastCalledWith({ ...scope, actorUserId: props.actorUserId });
    expect(pair).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Create desktop pairing" }));
    expect(pair).toHaveBeenCalledWith(scope);
    expect(await screen.findByText("scoped-vscode-config")).toBeVisible();
    expect(screen.queryByText("current-config")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Copy agent configuration" }));
    expect(copyText).toHaveBeenCalledWith(vsCode.setup);
    expect(inspect).toHaveBeenLastCalledWith({ ...scope, actorUserId: props.actorUserId });
    view.rerender(<McpAgentSetup {...props} packId="next-pack" />);
    expect(clients).toHaveValue("codex");
    expect(screen.queryByText("scoped-vscode-config")).toBeNull();
    expect(inspect).toHaveBeenLastCalledWith({ ...scope, actorUserId: props.actorUserId, packId: "next-pack", client: "codex" });
    expect(await screen.findAllByRole("button", { name: "Revoke pairing" })).toHaveLength(2);
  });

  it("cancels an in-flight configuration copy when Delivery drops to revoke-only", async () => {
    const user = userEvent.setup();
    const { inspect, copyText } = install();
    const view = render(<McpAgentSetup {...props} />);
    expect(await screen.findByText(entry.setup)).toBeVisible();
    let finish!: (value: unknown) => void;
    inspect.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await user.click(screen.getByRole("button", { name: "Copy agent configuration" }));
    view.rerender(<McpAgentSetup {...props} packId={null} />);
    expect(screen.queryByText(entry.setup)).toBeNull();
    await act(async () => finish(result([entry])));
    expect(copyText).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Copy agent configuration" })).toBeNull();
    expect(screen.getByRole("button", { name: "Revoke pairing" })).toBeEnabled();
  });

});
