import { Worker } from "node:worker_threads";
import { publicationJobs } from "../lib/jobs/handlers.js";
import type { DesktopClaim } from "../lib/jobs/postgres.js";
import type { PublicationExecutor } from "../lib/jobs/postgres-worker.js";

const allowed = new Set<string>(publicationJobs);

/** One worker per offline engine. Only the existing process owns the
 * installation lock and queue. A dispatched claim is never retried here. */
export class PublicationThread implements PublicationExecutor {
  private readonly stopped = new Int32Array(new SharedArrayBuffer(4));
  private worker?: Worker;
  private active?: Promise<string | null>;
  private closing?: Promise<void>;

  constructor(private readonly launch: (stopped: Int32Array) => Worker) {}

  stopClaims() {
    // A stop message alone can wait behind a claim or a blocked event loop.
    Atomics.store(this.stopped, 0, 1);
  }

  run(claim: DesktopClaim) {
    // The normal loop runs one job at a time. Do not add a wait queue
    // behind another lease if independent runOnce calls overlap.
    if (!allowed.has(claim.name) || this.active || Atomics.load(this.stopped, 0)) return;
    const worker = this.worker ?? this.open();
    this.active = this.runClaim(worker, claim).finally(() => { this.active = undefined; });
    return this.active;
  }

  private open() {
    const worker = this.launch(this.stopped);
    this.worker = worker;
    // Worker exceptions can include a database URL or source text. The
    // only failure message crossing the queue boundary is a safe code.
    worker.once("error", () => { void worker.terminate(); });
    worker.on("messageerror", () => { void worker.terminate(); });
    worker.once("exit", () => { if (this.worker === worker) this.worker = undefined; });
    return worker;
  }

  private runClaim(worker: Worker, claim: DesktopClaim): Promise<string | null> {
    return new Promise((resolve, reject) => {
      // The transaction itself still has the original 5s wait and 120s
      // timeout. An unresponsive thread cannot keep its owner alive forever.
      const deadline = setTimeout(() => { void worker.terminate(); }, 135_000);
      const finish = () => {
        clearTimeout(deadline);
        worker.off("message", result);
        worker.off("exit", exited);
      };
      const exited = () => { finish(); reject(new Error("Publication worker stopped")); };
      const result = (reply: unknown) => {
        if (!reply || typeof reply !== "object" ||
            !("id" in reply) || reply.id !== claim.id || !("fence" in reply) || reply.fence !== claim.fence ||
            !("failure" in reply) || !(reply.failure === null || typeof reply.failure === "string")) {
          void worker.terminate();
          return;
        }
        finish();
        resolve(reply.failure);
      };
      worker.once("message", result);
      worker.once("exit", exited);
      try { worker.postMessage(claim); }
      catch { void worker.terminate(); }
    });
  }

  close() {
    this.stopClaims();
    return this.closing ??= this.drain();
  }

  private async drain() {
    await this.active?.catch(() => {});
    const worker = this.worker;
    if (!worker) return;
    await new Promise<void>((resolve, reject) => {
      let forced = false;
      const deadline = setTimeout(() => { forced = true; void worker.terminate(); }, 3_000);
      worker.once("exit", code => {
        clearTimeout(deadline);
        if (forced || code !== 0) reject(new Error("Publication worker failed to drain"));
        else resolve();
      });
      try { worker.postMessage(null); }
      catch { forced = true; void worker.terminate(); }
    });
  }
}

export function offlinePublication(databaseUrl: string) {
  return new PublicationThread(stopped => {
    const entry = new URL(import.meta.url.endsWith(".ts") ? "./publication-entry.ts" : "./publication-entry.js", import.meta.url);
    const worker = new Worker(entry, {
      workerData: { databaseUrl, stopped },
      execArgv: [], stdout: true, stderr: true,
      env: { PATH: "", LANG: "C", NODE_ENV: "production", TSX_DISABLE_CACHE: "1", TMPDIR: process.env.TMPDIR ?? "",
        SystemRoot: process.env.SystemRoot ?? "", RAYON_NUM_THREADS: "1", TOKIO_WORKER_THREADS: "1" },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 24 }
    });
    worker.stdout.resume();
    worker.stderr.resume();
    return worker;
  });
}
