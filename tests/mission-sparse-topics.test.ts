import assert from "node:assert/strict";
import { test } from "vitest";
import { narrowTopicTerms, preferExactTopics } from "../src/lib/retrieval/sparse/topics.js";
import { buildRecallPreservingWebsearchQuery } from "../src/lib/retrieval/lexical.js";

const topicsFor = (query: string) => narrowTopicTerms(query, buildRecallPreservingWebsearchQuery(query, 24).split(" OR ").filter(Boolean));
const row = (id: string, content: string, title = "Memo") => ({ documentVersionId: id, content,
  documentVersion: { document: { id, title } } });

test("a single precise topic rejects wrapper-only rows and unrelated prefix collisions", () => {
  const topics = topicsFor("Find Pollenridge in the project documents.");
  assert.deepEqual(topics, ["pollenridge"]);
  const first = row("a", "Pollenridge reporting calendar"), second = row("a", "Additional Pollenridge approvals");
  assert.deepEqual(preferExactTopics([first, row("b", "The team is in the project room."),
    row("c", "Pollen distribution note"), second], topics), [first, second]);
});

test("admission counts distinct, already authorized source documents and preserves stem-only hits", () => {
  const body = Array.from({ length: 8 }, (_, i) => row("control", "Billing reversal procedure " + i));
  const filler = ["sales", "archive", "reviews"].map(id => row(id, "Billing cycle"));
  assert.deepEqual(preferExactTopics([...body, ...filler], ["billing", "reversal"]), body);
  const policy = [row("a", "The policy register"), row("b", "Policy approval")];
  assert.deepEqual(preferExactTopics(policy, ["policies"]), policy);
});

test("multi-facet, scoped, numeric and multilingual query terms are never stripped by a singleton shortcut", () => {
  for (const query of [
    "Compare billing and routing", "Record 45 rules", "Billing versus routing", "Fee amount, return date",
    "Usage: accounts", "Invoice RB-19", "Who owns client.api", "Evaluate C++", "Analyse facturé", "加入 client",
    "Find the preferred database storage reliability operating parameters"
  ]) assert.deepEqual(topicsFor(query), []);
});
