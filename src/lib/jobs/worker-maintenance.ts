import type { AppContext } from "../../types/index.js";
import { startSparseBackfill } from "../retrieval/sparse/backfill.js";
import { startDecisionRecovery } from "./decision-recovery.js";
import { BullMqDispatcher, type registerWorker } from "./queue.js";

// Both entry points must recover committed receipts and finish migration
// backfill, including deployments that run only the embedded worker.
export function attachWorkerMaintenance(context: AppContext, worker: NonNullable<ReturnType<typeof registerWorker>>) {
  const { prisma, jobs, env, logger } = context;
  worker.once("closed", startSparseBackfill(prisma, () => logger.warn("sparse_index_maintenance_failed")));
  if (jobs instanceof BullMqDispatcher) {
    worker.once("closed", startDecisionRecovery(prisma, jobs, env, () => logger.warn("decision_recovery_failed")));
  }
}
