import { PrismaClient } from "@prisma/client";
import { drainSparseChunkIndex, sparseIndexStatus } from "./ingestion.js";

// Deliberately no shell expansion, implicit project, env file loader or wildcard.
// Credentials belong in the operator's existing database environment.
async function main() {
  const [projectId, action, ...extra] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(projectId ?? "")
      || (action !== undefined && action !== "--drain") || extra.length) {
    process.stderr.write("Provide DATABASE_URL and run maintenance <project-uuid> [--drain]\n");
    process.exitCode = 2;
    return;
  }
  const db = new PrismaClient();
  try {
    const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
    if (!project) throw new Error("Unknown project");
    const before = await sparseIndexStatus(db, { projectId });
    console.log(JSON.stringify({ before }));
    if (action === "--drain") {
      const result = await drainSparseChunkIndex(db, { projectId });
      const after = await sparseIndexStatus(db, { projectId });
      console.log(JSON.stringify({ ...result, after }));
      if (after.total !== after.indexed) process.exitCode = 1;
    }
  } finally {
    await db.$disconnect();
  }
}

main().catch(() => {
  process.stderr.write("Sparse maintenance did not complete. Check migration status, input bounds and outstanding work.\n");
  process.exitCode = 1;
});
