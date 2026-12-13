import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { stageDecisionProjection } from "../src/modules/changes/decision-projection.ts";

// No database or network. The parent owns the committed test ledger and kills
// this sender while the real post-commit callback is still waiting to run.
const [projectId, proposalId] = process.argv.slice(2);
let receipt;
const tx = { jobRun: { upsert: async ({ create }) => {
  receipt = { ...create, id: randomUUID(), attemptCount: 0, startedAt: null, finishedAt: null, lastError: null };
  return receipt;
} } };
const jobs = { enqueueProjection: async () => {
  process.send({ event: "unexpected_dispatch" });
  return "scheduled";
} };
const send = await stageDecisionProjection(tx, jobs, projectId, proposalId, false);
if (!send || !receipt) throw new Error("Missing shared projection");
const resume = once(process, "message");
process.send({ event: "commit", receipt });
await resume;
await send(tx);
