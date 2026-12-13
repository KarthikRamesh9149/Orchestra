import { bindCommittedWorkerRead, desktopResearchLease, isWorkerFacade } from "./committed-read.js";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient, Prisma } from "@prisma/client";
import { publicationJobs, sharedDecisionProjection, sharedSourceRefresh } from "./handlers.js";
import type { JobHandler } from "./queue.js";
import { JobNames, type JobName } from "./types.js";
import { PostgresJobDispatcher, type DesktopClaim } from "./postgres.js";
import { projectionProposalSelect, requireProjectedChange } from "../../modules/brain/projection.js";
import { sparseBackfillPoller } from "../retrieval/sparse/backfill.js";

/** Never persist exception messages, payloads or provider credentials. */
export function safeDesktopJobFailure(error:unknown){
 if(error instanceof PublicationFailure && /^(handler_type_error|handler_validation_error|P\d{4}_[A-Z0-9]{5})$/.test(error.code))return error.code;
 const value=error as {code?:unknown;name?:unknown;meta?:{code?:unknown}}|null;
 if(['ai_request_budget_exceeded','embedding_not_configured','ai_not_configured','ai_provider_failed','ai_busy','ai_revoked'].includes(String(value?.code)))return String(value!.code);
 if(typeof value?.code==='string'&&/^P\d{4}$/.test(value.code))return value.code+(typeof value.meta?.code==='string'&&/^[A-Z0-9]{5}$/.test(value.meta.code)?`_${value.meta.code}`:'');
 if(error instanceof TypeError)return 'handler_type_error';
 if(value?.name==='PrismaClientValidationError')return 'handler_validation_error';
 return 'handler_failed';
}

/** Reuses the active transaction when an imported service requests nesting.
 * The worker controls isolation and owns both commit and rollback. */
export function transactionClient(tx:Prisma.TransactionClient):PrismaClient {
  if(isWorkerFacade(tx))return tx as PrismaClient;
  let facade:PrismaClient;
  facade=new Proxy(tx,{get(target,property){
    if(property==='$transaction')return async (operation:unknown)=>typeof operation==='function'?operation(facade):Promise.all(operation as Promise<unknown>[]);
    if(property==='$disconnect'||property==='$connect')return async()=>{throw new Error('Transaction lifecycle belongs to the local worker');};
    const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
  }}) as PrismaClient;
  return facade;
}

type Handlers = (tx: PrismaClient) => Partial<Record<JobName, JobHandler>>;
export interface PublicationExecutor {
  /** Undefined means this job belongs to the caller. A dispatched claim
   * never runs again on the caller, even if its outcome is uncertain. */
  run(claim: DesktopClaim): Promise<string | null> | undefined;
  stopClaims(): void;
  close(): Promise<void>;
}
class PublicationFailure extends Error {
  constructor(readonly code: string) { super("Publication failed"); }
}

type LockedJob = Pick<DesktopClaim, "name" | "payload" | "attempts"> & { idempotencyKey: string };

