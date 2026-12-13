import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandSchema } from "../apps/desktop/src/contracts.js";
import { refreshSelectedSource } from "../apps/desktop/src/connector-sync.js";
import type { HostClient } from "../apps/desktop/src/host-client.js";
import { beginDesktopQuit } from "../apps/desktop/src/desktop-quit.js";
import { protectedSettingsSchema, type ProtectedSettings, type ProtectedSettingsStore } from "../apps/desktop/src/protected-settings.js";
import { pendingSourceAccess, ProviderAccessDenied, reconcileInventory, reconcileSourceAccess, saveNewGrant, updateSourceAccess, verifySourceAccess } from "../apps/desktop/src/source-access.js";
import { desktopSourceAccessSchema } from "../src/desktop/source-access-contract.js";

const projectId = randomUUID();
function fixture() {
  const expiresAt = Date.now() + 3_600_000;
  let state: ProtectedSettings = protectedSettingsSchema.parse({
    version: 1, ai: null, github: {
      accessToken: "ghu_synthetic", refreshToken: "ghr_synthetic", expiresAt, refreshExpiresAt: expiresAt + 3_600_000
    }, slack: {
      teamId: "TFIXTURE", teamName: "Fixture", userId: "UORIGINAL", accessToken: "fixture-slack-access",
      refreshToken: "fixture-slack-refresh", expiresAt, scopes: ["channels:read", "channels:history"]
    }, drive: {
      accessToken: "fixture-drive-access", refreshToken: "fixture-drive-refresh", expiresAt,
      scope: "https://www.googleapis.com/auth/drive.file", fileIds: ["source_a", "source_b"]
    }, syncTargets: ["github", "slack", "drive"].map((provider, index) => ({
      id: randomUUID(), projectId, provider, enabled: true, nextAt: 0, resourceIds: [["47"], ["CONE"], ["source_a"]][index],
      ...(provider === "slack" ? { teamId: "TFIXTURE" } : {}),
      ...(provider === "github" ? { checkpoint: { provider, cursor: { pulls: { next: 3 }, commits: null } } } : {})
    }))
  });
  const settings = { read: async () => structuredClone(state), write: async (next: ProtectedSettings) => {
    state = protectedSettingsSchema.parse(next);
  } };
  const request = vi.fn(async (command: { operation: string }) => {
    if (command.operation === "workspace.list") return { ok: true, data: [{ id: projectId }] };
    if (command.operation === "desktop.source.access") return { ok: true, data: [] };
    throw new Error("Unexpected native operation");
  });
  const host = { request, close: vi.fn() } as unknown as HostClient;
  const refresh = (provider: "drive" | "github" | "slack") => refreshSelectedSource(
    state.syncTargets!.find(target => target.provider === provider)!, settings as ProtectedSettingsStore, host
  );
  return { settings, host, request, state: () => state, refresh };
}

afterEach(() => vi.unstubAllGlobals());

