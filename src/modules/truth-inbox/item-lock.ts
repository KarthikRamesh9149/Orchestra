import type { Prisma } from "@prisma/client";

// Serialize the first transition even when no inbox state exists yet.
// Watchtower and the Inbox can both turn one signal into a shared event.
export async function lockInboxTransition(tx: Prisma.TransactionClient, projectId: string, itemId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inbox-state:${projectId}:${itemId}`}, 0))::text`;
}
