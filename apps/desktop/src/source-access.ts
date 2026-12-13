import { desktopSourceAccessSchema, type DesktopSourceAccess } from "../../../src/desktop/source-access-contract.js";
import type { HostClient } from "./host-client.js";
import type { ProtectedSettings, ProtectedSettingsStore } from "./protected-settings.js";

type Provider = DesktopSourceAccess["provider"];
type Settings = Pick<ProtectedSettingsStore, "read" | "write">;
type Host = Pick<HostClient, "request"> & Partial<Pick<HostClient, "close" | "status">>;

// Deliberately separate provider-confirmed loss from throttling, malformed
// responses, cancellation and transport errors. Never include response bodies.
export class ProviderAccessDenied extends Error {
  constructor(readonly scope: "grant" | "resource" | "trash", message: string) {
    super(message);
  }
}

export function pendingSourceAccess(state: ProtectedSettings): DesktopSourceAccess | undefined {
  return state.pendingSourceAccess ?? (state.slackRevokedTeamId ? {
    operation: "desktop.source.access", provider: "slack", teamId: state.slackRevokedTeamId, action: "retain"
  } : undefined);
}

export async function reconcileSourceAccess(settings: Settings, host: Host) {
  const state = await settings.read();
  const pending = pendingSourceAccess(state);
  if (!pending) return state;
  await confirm(host, pending);
  const { pendingSourceAccess: _, slackRevokedTeamId, ...rest } = state;
  const confirmed = { ...rest, syncTargets: slackRevokedTeamId
    ? rest.syncTargets?.filter(target => target.provider !== "slack") : rest.syncTargets };
  await settings.write(confirmed);
  return confirmed;
}

// Direct callers may already hold a provider-confirmed result. If the
// protected state cannot be recovered, the host cannot keep serving it.
async function confirmedState(settings: Settings, host: Host) {
  try { return await reconcileSourceAccess(settings, host); }
  catch (error) { void host.close?.(); throw error; }
}

// The native main process serializes changes to provider state. The encrypted
// settings write retires affected credentials and continuation cursors together.
// Replaying the same host transaction after a crash is safe.
export async function updateSourceAccess(
  settings: Settings, host: Host, provider: Provider, action: "retain" | "withdraw" | "trash", resourceId?: string,
  snapshot?: ProtectedSettings
) {
  const state = snapshot ?? await confirmedState(settings, host);
  const credential = state[provider];
  if (!credential) return;
  const command = { operation: "desktop.source.access" as const, resourceId };
  let pending: DesktopSourceAccess;
  if (provider === "drive") pending = { ...command, provider, action };
  else if (action === "trash") throw new Error("Invalid provider deletion");
  else if (provider === "slack") pending = { ...command, provider, action, teamId: state.slack!.teamId };
  else pending = { ...command, provider, action };
  const targets = state.syncTargets?.filter(target => target.provider !== provider ||
    (resourceId && !target.resourceIds.includes(resourceId)));
  await persistAccess(settings, host, { ...state, ...(!resourceId ? { [provider]: null } : {}),
    syncTargets: targets, pendingSourceAccess: pending }, pending);
}

async function confirm(host: Host, pending: DesktopSourceAccess) {
  try {
    const reply = await host.request(pending);
    if (reply.ok && (!host.status || host.status.state === "ready")) return;
  } catch { /* An IPC loss and a negative receipt both require containment. */ }
  if (host.status?.state !== "stopping") void host.close?.();
  throw new Error("Source permission change has not been confirmed");
}

async function persistAccess(settings: Settings, host: Host, next: ProtectedSettings, pending: DesktopSourceAccess) {
  try {
    await settings.write(next);
  } catch (error) {
    // A failed settings write cannot preserve the previous grant. Attempt
    // the independent DB transition. Keep a recovery receipt if both fail.
    if (pending.action !== "retain") {
      try { await confirm(host, pending); }
      catch (unconfirmed) {
        if ("recordUnconfirmed" in settings && typeof settings.recordUnconfirmed === "function") {
          await settings.recordUnconfirmed(next);
        }
        throw unconfirmed;
      }
    }
    throw error;
  }
  await confirm(host, pending);
  const { pendingSourceAccess: _, ...confirmed } = next;
  await settings.write(confirmed);
  return confirmed;
}

// A fresh OAuth completion does not prove continuity of identity. Even if the
// same person signs in, reconnect never resumes a previous permission or cursor.
export async function saveNewGrant<P extends Provider>(
  settings: Settings, host: Host, provider: P, credential: NonNullable<ProtectedSettings[P]>
) {
  let state = await reconcileSourceAccess(settings, host);
  if (state[provider]) {
    await updateSourceAccess(settings, host, provider, "retain", undefined, state);
    state = await settings.read();
  }
  await settings.write({ ...state, [provider]: credential,
    syncTargets: state.syncTargets?.filter(target => target.provider !== provider) });
}

type Inventory = readonly { id: string | number }[];
type SourceOperation = {
  readonly state: ProtectedSettings;
  save(next: ProtectedSettings): Promise<void>;
  inventory(visible: Inventory): Promise<void>;
};

// Main holds its settings mutex for the whole operation. Keep the latest
// successfully written state, including rotated credentials and any prior
// inventory retirements. No settings read may intervene between confirmed
// provider loss and writing its durable receipt.
export async function verifySourceAccess<T>(
  settings: Settings, host: Host, provider: Provider, resourceId: string | undefined,
  read: (access: SourceOperation) => Promise<T>, initial?: ProtectedSettings
) {
  let state = initial ?? await reconcileSourceAccess(settings, host);
  if (!state[provider]) throw new Error("Provider is not connected");
  const access: SourceOperation = {
    get state() { return state; },
    async save(next) {
      await settings.write(next);
      state = next;
    },
    async inventory(visible) {
      if (provider === "drive") throw new Error("Drive selections require individual verification");
      state = await reconcileInventory(settings, host, provider, visible, state);
    }
  };
  try {
    return await read(access);
  } catch (error) {
    if (error instanceof ProviderAccessDenied && (resourceId || error.scope === "grant")) {
      await updateSourceAccess(settings, host, provider, error.scope === "trash" ? "trash" : "withdraw",
        error.scope === "grant" ? undefined : resourceId, state);
    }
    throw error;
  }
}

// Only call after the provider returned a complete, bounded inventory.
export async function reconcileInventory(
  settings: Settings, host: Host, provider: "slack" | "github", visible: Inventory, snapshot?: ProtectedSettings
) {
  const state = snapshot ?? await confirmedState(settings, host);
  if (!state[provider]) throw new Error("Provider is not connected");
  const visibleResourceIds = visible.map(row => String(row.id));
  const pending = desktopSourceAccessSchema.parse({
    operation: "desktop.source.access", provider, action: "withdraw", visibleResourceIds,
    ...(provider === "slack" ? { teamId: state.slack!.teamId } : {})
  });
  // Sync targets are optional scheduling preferences. The database owns the
  // complete active grants, including imports whose cursors have been removed.
  const found = new Set(visibleResourceIds);
  const syncTargets = state.syncTargets?.filter(target => target.provider !== provider ||
    target.resourceIds.every(id => found.has(id)));
  return persistAccess(settings, host, { ...state, syncTargets, pendingSourceAccess: pending }, pending);
}
