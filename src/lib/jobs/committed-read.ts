import { Prisma, type PrismaClient } from "@prisma/client";
import type { DesktopClaim } from "./postgres.js";

type Db = Prisma.TransactionClient;
// A worker's transaction can last through a slow provider call. Its snapshot
// is appropriate for publishing effects, but cannot establish current consent.
const workers = new WeakMap<Db, PrismaClient | null>();
type ResearchDelivery = { writer: PrismaClient; claim: DesktopClaim };
const research = new WeakMap<Db, ResearchDelivery>();

// The queue drops its owner token on failure. Derive a separate domain
// lease UUID from the locked row and its durable attempt number so the
// failure sweep can still recognize precisely the attempt that stopped.
// Delivery authorization always requires the private queue token and fence.
export const desktopResearchLease = Prisma.sql`left(encode(sha256(convert_to(
  'research:' || j.id::text || ':' || j.attempts::text, 'UTF8')), 'hex'), 32)::uuid`;

export function bindCommittedWorkerRead(facade: PrismaClient, root: PrismaClient, delivery?: ResearchDelivery) {
  workers.set(facade, root);
  if (delivery) research.set(facade, delivery);
  // A handler can outlive Promise.race after cancellation. Leave a closed
  // marker on that exact facade, so it never falls back to its stale snapshot.
  return () => { workers.set(facade, null); research.delete(facade); };
}

export function isWorkerFacade(db: Db): boolean {
  return workers.has(db);
}

// A research handler reads evidence from a fixed snapshot. Its result and
// audit belong to the transaction that holds and acknowledges the queue row.
// Shared workers already have a normal client and claim the domain row directly.
export function researchWriter(db: PrismaClient) {
  if (!isWorkerFacade(db)) return db;
  const delivery = research.get(db);
  if (!delivery) throw new Error("Research delivery is no longer active");
  return delivery.writer;
}

export async function assertResearchDelivery(db: Db, projectId: string, runId: string) {
  if (!isWorkerFacade(db)) return;
  const delivery = research.get(db);
  if (!delivery) throw new Error("Research delivery is no longer active");
  const { writer, claim } = delivery;
  const [active] = await writer.$queryRaw<{ lease: string }[]>`
    SELECT ${desktopResearchLease} AS lease FROM desktop_jobs j WHERE j.id = ${claim.id}::uuid AND j.name = 'deep_research_run'
      AND j.owner_token = ${claim.owner_token}::uuid AND j.fence = ${claim.fence} AND j.attempts = ${claim.attempts}
      AND j.status = 'running' AND j.lease_until > clock_timestamp()
      AND j.payload->>'runId' = ${runId} AND j.payload->>'projectId' = ${projectId}
      AND NOT EXISTS (SELECT 1 FROM desktop_job_cancellations c WHERE c.job_id = j.id)`;
  if (!active || research.get(db) !== delivery) throw new Error("Research delivery was interrupted");
  return active.lease;
}

// Commit only the renewable run lease and progress independently. Keeping
// that row locked across a provider call would also block the user's stop.
export async function updateResearchLease(db: PrismaClient, projectId: string, runId: string,
  change: (tx: Pick<Db, "deepResearchRun" | "$queryRaw">) => Promise<Prisma.BatchPayload>) {
  const root = workers.get(db);
  if (root === null) throw new Error("Research delivery is no longer active");
  return (root ?? db).$transaction(async tx => {
    await assertResearchDelivery(db, projectId, runId);
    const result = await change(tx);
    await assertResearchDelivery(db, projectId, runId);
    return result;
  }, { isolationLevel: "ReadCommitted" });
}

export async function withCommittedWorkerRead<T>(db: Db, read: (fresh: Db) => Promise<T>): Promise<T> {
  const root = workers.get(db);
  if (root === undefined) return read(db);
  if (!root) throw new Error("Desktop job is no longer active");
  const result = await root.$transaction(async fresh => {
    await fresh.$executeRaw`SET TRANSACTION READ ONLY`;
    return read(fresh);
  }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 10000 });
  if (workers.get(db) !== root) throw new Error("Desktop job is no longer active");
  return result;
}
