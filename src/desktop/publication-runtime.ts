import { PrismaClient } from "@prisma/client";
import { OfflineGenerationProvider } from "../lib/ai/offline.js";
import { createPublicationHandlers, publicationJobs } from "../lib/jobs/handlers.js";
import { PostgresJobDispatcher, type DesktopClaim } from "../lib/jobs/postgres.js";
import { executeDesktopClaim, safeDesktopJobFailure } from "../lib/jobs/postgres-worker.js";
import { AuditService } from "../modules/audit/service.js";
import { BrainService } from "../modules/brain/service.js";
import { ChangeProposalService } from "../modules/changes/service.js";
import { LiveDocService } from "../modules/live-doc/service.js";
import { ProjectService } from "../modules/projects/service.js";

function handlers(tx: PrismaClient) {
  const generation = new OfflineGenerationProvider();
  const jobs = new PostgresJobDispatcher(tx);
  const audit = new AuditService(tx);
  const projects = new ProjectService(tx, audit, jobs);
  const brainService = new BrainService(tx, generation, jobs, projects, audit);
  const changes = new ChangeProposalService(tx, jobs, projects, brainService, audit, {
    BETA_PRODUCT_BRAIN_MUTATION_FROM_COMMUNICATIONS: false, BETA_COMMUNICATION_AUTO_APPLY_ENABLED: false
  });
  const liveDocService = new LiveDocService(tx, generation, projects, audit, changes);
  return createPublicationHandlers({ services: { brainService, liveDocService } });
}

export function createPublisher(databaseUrl: string, stopped: Int32Array) {
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.searchParams.getAll("host").some(host => !host.startsWith("/"))) {
    throw new Error("Local publication database required");
  }
  // The writer, committed read and cancellation monitor can overlap.
  url.searchParams.set("connection_limit", "3");
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  let checked = false;
  return {
    async execute(claim: DesktopClaim) {
      if (!publicationJobs.some(name => name === claim.name)) return "handler_failed";
      try {
        if (!checked) {
          const roles = await client.$queryRaw<Array<{unsafe: boolean}>>`SELECT
            (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR EXISTS
              (SELECT 1 FROM pg_class WHERE relname='desktop_jobs' AND relowner=pg_roles.oid)) AS unsafe
            FROM pg_roles WHERE rolname=current_user`;
          if (roles.length !== 1 || roles[0]?.unsafe !== false) throw new Error("Unsafe publication role");
          checked = true;
        }
        await executeDesktopClaim(client, handlers, claim, () => Boolean(Atomics.load(stopped, 0)));
        return null;
      } catch (error) {
        return safeDesktopJobFailure(error);
      }
    },
    async close() { await client.$disconnect(); }
  };
}
