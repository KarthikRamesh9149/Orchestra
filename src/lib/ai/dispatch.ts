import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "../../app/errors.js";

type Check = () => Promise<unknown>;
const checks = new AsyncLocalStorage<Check>();

// Keep the live authorization callback in the local call chain. Provider
// payloads, telemetry and retry bodies must never carry identity or grants.
// Nested operations inherit all enclosing checks, even across SDK retries.
export function withAiDispatch<T>(check: Check, operation: () => T): T {
  const parent = checks.getStore();
  return checks.run(parent ? async () => { await parent(); await check(); } : check, operation);
}

export async function verifyAiDispatch() {
  const check = checks.getStore();
  if (!check) return;
  try {
    await check();
  } catch {
    // An unavailable database is not permission. Never forward query errors.
    throw new AppError(409, "The source material or your permissions changed. Refresh and try again.", "source_access_changed");
  }
}
