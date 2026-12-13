// Inspect offsets in the unsliced source. A pasted ellipsis is never
// evidence that a number, decision or qualification ended at the budget.
const sensitive = /[\p{N}\p{Sc}%‰‱]|\b(?:approv\w*|accept\w*|authori[sz]\w*|sign(?:ed|s)? off|greenlit|clear(?:ance|ed|s)|ratifi\w*|permit\w*|sanction\w*|endors\w*|cancell?\w*|disabl\w*|suspend\w*|abandon\w*|postpon\w*|defer\w*|revok\w*|withdrawn|reverted|rolled back|reject\w*|denied|deployed|released|launched|went live|shipped|rolled out|in production)\b/iu;

/** Bound one source window. Callers reserve three characters per omitted
 * end. Preserve complete sentences verbatim. For long unpunctuated text
 * keep ordinary context, but never expose a clipped quantitative assertion
 * even when the cut is between an amount and its unit or qualification. */
export function evidenceWindow(text: string, start: number, end: number) {
  const left = start > 0, right = end < text.length;
  if (!left && !right) return text;
  // Use one real character of look-ahead. A decimal point immediately
  // before a cut cannot double as a manufactured sentence terminator.
  const view = text.slice(start, end + 1);
  const stops = [...view.matchAll(/[.!?](?=\s)/gu)];
  let lo = start, hi = end;
  if (left) {
    const first = stops[0];
    const through = first ? start + first.index + 1 : end;
    const boundary = /\s/u.test(text[start - 1]) && /[.!?]\s+$/u.test(text.slice(0, start));
    if (!boundary && sensitive.test(text.slice(start, through))) lo = through;
    else if (!/\s/u.test(text[start - 1])) while (lo < end && !/\s/u.test(text[lo])) lo++;
  }
  if (right) {
    const last = stops.at(-1);
    const from = last ? start + last.index + 1 : start;
    if (sensitive.test(text.slice(from, end))) hi = from;
    else if (!/\s/u.test(text[end])) while (hi > start && !/\s/u.test(text[hi - 1])) hi--;
  }
  const passage = text.slice(lo, hi).trim();
  if (!passage) return "";
  return (left ? "..." : "") + passage + (right ? "..." : "");
}

export function evidencePrefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  if (limit <= 3) return "";
  return evidenceWindow(text, 0, limit - 3);
}