describe("native permission updates", () => {
  it("accepts bounded private commands and rejects renderer commands and arbitrary fields", () => {
    const command = { operation: "desktop.source.access", provider: "drive", action: "trash", resourceId: "file_a" };
    expect(desktopSourceAccessSchema.safeParse(command).success).toBe(true);
    expect(commandSchema.safeParse(command).success).toBe(false);
    for (const patch of [{ action: "retain" }, { resourceId: undefined }, { provider: "github" }, { token: "ignored" },
      { projectId }, { resourceId: "https://example.invalid" }])
      expect(desktopSourceAccessSchema.safeParse({ ...command, ...patch }).success).toBe(false);
  });

  it.each(["github", "drive", "slack"] as const)("retires %s credentials, background work and continuation state together", async provider => {
    const f = fixture();
    const original = f.state()[provider]!;
    await updateSourceAccess(f.settings, f.host, provider, "retain");
    expect(f.state()[provider]).toBeNull();
    expect(f.state().syncTargets?.map(t => t.provider)).not.toContain(provider);
    expect(f.state().syncTargets).toHaveLength(2);
    expect(f.state().pendingSourceAccess).toBeUndefined();
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ provider, action: "retain" }));
    expect(JSON.stringify(f.request.mock.calls)).not.toContain(original.accessToken);
    // OAuth alone cannot restore an old selection, even within the same team.
    if (provider === "slack") {
      const next = { ...fixture().state().slack!, userId: "UREPLACEMENT" };
      await saveNewGrant(f.settings, f.host, "slack", next);
      expect(f.state().slack?.userId).toBe("UREPLACEMENT");
    } else if (provider === "drive") await saveNewGrant(f.settings, f.host, provider, fixture().state().drive!);
    else await saveNewGrant(f.settings, f.host, provider, fixture().state().github!);
    expect(f.state().syncTargets?.map(t => t.provider)).not.toContain(provider);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("persists a denied source before IPC, then replays after a failed acknowledgement", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce({ ok: false, data: [] });
    await expect(updateSourceAccess(f.settings, f.host, "slack", "withdraw", "CONE")).rejects.toThrow("confirmed");
    expect(f.state().slack).toBeTruthy();
    expect(f.state().syncTargets?.some(t => t.provider === "slack")).toBe(false);
    const pending = pendingSourceAccess(await f.settings.read());
    expect(pending).toMatchObject({ teamId: "TFIXTURE", resourceId: "CONE", action: "withdraw" });
    await reconcileSourceAccess(f.settings, f.host);
    expect(f.request.mock.calls[1]).toEqual(f.request.mock.calls[0]);
    expect(pendingSourceAccess(f.state())).toBeUndefined();
  });

  it("blocks a stale continuation even after replacement within the same provider account", async () => {
    const f = fixture();
    const old = f.state().syncTargets!.find(target => target.provider === "github")!;
    await saveNewGrant(f.settings, f.host, "github", f.state().github!);
    const fetcher = vi.fn(async () => new Response("", { status: 500 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(refreshSelectedSource(old, f.settings as ProtectedSettingsStore, f.host)).rejects.toThrow("grant changed");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("attempts confirmed withdrawal on the host when settings cannot be saved", async () => {
    const f = fixture();
    const full = { ...f.settings, write: async () => { throw new Error("Storage full"); } };
    await expect(updateSourceAccess(full, f.host, "github", "withdraw", "47")).rejects.toThrow("Storage full");
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ action: "withdraw", resourceId: "47" }));
  });

  it("reconciles an older pending Slack disconnect and clears obsolete cursors", async () => {
    const f = fixture();
    await f.settings.write({ ...f.state(), slack: null, slackRevokedTeamId: "TFIXTURE" });
    await reconcileSourceAccess(f.settings, f.host);
    expect(f.request).toHaveBeenCalledWith({ operation: "desktop.source.access", provider: "slack",
      teamId: "TFIXTURE", action: "retain" });
    expect(f.state().syncTargets?.some(t => t.provider === "slack")).toBe(false);
    expect(f.state().slackRevokedTeamId).toBeUndefined();
  });

  it("drops a replaced Drive grant's saved targets even if the file IDs are unchanged", async () => {
    const f = fixture();
    await saveNewGrant(f.settings, f.host, "drive", { ...f.state().drive!, refreshToken: "new-grant-refresh" });
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ provider: "drive", action: "retain" }));
    expect(f.state().drive?.refreshToken).toBe("new-grant-refresh");
    expect(f.state().syncTargets?.map(t => t.provider)).toEqual(["github", "slack"]);
  });

  it("reconciles a complete inventory without treating a still-visible repository as withdrawn", async () => {
    const f = fixture();
    await reconcileInventory(f.settings, f.host, "github", [{ id: 47 }]);
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ visibleResourceIds: ["47"] }));
    expect(f.state().syncTargets?.some(t => t.provider === "github")).toBe(true);
    await reconcileInventory(f.settings, f.host, "github", [{ id: 83 }]);
    expect(f.request).toHaveBeenLastCalledWith(expect.objectContaining({ action: "withdraw", visibleResourceIds: ["83"] }));
    expect(f.state().syncTargets?.some(t => t.provider === "github")).toBe(false);
    expect(f.state().github).toBeTruthy();
  });

  it("checks an empty complete inventory after removal of every refresh target", async () => {
    const f = fixture();
    await f.settings.write({ ...f.state(), syncTargets: [] });
    await reconcileInventory(f.settings, f.host, "slack", []);
    expect(f.request).toHaveBeenCalledWith({ operation: "desktop.source.access", provider: "slack",
      action: "withdraw", teamId: "TFIXTURE", visibleResourceIds: [] });
    expect(f.state().slack).toBeTruthy();
  });

  it.each(["inventory", "withdraw"] as const)("stops a live host if a confirmed %s cannot read any state", async action => {
    const f = fixture();
    vi.spyOn(f.settings, "read").mockRejectedValue(new Error("Protected storage unavailable"));
    const result = action === "inventory" ? reconcileInventory(f.settings, f.host, "slack", [])
      : updateSourceAccess(f.settings, f.host, "drive", "withdraw", "source_a");
    await expect(result).rejects.toThrow("Protected storage unavailable");
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["inventory", "withdraw"] as const)("needs no second protected read to apply %s", async action => {
    const f = fixture();
    const read = vi.spyOn(f.settings, "read").mockResolvedValueOnce(structuredClone(f.state()))
      .mockRejectedValue(new Error("Second protected read failed"));
    if (action === "inventory") await reconcileInventory(f.settings, f.host, "slack", []);
    else await updateSourceAccess(f.settings, f.host, "drive", "trash", "source_a");
    expect(read).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining(action === "inventory"
      ? { provider: "slack", teamId: "TFIXTURE", visibleResourceIds: [], action: "withdraw" }
      : { provider: "drive", resourceId: "source_a", action: "trash" }));
    expect(f.host.close).not.toHaveBeenCalled();
  });

  it.each(["github", "slack", "drive"] as const)("uses the verified %s snapshot if protected reads fail after the provider reply", async provider => {
    const f = fixture();
    let unavailable = false;
    const read = vi.spyOn(f.settings, "read").mockImplementation(async () => {
      if (unavailable) throw new Error("Post-confirmation read is unavailable");
      return structuredClone(f.state());
    });
    vi.stubGlobal("fetch", async () => {
      unavailable = true;
      if (provider === "github") return Response.json({ total_count: 0, installations: [] });
      if (provider === "slack") return Response.json({ ok: true, channels: [] });
      return new Response("", { status: 404 });
    });
    await expect(f.refresh(provider)).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenLastCalledWith(expect.objectContaining({
      provider, action: "withdraw", ...(provider === "drive" ? { resourceId: "source_a" } : { visibleResourceIds: [] })
    }));
    expect(f.state().syncTargets?.some(target => target.provider === provider)).toBe(false);
    expect(f.state().pendingSourceAccess).toBeUndefined();
  });

  it("preserves a rotated credential and a previous inventory withdrawal after a second loss", async () => {
    const f = fixture();
    const slack = f.state().syncTargets!.find(t => t.provider === "slack")!;
    await f.settings.write({ ...f.state(), syncTargets: [...f.state().syncTargets!, { ...slack, id: randomUUID(), resourceIds: ["CTWO"] }] });
    await expect(verifySourceAccess(f.settings, f.host, "slack", "CONE", async access => {
      await access.save({ ...access.state, slack: { ...access.state.slack!, accessToken: "rotated-fixture-token" } });
      await access.inventory([{ id: "CONE" }]);
      throw new ProviderAccessDenied("resource", "Selected channel withdrawn");
    })).rejects.toThrow("Selected channel withdrawn");
    expect(f.state().slack?.accessToken).toBe("rotated-fixture-token");
    expect(f.state().syncTargets?.some(target => target.provider === "slack")).toBe(false);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("waits for a delayed receipt during shutdown and rejects late acknowledgement from the stopped host", async () => {
    const f = fixture();
    const main = readFileSync(new URL("../apps/desktop/src/main.ts", import.meta.url), "utf8");
    const quit = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf("void app.whenReady()"));
    const callbacks = new Map<string, (event: { preventDefault(): void }) => void>();
    const status = { state: "ready" };
    const host = Object.assign(f.host, { status, launched: true, waitForExit: async () => {}, close: vi.fn(async () => { status.state = "stopping"; return "exited" as const; }) });
    const app = { on: (name: string, callback: (event: { preventDefault(): void }) => void) => callbacks.set(name, callback), quit: vi.fn() };
    const dialog = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
    const context = { host, app, closing: false, shutdownComplete: false, window: undefined, AbortController, dialog, beginDesktopQuit,
      slackAuthorization: undefined, githubAuthorization: undefined, driveAuthorization: undefined };
    const run: (action: () => Promise<void>) => Promise<void> = runInNewContext(
      ts.transpileModule(quit + "\nrunSourceOperation;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
      context);
    let finish!: () => void;
    const delay = new Promise<void>(resolve => { finish = resolve; });
    f.request.mockImplementationOnce(async () => { await delay; return { ok: true, data: [] }; });
    const change = run(() => reconcileInventory(f.settings, host, "slack", []).then(() => {}));
    const failed = expect(change).rejects.toThrow("not been confirmed");
    await new Promise(resolve => setImmediate(resolve));
    expect(f.state().pendingSourceAccess).toMatchObject({ action: "withdraw", visibleResourceIds: [] });
    callbacks.get("before-quit")!({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    expect(host.close).toHaveBeenCalledOnce();
    expect(app.quit).not.toHaveBeenCalled();
    finish();
    await failed;
    await new Promise(resolve => setImmediate(resolve));
    expect(app.quit).toHaveBeenCalledOnce();
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining("source update") }));
    expect(f.state().pendingSourceAccess).toMatchObject({ provider: "slack", teamId: "TFIXTURE", visibleResourceIds: [] });
    status.state = "ready";
    await reconcileSourceAccess(f.settings, host);
    expect(f.state().pendingSourceAccess).toBeUndefined();
    expect(f.request.mock.calls[1]).toEqual(f.request.mock.calls[0]);
  });

  it("preserves a recovery receipt and stops the host if disk and IPC both fail", async () => {
    const f = fixture();
    const recordUnconfirmed = vi.fn();
    const unavailable = { ...f.settings, write: async () => { throw new Error("Full"); }, recordUnconfirmed };
    f.request.mockRejectedValueOnce(new Error("Disconnected"));
    await expect(updateSourceAccess(unavailable, f.host, "github", "withdraw")).rejects.toThrow("confirmed");
    expect(f.host.close).toHaveBeenCalledOnce();
    expect(recordUnconfirmed).toHaveBeenCalledWith(expect.objectContaining({ github: null,
      pendingSourceAccess: expect.objectContaining({ provider: "github", action: "withdraw" }) }));
  });

  it.each([
    ["slack", () => Response.json({ ok: true, channels: [] }), "withdraw", "CONE"],
    ["slack", () => Response.json({ ok: false, error: "token_revoked" }), "withdraw", undefined],
    ["github", () => Response.json({ total_count: 0, installations: [] }), "withdraw", "47"],
    ["drive", () => new Response("", { status: 404 }), "withdraw", "source_a"],
    ["drive", () => Response.json({ error: { errors: [{ reason: "insufficientFilePermissions" }] } }, { status: 403 }), "withdraw", "source_a"],
    ["drive", () => Response.json({ id: "source_a", name: "Original", mimeType: "text/plain", version: "4",
      modifiedTime: "2026-09-12T00:00:00Z", trashed: true, capabilities: { canDownload: true } }), "trash", "source_a"]
  ] as const)("propagates %s provider-confirmed %s", async (provider, response, action, resourceId) => {
    const f = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => response()));
    await expect(f.refresh(provider)).rejects.toThrow();
    expect(f.request).toHaveBeenCalledTimes(2);
    const scope=resourceId && (provider==="github"||provider==="slack") ? {visibleResourceIds:[]} : {resourceId};
    expect(f.request).toHaveBeenLastCalledWith(expect.objectContaining({ provider, action, ...scope }));
    expect(f.state().syncTargets?.some(t => t.provider === provider)).toBe(false);
    expect(f.state()[provider] === null).toBe(resourceId === undefined);
  });

  it.each(["drive", "github", "slack"] as const)("keeps %s state on throttle or broken transport", async provider => {
    const f = fixture();
    const original = await f.settings.read();
    for (const status of [429, 503]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status })));
      await expect(f.refresh(provider)).rejects.toThrow();
      expect(f.state()).toEqual(original);
    }
    expect(f.request.mock.calls.every(([command]) => command.operation === "workspace.list")).toBe(true);
  });

  it.each(["drive", "github"] as const)("retires an invalid %s refresh grant before any content read", async provider => {
    const f = fixture();
    await f.settings.write({ ...f.state(), [provider]: { ...f.state()[provider], expiresAt: 1 } });
    const request = vi.fn(async () => provider === "drive"
      ? Response.json({ error: "invalid_grant" }, { status: 400 }) : Response.json({ error: "bad_refresh_token" }));
    vi.stubGlobal("fetch", request);
    await expect(f.refresh(provider)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.request).toHaveBeenLastCalledWith(expect.objectContaining({ action: "withdraw", provider }));
    expect(f.state()[provider]).toBeNull();
  });
});
