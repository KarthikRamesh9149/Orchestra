// The source checkout has TypeScript imports with .js specifiers. The
// package contains the regular compiler output and needs no developer tools.
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { DesktopClaim } from "../lib/jobs/postgres.js";
if (isMainThread || !parentPort || !(workerData?.stopped instanceof Int32Array) ||
    !(workerData.stopped.buffer instanceof SharedArrayBuffer) || workerData.stopped.length !== 1 ||
    typeof workerData.databaseUrl !== "string") throw new Error("Invalid publication worker");
if (import.meta.url.endsWith(".ts")) (await import("tsx/esm/api")).register();
const { createPublisher } = await import("./publication-runtime.js");
const port = parentPort;
const publisher = createPublisher(workerData.databaseUrl, workerData.stopped);
let busy = false;
port.on("message", async (claim: DesktopClaim | null) => {
  if (busy) throw new Error("Concurrent publication request");
  busy = true;
  if (!claim) {
    await publisher.close();
    port.close();
    return;
  }
  const failure = await publisher.execute(claim);
  busy = false;
  port.postMessage({ id: claim.id, fence: claim.fence, failure });
});
