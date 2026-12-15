import type { SafeStorage } from "electron";
import type { CredentialProtection } from "./vault.js";

type AsyncStorage = Pick<SafeStorage, "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync">;

export class CredentialAccessError extends Error {
  constructor() {
    super("OS credential protection unavailable. Check the system access prompt, then quit and reopen Orchestra with the original OS account.");
  }
}

// Use one instance for the vault, settings and shared grants. Electron cannot
// cancel a pending OS prompt. Bound the caller's wait, retain the slot until
// the native call settles, and never publish a late result or queue retries.
export class AsyncCredentialProtection implements CredentialProtection {
  private tail = Promise.resolve();
  private readonly pending = new Set<() => void>();
  private availability?: Promise<boolean>;
  private invoking = false;
  private stalled = false;
  private closed = false;

  constructor(
    private readonly storage: AsyncStorage,
    private readonly platform: NodeJS.Platform,
    private readonly timeoutMs = 30_000
  ) {}

  assertOpen() {
    if (this.closed || this.stalled) throw new CredentialAccessError();
  }

  // A caller timeout does not cancel Keychain. Expose only settlement,
  // never the value, so shutdown and recovery can wait for the OS itself.
  get nativeOperation(): Promise<void> | undefined {
    return this.invoking ? this.tail : undefined;
  }

  close() {
    this.closed = true;
    for (const cancel of this.pending) cancel();
  }

  private run<T>(invoke: () => Promise<T>): Promise<T> {
    // Never use Linux basic_text or a platform with unknown protection.
    if (this.closed || this.stalled || this.pending.size >= 16 ||
        (this.platform !== "darwin" && this.platform !== "win32")) return Promise.reject(new CredentialAccessError());
    return new Promise<T>((resolve, reject) => {
      let running = false;
      const finish = () => {
        clearTimeout(timer);
        return this.pending.delete(cancel);
      };
      const cancel = () => {
        if (!finish()) return;
        reject(new CredentialAccessError());
        if (running) {
          this.stalled = true;
          for (const queued of this.pending) queued();
        }
      };
      const timer = setTimeout(cancel, this.timeoutMs);
      this.pending.add(cancel);
      this.tail = this.tail.then(async () => {
        if (!this.pending.has(cancel)) return;
        running = this.invoking = true;
        try {
          const result = await invoke();
          if (finish()) resolve(result);
        } catch {
          // Native errors can carry paths, identifiers or secret-bearing data.
          if (finish()) reject(new CredentialAccessError());
        } finally {
          this.invoking = false;
          this.stalled = false;
        }
      });
    });
  }

  isEncryptionAvailable(): Promise<boolean> {
    return this.availability ??= this.run(async () => {
      if (await this.storage.isAsyncEncryptionAvailable() !== true) throw new CredentialAccessError();
      return true;
    }).finally(() => { this.availability = undefined; });
  }

  encryptString(value: string): Promise<Buffer> {
    return this.run(async () => {
      const encrypted = await this.storage.encryptStringAsync(value);
      if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.equals(Buffer.from(value))) {
        throw new CredentialAccessError();
      }
      return encrypted;
    });
  }

  decryptString(value: Buffer): Promise<string> {
    return this.run(async () => {
      const decoded = await this.storage.decryptStringAsync(value);
      if (!decoded || typeof decoded.result !== "string" || typeof decoded.shouldReEncrypt !== "boolean" ||
          value.equals(Buffer.from(decoded.result))) throw new CredentialAccessError();
      // Rotation is advisory. Never replace the sole credential envelope or
      // mutate an older provider/shared registry during a read or rollback.
      return decoded.result;
    });
  }
}
