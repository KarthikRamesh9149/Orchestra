import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "../apps/desktop/src/host-client.js";
import type { ProtectedSettingsStore } from "../apps/desktop/src/protected-settings.js";
import { createDesktopPairing, inspectDesktopPairings, revokeDesktopPairing } from "../apps/desktop/src/mcp-pairing.js";
import { commandSchema } from "../apps/desktop/src/contracts.js";
import { desktopMcpInspectionSchema } from "../src/desktop/mcp-inspection.js";

function fixture() {
  const projectId = randomUUID(), actorUserId = randomUUID(), orgId = randomUUID();
  const scope = { projectId, actorUserId };
  const selected = { ...scope, packId: randomUUID(), client: "codex" as const };
  const current = { id: randomUUID(), projectId, packId: selected.packId, client: selected.client,
    tokenId: randomUUID(), token: "mcp_" + "a".repeat(43), bindingVersion: 1, expiresAt: new Date(Date.now() + 60000).toISOString() };
  const rows = [
    current,
    { ...current, id: randomUUID(), tokenId: randomUUID(), packId: randomUUID() },
    { ...current, id: randomUUID(), tokenId: randomUUID(), bindingVersion: undefined },
    { ...current, id: randomUUID(), tokenId: randomUUID(), expiresAt: new Date(0).toISOString() },
    { ...current, id: randomUUID(), tokenId: randomUUID(), projectId: randomUUID() }
  ];
  const store = { read: vi.fn().mockResolvedValue({ mcp: rows }), write: vi.fn() } as unknown as ProtectedSettingsStore;
  const verify = vi.fn().mockResolvedValue({ ok: true, data: { version: 1, verified: [current.tokenId] } });
  const request = vi.fn(async (input: { operation: string }) => input.operation === "local.bootstrap" ? {
    ok: true, data: { user: { id: actorUserId, orgId, workspaceRoleDefault: "manager" },
      workspaces: [{ current: true, projectId, organizationId: orgId, role: "manager" }] }
  } : verify(input));
  const host = { request } as unknown as HostClient;
  const inspect = (input: unknown) => inspectDesktopPairings(input, host, store, "/fixture/Orchestra", "/fixture/profile");
  return { host, store, rows, verify, scope, selected, inspect, current };
}