async function publicationIdentity(tx: Prisma.TransactionClient, row: LockedJob) {
  const { name, payload, idempotencyKey, attempts } = row;
  if (!publicationJobs.some(stage => stage === name)) return;
  // Use the existing strict producer schemas. The parser expects a broker
  // descriptor, but only an exact match to the original SQL key is valid.
  const descriptor = { name, data: payload, id: idempotencyKey.replaceAll(":", "|") };
  const decision = sharedDecisionProjection(descriptor);
  const issued = decision ? undefined : sharedSourceRefresh(descriptor);
  const request = decision ?? issued;
  if (!request || request.idempotencyKey !== idempotencyKey) throw new Error("Invalid publication identity");
  // The worker already holds the queue row through commit. Read the SQL
  // receipt without changing the project's lock order or claiming a shared
  // attempt. A concurrent change conflicts with the Serializable ACK below.
  const receipt = await tx.jobRun.findUnique({ where: { idempotencyKey },
    select: { id: true, jobType: true, idempotencyKey: true, payloadJson: true, status: true, attemptCount: true } });
  if (!receipt || receipt.jobType !== name || receipt.idempotencyKey !== idempotencyKey ||
      !isDeepStrictEqual(receipt.payloadJson, request.payload)) {
    throw new Error("Publication receipt mismatch");
  }
  if (receipt.status === "completed") return { completed: true, receiptId: receipt.id } as const;
  if (receipt.status !== "pending" || receipt.attemptCount !== attempts - 1) throw new Error("Publication attempt mismatch");
  // Approval-specific Live Docs are anchored to a proposal. They may use a
  // later Brain retaining that approval and must never become source jobs.
  if (decision?.name === JobNames.generateLiveDoc) {
    const { projectId, proposalId, actorUserId } = decision.payload;
    const approval = await tx.specChangeProposal.findFirst({
      where: { id: proposalId, projectId, project: { status: "active" }, status: "accepted",
        acceptedAt: { not: null }, acceptedBy: actorUserId, acceptedBrainVersionId: decision.versionId,
        acceptedBrainVersion: { projectId, artifactType: "product_brain", status: { in: ["accepted", "superseded"] },
          acceptedAt: { not: null } } },
      select: { ...projectionProposalSelect, acceptedBrainVersion: { select: { payloadJson: true } } }
    });
    if (!approval) throw new Error("Approval identity mismatch");
    requireProjectedChange(approval.acceptedBrainVersion?.payloadJson, approval);
  }
  return { completed: false, receiptId: receipt.id, issued } as const;
}

