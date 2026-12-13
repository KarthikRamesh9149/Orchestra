import { AppError } from "../../app/errors.js";
import { manualReplacement } from "../../lib/retrieval/revision-identity.js";

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function isLiveDocEdit(proposal: { impactSummaryJson?: unknown }) {
  const impact = proposal.impactSummaryJson;
  return record(impact) && impact.changeSource === "live_doc_edit";
}

// The draft is checked under lock before the approval can commit. Persist
// the full reviewed content, even if the item also references an older
// decision. The generic section label is not the proposed edit.
export function approvedLiveDocText(proposal: { impactSummaryJson?: unknown; newUnderstandingJson?: unknown }) {
  if (!isLiveDocEdit(proposal)) return null;
  const next = proposal.newUnderstandingJson;
  if (!record(next) || typeof next.content !== "string" || !next.content.trim()) throw draftConflict();
  return next.content;
}

export function draftConflict() {
  return new AppError(409, "The draft changed. Reload the section before continuing.", "live_doc_draft_changed");
}

type Proposal = Parameters<typeof manualReplacement>[0];

// A description labels the proposal. Only explicit wording fields can
// override it. A statement on its own never installs a section overlay.
const explicitKeys = ["content", "text", "statement", "requirement", "wording", "decision", "understanding"];
export const ambiguousWording = "The proposal contains conflicting wording. Resolve it before accepting.";

export function resolveApprovalWording(proposal: Proposal) {
  const next = proposal.newUnderstandingJson;
  const values = typeof next === "string" ? [next] :
    next && typeof next === "object" && !Array.isArray(next)
      ? explicitKeys.map(key => Reflect.get(next, key)).filter((value): value is string => typeof value === "string")
      : [];
  const candidates = values.filter(value => value.trim());
  const ambiguous = new Set(candidates.map(value => value.trim())).size > 1;
  const replacement = ambiguous ? null : manualReplacement(proposal);
  const liveDoc = isLiveDocEdit(proposal);
  const draftText = liveDoc && next && typeof next === "object" && Reflect.get(next, "content");
  // Reads must be able to display the surrounding history even if the
  // structured edit is malformed. The command still enforces draft integrity.
  const invalidDraft = liveDoc && (typeof draftText !== "string" || !draftText.trim());
  const explicit = ambiguous || invalidDraft ? null :
    approvedLiveDocText(proposal) ?? replacement?.text ?? candidates[0] ?? null;
  return { ambiguous: ambiguous || invalidDraft, explicit, replacement };
}

// Use the same approved wording for search, prompts and replay as the
// decision writer. The summary remains a label on pending suggestions.
// Whether a row has an authenticated acceptance is a separate check.
export function proposalEvidenceText(proposal: Partial<Proposal> & {
  status: string; summary: string; proposalType?: string; decisionRecordId?: string | null
}) {
  if (proposal.status !== "accepted") return proposal.summary;
  const wording = resolveApprovalWording({ ...proposal, links: proposal.links ?? [] });
  if (wording.ambiguous) return null;
  // A linked decision can retain its own earlier statement on acceptance.
  // Only an independently authorized decision_record can supply that text.
  if (!wording.explicit && proposal.proposalType === "decision_change" && proposal.decisionRecordId) return null;
  const body = wording.explicit ?? proposal.summary;
  return body?.trim() ? body : null;
}

export function requireApprovalWording(proposal: Proposal) {
  if (isLiveDocEdit(proposal)) approvedLiveDocText(proposal);
  const resolved = resolveApprovalWording(proposal);
  if (resolved.ambiguous) throw new AppError(409, ambiguousWording, "proposal_wording_ambiguous");
  return resolved;
}