describe("native project pairing inspection", () => {
  it("returns only revocation metadata when no Preflight is selected", async () => {
    const { inspect, scope, verify, rows, current } = fixture();
    const result = await inspect(scope);
    expect(result.pairings.map(row => row.status)).toEqual(["stored", "stored", "pair_again", "expired"]);
    expect(verify).not.toHaveBeenCalled();
    for (const privateValue of ["setup", current.token, current.tokenId, rows[4].projectId])
      expect(JSON.stringify(result)).not.toContain(privateValue);
  });

  it("checks the stored credential on a private command and limits configuration to the single verified pack", async () => {
    const { inspect, selected, current, verify } = fixture();
    const result = await inspect(selected);
    const command = verify.mock.calls[0][0];
    expect(commandSchema.safeParse(command).success).toBe(false);
    expect(desktopMcpInspectionSchema.parse(command)).toMatchObject({ ...selected, grants: [{
      tokenId: current.tokenId, tokenHash: createHash("sha256").update(current.token).digest("hex")
    }] });
    expect(JSON.stringify(command)).not.toContain(current.token);
    expect(result.pairings[0].setup).toContain(current.id);
    expect(result.pairings.slice(1).every(row => !row.setup)).toBe(true);
    for (const privateValue of [current.token, current.tokenId, command.grants[0].tokenHash])
      expect(JSON.stringify(result)).not.toContain(privateValue);
  });

  it("retains revoke-only entries when an older verifier is unavailable or malformed", async () => {
    const { inspect, selected, current, verify } = fixture();
    verify.mockRejectedValueOnce(new Error("older runtime")).mockResolvedValueOnce({ ok: true, data: { verified: [current.tokenId] } });
    for (let i = 0; i < 2; i++) {
      const { pairings } = await inspect(selected);
      expect(pairings[0]).toMatchObject({ id: current.id, status: "unverified" });
      expect(pairings[0]).not.toHaveProperty("setup");
    }
  });

  it("rejects a changed actor, a mismatched project and foreign pairing revocation", async () => {
    const { inspect, scope, host, rows, store, verify } = fixture();
    await expect(inspect({ ...scope, actorUserId: randomUUID() })).rejects.toThrow("Workspace changed");
    await expect(inspect({ ...scope, projectId: rows[4].projectId })).rejects.toThrow("Workspace changed");
    await expect(revokeDesktopPairing(rows[4].id, host, store)).rejects.toThrow("Pairing unavailable");
    expect(store.write).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("native pairing capacity", () => {
  afterEach(() => vi.unstubAllGlobals());

  function fullStore() {
    const { host, selected, current } = fixture();
    const input = { projectId: selected.projectId, packId: selected.packId, client: "vscode" as const };
    const rows = Array.from({ length: 8 }, (_, index) => ({
      ...current, id: randomUUID(), tokenId: randomUUID(),
      // Older entries may belong to projects the owner can no longer open.
      projectId: index < 2 ? input.projectId : randomUUID(), bindingVersion: index === 4 ? undefined : 1,
    }));
    const state = { version: 1, mcp: rows, ai: null };
    const write = vi.fn();
    const store = { read: vi.fn().mockResolvedValue(state), write } as unknown as ProtectedSettingsStore;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const runtime = Object.assign(host, { credentials: () => ({ port: 12345, bearer: "fixture", token: "fixture" }) });
    return { runtime, store, rows, write, fetch, input };
  }

  it("refuses to evict even one unexpired inaccessible or legacy pairing", async () => {
    const { runtime, store, input, write, fetch } = fullStore();
    await expect(createDesktopPairing(input, runtime, store)).rejects.toThrow("Remove an old pairing first");
    expect(write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("prunes only expired records in the successful protected write and scopes VS Code for seven days", async () => {
    const { runtime, store, rows, input, write, fetch } = fullStore();
    rows[7]!.expiresAt = new Date(0).toISOString();
    const before = Date.now();
    const tokenId = randomUUID();
    fetch.mockResolvedValueOnce(Response.json({ data: { id: input.packId } }))
      .mockResolvedValueOnce(Response.json({ data: { token: "mcp_" + "v".repeat(43), tokenRecord: { id: tokenId, contextPackId: input.packId } } }));
    const created = await createDesktopPairing(input, runtime, store);
    expect(created).toMatchObject(input);
    expect(created).not.toHaveProperty("token");
    const posted = JSON.parse(new TextDecoder().decode(fetch.mock.calls[1]![1].body));
    expect(posted).toMatchObject({ projectIds: [input.projectId], contextPackId: input.packId, mode: "local_dev",
      allowedTools: ["orchestra.get_context_pack", "orchestra.record_agent_run"], expiresAt: created.expiresAt });
    const week = 7 * 86400000;
    expect(Date.parse(posted.expiresAt)).toBeGreaterThanOrEqual(before + week);
    expect(Date.parse(posted.expiresAt)).toBeLessThanOrEqual(Date.now() + week);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith({ version: 1, ai: null, mcp: [
      ...rows.slice(0, 7), expect.objectContaining({ ...created, tokenId, bindingVersion: 1 })
    ] });
  });

  it("keeps the protected store untouched if the new scope cannot be verified", async () => {
    const { runtime, store, rows, input, write, fetch } = fullStore();
    rows[7]!.expiresAt = new Date(0).toISOString();
    fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await expect(createDesktopPairing(input, runtime, store)).rejects.toThrow("Preflight unavailable");
    expect(write).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