// The transaction, claim check, cancellation poll and acknowledgement
// remain indivisible. Only the thread running this entire unit may differ.
export async function executeDesktopClaim(db: PrismaClient, handlers: Handlers, claim: DesktopClaim,
  stopped: () => boolean) {
  await db.$transaction(async tx=>{
    const [row]=await tx.$queryRaw<LockedJob[]>`SELECT name,payload,attempts,idempotency_key AS "idempotencyKey"
      FROM desktop_jobs WHERE id=${claim.id}::uuid
      AND status='running' AND owner_token=${claim.owner_token}::uuid AND fence=${claim.fence} AND lease_until>now() FOR NO KEY UPDATE`;
    if(!row || row.name!==claim.name || row.attempts!==claim.attempts || !isDeepStrictEqual(row.payload,claim.payload))
      throw new Error('Job ownership lost before execution');
    const stopRequested = stopped();
    const publication = stopRequested ? undefined : await publicationIdentity(tx, row);
    if(stopRequested || stopped()){
      // The claim was already in flight when access was revoked. No
      // handler ran. Return this attempt under the existing fenced lock.
      await tx.$executeRaw`UPDATE desktop_jobs SET status='queued',owner_token=NULL,lease_until=NULL,
        attempts=attempts-1,updated_at=clock_timestamp()
        WHERE id=${claim.id}::uuid AND owner_token=${claim.owner_token}::uuid AND fence=${claim.fence}
        AND status='running' AND attempts>0`;
      return;
    }
    const invoke = async (source: Prisma.TransactionClient) => {
      const facade=transactionClient(source);
      const closeReader=bindCommittedWorkerRead(facade,db, row.name === JobNames.deepResearchRun
        ? { writer: transactionClient(tx), claim } : undefined);
      let timer:ReturnType<typeof setInterval>|undefined;
      try{
        const handler=handlers(facade)[row.name];if(!handler)throw new Error('Unknown desktop job');
        const work = publication?.issued ? handler(row.payload, publication.issued) : handler(row.payload);
        await Promise.race([work,new Promise<never>((_,reject)=>{
          timer=setInterval(()=>{void db.$queryRaw<Array<{job_id:string}>>`SELECT job_id FROM desktop_job_cancellations WHERE job_id=${claim.id}::uuid`
            .then(rows=>{if(rows.length)reject(new Error('Job cancellation requested'));}).catch(reject);},100);
        })]);
      }finally{closeReader();if(timer)clearInterval(timer);}
    };
    if (row.name === JobNames.deepResearchRun) {
      // The queue lock covers the entire handler. Renew a still-live claim
      // for at most the lifetime of this transaction. A crash rolls this
      // renewal back, preserving the original deadline for the sweeper.
      const live = await tx.$executeRaw`UPDATE desktop_jobs SET lease_until =
        GREATEST(lease_until, transaction_timestamp() + interval '120 seconds')
        WHERE id=${claim.id}::uuid AND lease_until > clock_timestamp()`;
      if (live !== 1) throw new Error("Research delivery expired");
      const settleCancellation = async () => (await tx.$executeRaw`
        UPDATE desktop_jobs j SET status='cancelled',owner_token=NULL,lease_until=NULL,
          fence=fence+1,updated_at=clock_timestamp()
        WHERE j.id=${claim.id}::uuid AND j.status='running' AND j.owner_token=${claim.owner_token}::uuid
          AND j.fence=${claim.fence} AND EXISTS (
            SELECT 1 FROM deep_research_runs r WHERE r.id::text=j.payload->>'runId'
              AND r.project_id::text=j.payload->>'projectId' AND r.status='failed' AND r.progress_stage='cancelled'
          )`) === 1;
      if (await settleCancellation()) return;
      // Preserve a single immutable evidence snapshot. The outer writer can
      // see separately committed progress or a stop while that snapshot is open.
      await db.$transaction(async source => {
        await source.$executeRaw`SET TRANSACTION READ ONLY`;
        await source.$queryRaw`SELECT pg_current_snapshot()::text`;
        await invoke(source);
      }, { isolationLevel: "Serializable", maxWait: 5000, timeout: 120000 });
      if (await settleCancellation()) return;
      const [active] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM desktop_jobs
        WHERE id=${claim.id}::uuid AND lease_until>clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM desktop_job_cancellations WHERE job_id=${claim.id}::uuid)`;
      if (!active) throw new Error("Research delivery interrupted before acknowledgement");
    } else if (!publication?.completed) await invoke(tx);
    // Holding this row lock protects the entire effect transaction. An
    // expiry sweeper skips locked rows; cancellation serializes with commit.
    // Commit the durable queue acknowledgement and its matching job ledger
    // with the handler effects. A replay cannot reset an unrelated job.
    const receiptId = publication?.receiptId ?? null;
    const acknowledged = await tx.$executeRaw`WITH finished AS (
      UPDATE desktop_jobs SET status='completed',owner_token=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE id=${claim.id}::uuid AND owner_token=${claim.owner_token}::uuid AND fence=${claim.fence} AND status='running'
      RETURNING name,idempotency_key,attempts,payload
    )
    UPDATE job_runs r SET status='completed',finished_at=clock_timestamp(),last_error=NULL,
      attempt_count=GREATEST(r.attempt_count,f.attempts)
    FROM finished f WHERE r.idempotency_key=f.idempotency_key AND r.job_type=f.name
      AND r.status IN ('pending','running')
      AND (f.name<>'deep_research_run' OR (r.payload_json=f.payload AND r.attempt_count=f.attempts-1))
      AND (${receiptId}::uuid IS NULL OR (r.id=${receiptId}::uuid AND r.status='pending'
        AND r.attempt_count=f.attempts-1 AND r.payload_json=f.payload))`;
    if (publication && !publication.completed && acknowledged !== 1) throw new Error("Publication acknowledgement lost");
  },{isolationLevel:claim.name===JobNames.deepResearchRun ? 'ReadCommitted' : 'Serializable',maxWait:5000,timeout:120000});
}

export class PostgresWorker {
  private stopped=true;
  private readonly claims=new AbortController();
  private loop:Promise<void>|null=null;
  private readonly running = new Set<Promise<boolean>>();
  constructor(private db:PrismaClient,private handlers:Handlers,private onError:(error:unknown)=>void=()=>{},
    private leaseMs=30_000,private readonly publication?:PublicationExecutor){}
  /** Terminal for this engine. Stop the loop before awaiting any HTTP or
   * provider cleanup, including a claim paused in the expiry sweep. */
  stopClaims(){this.stopped=true;this.claims.abort();this.publication?.stopClaims();}
  async runOnce(){
    if(this.claims.signal.aborted)return false;
    const active=this.claimAndRun();
    this.running.add(active);
    try{return await active;}finally{this.running.delete(active);}
  }
  private async claimAndRun(){
    const queue=new PostgresJobDispatcher(this.db,this.leaseMs);
    const claim=await queue.claim(this.claims.signal,()=>this.reconcileFailures());
    if(!claim)return false;
    try{
      const delegated = this.publication?.run(claim);
      if (delegated) {
        const failure = await delegated;
        if (failure !== null) throw new PublicationFailure(failure);
      } else {
        await executeDesktopClaim(this.db, this.handlers, claim, () => this.claims.signal.aborted);
      }
    }catch(error){await queue.fail(claim,safeDesktopJobFailure(error));await this.reconcileFailures();this.onError(error);}
    return true;
  }
  /** Only terminal queue failures affect unfinished domain work. Completed
   * decisions and newer document revisions must never be reset by an old job. */
  private async reconcileFailures(){
    // A document edit, retry or report transaction may own any of these
    // rows. Skip both sides of a busy pair and revisit on the next sweep.
    // Lock the terminal delivery as well so it cannot restart mid-update.
    await this.db.$executeRaw`WITH targets AS (
      SELECT v.id FROM desktop_jobs j JOIN document_versions v ON v.id::text=j.payload->>'documentVersionId'
      WHERE j.status IN ('failed','cancelled') AND j.name IN ('parse_document','chunk_document','embed_document_chunks')
        AND v.parse_revision::text=j.payload->>'parseRevision' AND v.status IN ('pending','processing')
      FOR NO KEY UPDATE OF v,j SKIP LOCKED
    ) UPDATE document_versions v SET status='failed',processed_at=now() FROM targets t WHERE v.id=t.id`;
    await this.db.$executeRaw`WITH targets AS (
      SELECT r.id FROM desktop_jobs j JOIN deep_research_runs r ON r.id::text=j.payload->>'runId'
      WHERE j.status IN ('failed','cancelled') AND j.name='deep_research_run'
        AND r.project_id::text=j.payload->>'projectId'
        AND (j.payload->>'actorUserId' IS NULL OR r.created_by_user_id::text=j.payload->>'actorUserId')
        AND ((r.status='running' AND r.lease_owner_token=${desktopResearchLease}) OR
          (r.status='queued' AND NOT EXISTS (
            SELECT 1 FROM desktop_jobs live WHERE live.name=j.name AND live.status IN ('queued','running')
              AND live.payload->>'projectId'=j.payload->>'projectId' AND live.payload->>'runId'=j.payload->>'runId'
          )))
      FOR NO KEY UPDATE OF r,j SKIP LOCKED
    ) UPDATE deep_research_runs r SET status='failed',progress_stage='failed',
      error_message='Local worker stopped or could not execute this run. Retry after resolving the cause.',
      completed_at=now(),lease_owner_token=NULL,lease_expires_at=NULL FROM targets t WHERE r.id=t.id`;
    await this.db.$executeRaw`WITH targets AS (
      SELECT r.id,j.failure_code,j.attempts FROM desktop_jobs j JOIN job_runs r ON r.idempotency_key=j.idempotency_key
      WHERE j.status IN ('failed','cancelled') AND r.job_type=j.name AND r.status IN ('pending','running')
        AND (j.name<>'deep_research_run' OR (r.payload_json=j.payload AND r.attempt_count=GREATEST(0,j.attempts-1)))
        AND (j.name<>ALL(${[...publicationJobs]}::text[]) OR (r.payload_json=j.payload AND r.status='pending'
          AND (r.attempt_count=j.attempts-1 OR (j.status='cancelled' AND r.attempt_count=j.attempts))))
      FOR NO KEY UPDATE OF r,j SKIP LOCKED
    ) UPDATE job_runs r SET status='failed',finished_at=now(),last_error=COALESCE(t.failure_code,'cancelled'),
        attempt_count=GREATEST(r.attempt_count,t.attempts) FROM targets t WHERE r.id=t.id`;
  }
  start(){
    if(this.loop||this.claims.signal.aborted)return;
    this.stopped=false;
    const backfill=sparseBackfillPoller(this.db);
    this.loop=(async()=>{
      while(!this.stopped){
        try{
          if(await this.runOnce())continue;
          if(!this.stopped)await backfill();
        }catch(error){this.onError(error);}
        await new Promise(resolve=>setTimeout(resolve,100));
      }
    })();
  }
  async close(){
    this.stopped=true;
    await this.loop;
    await Promise.allSettled([...this.running]);
    await this.publication?.close();
    this.loop=null;
  }
}
