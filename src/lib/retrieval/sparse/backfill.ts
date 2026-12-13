import type { PrismaClient } from "@prisma/client";
import { createSparseBackfillStep } from "./ingestion.js";

/**
 * Only the migration and source mutations schedule durable work. This process
 * owns no leases between calls. Prefer foreground jobs and wait 30s after an
 * empty poll or a database error before trying more background work.
 */
export function sparseBackfillPoller(db: PrismaClient) {
  const step = createSparseBackfillStep(db);
  let due = Date.now() + 2_500;
  return async function poll() {
    if (Date.now() < due) return;
    due = Infinity;
    try {
      const { more, failed } = await step();
      due = Date.now() + (more ? 200 : 30_000);
      if (failed) throw new Error("Sparse maintenance encountered oversized input");
    } finally {
      if (due === Infinity) due = Date.now() + 30_000;
    }
  };
}

/** The hosted worker has no single idle loop. Never overlap two poll calls. */
export function startSparseBackfill(db: PrismaClient, onError: () => void): () => void {
  const poll = sparseBackfillPoller(db);
  const timer = setInterval(() => void poll().catch(onError), 250);
  timer.unref();
  return () => clearInterval(timer);
}
