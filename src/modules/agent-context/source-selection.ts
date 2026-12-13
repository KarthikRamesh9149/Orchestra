import { buildRecallPreservingWebsearchQuery } from "../../lib/retrieval/lexical.js";
import type { AgentContextPackBudgetPreset } from "@prisma/client";
import type { AgentContextEvidenceCandidate, AgentContextSeedReference } from "./types.js";

const statusWeight: Record<string, number> = {
  current_accepted_truth: 100,
  accepted_change: 95,
  accepted_decision: 94,
  coding_requirement: 86,
  diagram: 70,
  original_source: 68,
  manual_context: 64,
  transcript_evidence: 62,
  communication_evidence: 60,
  responsibility_task: 58,
  dashboard_signal: 45,
  pending_suggestion: 20,
  limitation: 0
};

const budgetLimit: Record<AgentContextPackBudgetPreset, number> = {
  compact: 6,
  normal: 10,
  detailed: 16
};

const defaultProviders = ["manual_import", "fireflies_ai", "slack", "clickup", "granola", "microsoft_teams"];
const hiddenProviders = new Set(["gmail", "google_gmail", "outlook", "whatsapp", "whatsapp_business"]);

// Agent packs are exportable even outside MVP mode. Resolve their message
// policy once per read and apply it to direct and transitive evidence alike.
export function agentMessageProviders(value?: unknown) {
  const providers = Array.isArray(value) ? value.map(String) : typeof value === "string"
    ? value.split(",").map(item => item.trim()) : defaultProviders;
  return new Set(providers.filter(provider => provider && !hiddenProviders.has(provider)));
}

export function filterAgentContextEvidenceForMvp(
  candidates: AgentContextEvidenceCandidate[],
  options: { mvpMode: boolean; enabledProviders: string[] | ReadonlySet<string> }
) {
  if (!options.mvpMode) return { allowed: candidates, excluded: [] as AgentContextEvidenceCandidate[] };
  const allowedProviders = Array.isArray(options.enabledProviders)
    ? agentMessageProviders(options.enabledProviders.length ? options.enabledProviders : undefined)
    : options.enabledProviders;
  const allowed: AgentContextEvidenceCandidate[] = [];
  const excluded: AgentContextEvidenceCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.provider || allowedProviders.has(candidate.provider)) {
      allowed.push(candidate);
    } else {
      excluded.push(candidate);
    }
  }
  return { allowed, excluded };
}

export function matchesSeed(candidate: AgentContextEvidenceCandidate, seed: AgentContextSeedReference) {
  const aliases: Record<string, string> = {
    product_brain_area: "product_brain", live_doc_section: "live_doc", manual_context: "project_context",
    diagram: "project_diagram", coding_requirement: "coding_requirements",
    responsibility: "project_responsibility", dashboard: "dashboard_snapshot"
  };
  return candidate.sourceRefType === (aliases[seed.type] ?? seed.type) && candidate.sourceRefId === seed.id;
}

export function rankAgentContextSources(
  candidates: AgentContextEvidenceCandidate[],
  options: { budgetPreset: AgentContextPackBudgetPreset; taskPrompt?: string; seedReference?: AgentContextSeedReference }
) {
  // A relevance boost can choose among evidence rows. It never changes
  // authority, and is capped below the gap to a recorded decision.
  const terms = buildRecallPreservingWebsearchQuery(options.taskPrompt ?? "", 24).split(" OR ").filter(Boolean);
  const seed = options.seedReference;
  const deduped = new Map<string, { candidate: AgentContextEvidenceCandidate; score: number }>();
  for (const candidate of candidates) {
    const key = `${candidate.sourceRefType}:${candidate.sourceRefId}`;
    const exact = seed && matchesSeed(candidate, seed);
    const text = [candidate.title, candidate.excerpt, candidate.summary].join(" ").toLowerCase();
    const relevance = Math.min(32, 8 * terms.filter(term => text.includes(term)).length);
    const score = (statusWeight[candidate.evidenceStatus] ?? 10) + candidate.score +
      (exact ? 40 : relevance) + (candidate.citation ? 5 : 0);
    if (score >= (deduped.get(key)?.score ?? -Infinity)) deduped.set(key, { candidate, score });
  }
  const ranked = Array.from(deduped.values()).sort((left, right) => right.score - left.score);
  const selected = ranked.slice(0, budgetLimit[options.budgetPreset]);
  // Only reserve a slot among already eligible sources. Selection grants no authority.
  const requested = seed && ranked.find(row => matchesSeed(row.candidate, seed));
  if (requested && !selected.includes(requested)) selected[selected.length - 1] = requested;
  return selected.map(({ candidate }, index) => ({ ...candidate, sortOrder: index }));
}

export function isCurrentTruthEvidence(candidate: { sourceRefType: string; evidenceStatus: string }) {
  // Generated aggregate artifacts use an "accepted" lifecycle status too. That
  // status (or a projected boolean) cannot approve the raw material they contain.
  return (candidate.sourceRefType === "change_proposal" && candidate.evidenceStatus === "accepted_change")
    || (candidate.sourceRefType === "decision_record" && candidate.evidenceStatus === "accepted_decision");
}
