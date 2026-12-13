import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCredentialProtection, CredentialAccessError } from "../apps/desktop/src/credential-protection.js";
import { loadVault, type Vault } from "../apps/desktop/src/vault.js";
import { ProtectedSettingsStore } from "../apps/desktop/src/protected-settings.js";
import { SharedConnectionStore } from "../apps/desktop/src/shared-store.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const profiles: string[] = [];
async function profile() {
  const root = await mkdtemp(join(tmpdir(), "orchestra-credential-test-"));
  profiles.push(root);
  return root;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(profiles.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// Only this test process can resolve a synthetic handle. It models the pinned
// Electron API shape, without a Keychain, secrets or a real cryptographic claim.
function fixture() {
  const data = new Map<string, string>();
  const seal = (value: string) => {
    const handle = Buffer.concat([Buffer.from("v10"), randomBytes(24)]);
    data.set(handle.toString("hex"), value);
    return handle;
  };
  const storage = {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (text: string) => seal(text)),
    decryptStringAsync: vi.fn(async (bytes: Buffer) => {
      const result = data.get(bytes.toString("hex"));
      if (!result) throw new Error("simulated confidential native diagnostic");
      return { result, shouldReEncrypt: true };
    })
  };
  const protect = () => new AsyncCredentialProtection(storage, "darwin", 500);
  return { storage, seal, protect };
}

function block<T>() {
  let release!: (value: T) => void;
  let started!: () => void;
  const value = new Promise<T>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  return { release, entered, request: () => { started(); return value; } };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const connection = { id: randomUUID(), name: "Example", origin: "https://tenant.invalid", serverId: randomUUID() };
const offline = { version: 1 as const, ai: null };
const change = { ...offline, pendingSourceAccess: {
  operation: "desktop.source.access" as const, provider: "drive" as const, action: "withdraw" as const
} };

describe("asynchronous system credential protection", () => {
  it("waits once, keeps main responsive, times out and accepts an explicit retry only after the old request ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { storage, protect } = fixture();
    const pending = block<boolean>();
    storage.isAsyncEncryptionAvailable.mockImplementationOnce(pending.request);
    const root = await profile(), protection = protect();
    const calls = [
      loadVault(root, protection),
      new ProtectedSettingsStore(root, protection).read(),
      new SharedConnectionStore(root, protection).list()
    ];
    const responses = Promise.allSettled(calls);
    await pending.entered;
    await tick();
    expect(storage.isAsyncEncryptionAvailable).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    for (const result of await responses) expect(result).toMatchObject({ status: "rejected", reason: expect.any(CredentialAccessError) });
    await expect(loadVault(root, protection)).rejects.toThrow(CredentialAccessError);
    expect(storage.isAsyncEncryptionAvailable).toHaveBeenCalledOnce();
    pending.release(true);
    await tick();
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
    await expect(loadVault(root, protection)).resolves.toHaveProperty("version", 1);
  });

  it.each(["timeout", "quit"] as const)("discards late encryption and queued grants on %s", async action => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { storage, protect, seal } = fixture();
    const pending = block<ReturnType<typeof seal>>();
    storage.encryptStringAsync.mockImplementationOnce(pending.request);
    const root = await profile(), protection = protect();
    const result = expect(loadVault(root, protection)).rejects.toThrow(CredentialAccessError);
    await pending.entered;
    const queued = expect(protection.encryptString("synthetic")).rejects.toThrow(CredentialAccessError);
    if (action === "quit") protection.close();
    else await vi.advanceTimersByTimeAsync(500);
    await Promise.all([result, queued]);
    pending.release(seal("{}"));
    await tick();
    expect(storage.encryptStringAsync).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });

  it("unlocks simulated earlier envelopes without replacing them on rotation advice", async () => {
    const { storage, protect, seal } = fixture();
    const root = await profile(), protection = protect();
    const secret = () => randomBytes(32).toString("hex");
    const vault: Vault = { version: 1, admin: secret(), runtime: secret(), installation: {
      version: 1, loopback: secret(), access: secret(), refresh: secret(), connectorEncryption: secret(),
      oauthState: secret(), clientShare: secret()
    } };
    const registry = { version: 1, connections: [{ connection, grant: null }] };
    const existing = [
      ["credentials.enc", seal(JSON.stringify(vault))], ["provider-settings.enc", seal(JSON.stringify(offline))],
      ["connections.enc", seal(JSON.stringify(registry))]
    ] as const;
    for (const [name, bytes] of existing) await writeFile(join(root, name), bytes, { mode: 0o600 });
    expect(await loadVault(root, protection)).toEqual(vault);
    expect(await new ProtectedSettingsStore(root, protection).read()).toEqual(offline);
    expect(await new SharedConnectionStore(root, protection).list()).toEqual([connection]);
    for (const [name, bytes] of existing) expect(await readFile(join(root, name))).toEqual(bytes);
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  });

  it("never replaces a corrupt vault or emits secret-bearing decryption errors", async () => {
    const { storage, protect } = fixture();
    const root = await profile(), path = join(root, "credentials.enc");
    const bytes = randomBytes(40);
    await writeFile(path, bytes, { mode: 0o600 });
    await expect(loadVault(root, protect())).rejects.toThrow(new CredentialAccessError().message);
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
    expect(await readFile(path)).toEqual(bytes);
  });

  it("refuses missing protection, plaintext output and unavailable receipts without publishing", async () => {
    const { storage, protect } = fixture();
    const root = await profile(), protection = protect();
    storage.isAsyncEncryptionAvailable.mockResolvedValueOnce(false);
    await expect(loadVault(root, protection)).rejects.toThrow(CredentialAccessError);
    storage.encryptStringAsync.mockImplementationOnce(async text => Buffer.from(text));
    await expect(loadVault(root, protection)).rejects.toThrow(CredentialAccessError);
    storage.encryptStringAsync.mockRejectedValueOnce(new Error("synthetic refusal"));
    await expect(new ProtectedSettingsStore(root, protection).recordUnconfirmed(change)).rejects.toThrow(CredentialAccessError);
    expect(await readdir(root)).toEqual([]);
  });

  it.each(["credentials.enc", "provider-change.enc", "connections.enc"])(
    "rejects %s if a short read looks like valid ciphertext", async name => {
      const root = await profile(), { storage, seal, protect } = fixture(), protection = protect();
      const path = join(root, name);
      const bytes = seal(JSON.stringify(offline));
      await writeFile(path, bytes, { mode: 0o600 });
      const handle = await open(path, "r");
      const reported = await handle.stat();
      reported.size++;
      vi.spyOn(handle, "stat").mockResolvedValueOnce(reported);
      vi.mocked(open).mockResolvedValueOnce(handle);
      const read = name === "credentials.enc" ? loadVault(root, protection)
        : name === "connections.enc" ? new SharedConnectionStore(root, protection).list()
          : new ProtectedSettingsStore(root, protection).read();
      await expect(read).rejects.toThrow(/envelope/i);
      expect(storage.decryptStringAsync).not.toHaveBeenCalled();
      expect(await readFile(path)).toEqual(bytes);
    }
  );

  it.each(["settings", "shared"] as const)("keeps earlier %s bytes when a save is blocked at quit", async store => {
    const root = await profile(), { storage, seal, protect } = fixture(), protection = protect();
    const settings = new ProtectedSettingsStore(root, protection);
    const shared = new SharedConnectionStore(root, protection);
    if (store === "settings") await settings.write(offline);
    else await shared.add(connection);
    const file = store === "settings" ? "provider-settings.enc" : "connections.enc";
    const original = await readFile(join(root, file));
    const pending = block<ReturnType<typeof seal>>();
    storage.encryptStringAsync.mockImplementationOnce(pending.request);
    const denied = expect(store === "settings" ? settings.write(change) : shared.remove(connection.id))
      .rejects.toThrow(CredentialAccessError);
    await pending.entered;
    protection.close();
    await denied;
    pending.release(seal("{}"));
    await tick();
    expect(await readdir(root)).toEqual([file]);
    expect(await readFile(join(root, file))).toEqual(original);
  });

  it("refuses unreviewed OS encryption backends before invoking them", async () => {
    const { storage } = fixture();
    const unsupported = new AsyncCredentialProtection(storage, "linux");
    await expect(unsupported.isEncryptionAvailable()).rejects.toThrow(CredentialAccessError);
    expect(storage.isAsyncEncryptionAvailable).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32").each([
    "credentials.enc", "provider-change.enc", "provider-settings.enc", "connections.enc"
  ])("rejects %s as a FIFO without waiting for a writer", async name => {
    const root = await profile(), { storage, protect } = fixture(), protection = protect();
    execFileSync("/usr/bin/mkfifo", ["-m", "600", join(root, name)]);
    const read = name === "credentials.enc" ? loadVault(root, protection)
      : name === "connections.enc" ? new SharedConnectionStore(root, protection).list()
        : new ProtectedSettingsStore(root, protection).read();
    await expect(read).rejects.toThrow(/Unsafe/);
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  });
});
