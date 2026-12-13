import { buildAuthorizedSparseIndex, tokenizeSparse, tokenizeSparseSelective, type SparseScope } from "./sparse/index.js";

export type Passage = {
  id: string; title: string; text: string; status: string; sourceId: string; kind: string;
};
export type Strategy = "word" | "selective" | "coverage" | "caution" | "clauses" | "corroboration" | "dimensions";
const stop = new Set(("a an and are as at be been by can could did do does during for from give has have how i if in into is it its me " +
  "my of on or our please should so tell that the their then there this to us was we were what when where which who why will with " +
  "would you your now using send liste ident show about any state").split(" "));
export function technicalKeys(text: string) {
  return [...new Set(tokenizeSparseSelective(text).filter(k => k.startsWith("=") && /\p{L}/u.test(k) && /\d/u.test(k))
    .map(k => k.slice(1)))];
}
const terms = (text: string) => new Set(tokenizeSparseSelective(text).filter(t => !stop.has(t)));
const shared = (a: Set<string>, b: Set<string>) => Array.from(a).filter(t => b.has(t));
const history = /\b(before|original(?:ly)?|prior|former|used to|at first|historical|previous(?:ly)?|superseded|initial(?:ly)?|old|earlier|during commissioning)\b/i;
const proposal = /\b(pending|propos\w+|requested|suggested|under review|consider\w+|await\w+|draft|unapproved|rejected)\b/i;
const decision = /\b(approved?|authori[sz]\w+|signed off|decision|ratified|accepted)\b/i;
const deployed = /\b(production|rolled out|deployed|live activation|went live|shipped)\b/i;
const denial = /\b(no|not|wasn't|unapproved|denied|pending|unconfirmed|rejected|never|only|not yet)\b/i;

export function questionSignals(query: string) {
  return { past: history.test(query), proposed: proposal.test(query), authority: decision.test(query),
    multi: /\b(and|both|compare|versus|vs|conflict|differ|each|also|contrast|alongside)\b/i.test(query),
    rollout: deployed.test(query), identifiers: technicalKeys(query) };
}

type Ranked = { row: Passage; score: number; hits: string[]; anchors: string[]; identifiers: string[]; words: Set<string> };
function comparableConflict(a: Ranked, b: Ranked) {
  if (a.row.sourceId === b.row.sourceId || a.row.status !== b.row.status || a.row.kind !== b.row.kind) return false;
  const units = (text: string) => [...text.matchAll(/\b(\d+(?:[.:]\d+)?)\s*([a-z%]+)/gi)]
    .map(m => [m[1], m[2].toLowerCase()]);
  const second = units(b.row.text);
  return shared(a.words, b.words).length >= Math.min(a.words.size, b.words.size) * .65 &&
    units(a.row.text).some(([n, u]) => second.some(([m, v]) => u === v && n !== m));
}

const shortScope = /\b(this|my|our|that|these|above|original|current|previous|previously|already|approved|proposed|pending|draft|today|yesterday|last|next|now)\b|\d|["“]/i;
const ownerRequest = /\b(who|which (?:person|individual)|name (?:of )?(?:the )?(?:person|individual))\b/i;
const unassigned = /\b(no (?:one|person|individual|owner|recipient)|no[ -]?one|unassigned|not (?:yet )?(?:assigned|named|approved|confirmed|signed)|awaiting (?:approval|assignment))\b/i;
const conditional = /\b(requires?|needs?|pending|subject to|conditional on|awaits?|contingent on)\b[^.!?]{0,55}\b(approval|agreement|sign.off|decision|authorization|consent|ratification)\b/i;
const deliveryRequest = /\b(launched?|release[ds]?|ship(?:ped|s)?|deployed|went live|go live|rolled out)\b/i;
const negativeDelivery = /\b(not (?:yet )?(?:released|deployed|shipped|live|launched)|skipped|cancelled|unreleased|rollback|failed|staging only)\b/i;
const affirmedDelivery = /\b(shipped|delivered|became available|rolled out|released|went live|deployed|launched)\b/i;
const scopeExclusion = /\b(unrelated to|disconnected from|excludes?|except for|unconnected to|not (?:part of|associated with)|unrelated example|unrelated project)\b/i;
const qualifier = /\b(under review|awaiting|proposal|suggestion|requested|proposed|pending|draft|rejected)\b/i;
const facets = (s: string) => s.split(/\s+(?:and|versus|vs\.?|as well as|alongside)\s+|[?;]\s+/i)
  .map(text => text.trim()).filter(text => terms(text).size > 0).slice(0, 3);
const numericalConflict = (query: string) => /\b(competing|inconsistent|conflicting|disagree|contradict\w*|precedence)\b/i.test(query);

// A deployment mentioned in a pull request is not sufficient evidence of
// shipping. These predicates only suppress answers. Never generate a positive
// claim from the presence of a keyword or from absence of a counterexample.
export function requiresMoreEvidence(question: string, text: string) {
  if (ownerRequest.test(question) && (unassigned.test(text) || decision.test(question) && conditional.test(text)))
    return true;
  if (deliveryRequest.test(question) && /\b(when|where|which date|what date|how many|who|what time)\b/i.test(question) &&
      (!affirmedDelivery.test(text) || negativeDelivery.test(text))) return true;
  const order = (value: string) => /\b(after|following|later than)\b/i.test(value) ? 1 :
    /\b(before|prior to|earlier than)\b/i.test(value) ? -1 : 0;
  return order(question) * order(text) === -1 && !/\b(both|compare|changed?|previous|new|former|difference|from)\b/i.test(question);
}

// Coarse dimensions broaden search only. No conversion, unit inference or
// numerical claim is made from a synonym. Text always comes from a passage.
const concepts = [
  ["limit", "quota", "allowance", "cap", "capacity", "ceiling", "maximum"],
  ["interval", "period", "cadence", "frequency", "duration"],
  ["owner", "assignee", "responsible", "accountable"],
  ["deadline", "milestone", "due date", "cutoff"],
  ["default", "normal", "ordinary", "baseline", "standard", "usual"],
  ["exemption", "exception", "override", "waiver", "variance"]
].map(group => ({ terms: terms(group.join(" ")), words: group }));
const dimensionTerms = (text: string) => {
  const keys = terms(text);
  return concepts.filter(group => shared(keys, group.terms).length);
};
const hasMagnitude = /\b\d+(?:[.,]\d+)?(?:\s?(?:%|[a-zµ]{1,20}))?\b/i;
function dimensionWeight(clause: string, passage: Passage) {
  const obligations = dimensionTerms(clause);
  if (!obligations.length) return 1;
  const text = passage.text;
  const expressed = dimensionTerms(text);
  let weight = 1;
  if (obligations.some(c => expressed.includes(c))) weight *= 1.25;
  if (obligations.includes(concepts[4]) && !obligations.includes(concepts[5]) && expressed.includes(concepts[5]))
    weight *= .4;
  if (obligations.includes(concepts[5]) && expressed.includes(concepts[5])) weight *= 1.3;
  if (obligations.some(c => c === concepts[0] || c === concepts[1]) && hasMagnitude.test(text)) weight *= 1.45;
  return weight;
}

function facetScore(clause: string, row: Ranked, candidates: Ranked[], preferred?: Ranked) {
  const words = terms(clause);
  const body = terms(row.row.text);
  const matches = shared(words, row.words);
  if (!matches.length) return 0;
  const paired = !!preferred && preferred.identifiers.some(key => row.identifiers.includes(key));
  const detail = matches.reduce((sum, key) => sum +
    Math.log(1 + candidates.length / candidates.filter(r => r.words.has(key)).length) *
    (body.has(key) ? 1 : .75) * (preferred?.words.has(key) ? .4 : 1), 0);
  const asksProposal = qualifier.test(clause);
  const asksDecision = decision.test(clause);
  const dimension = asksProposal ? ["pending", "rejected"].includes(row.row.status) ? 3 : .5 :
    asksDecision && row.row.status === "accepted" ? 2 : 1;
  const exclusion = scopeExclusion.test(row.row.text) ? .08 : 1;
  const evidence = paired ? 1.7 : 1;
  return detail * dimension * exclusion * evidence * (1 + Math.log1p(row.score) / 10);
}

function selectFacets(query: string, candidates: Ranked[], first: Ranked, strong: boolean, dimensions: boolean) {
  const parts = facets(query);
  const chosen: Ranked[] = [];
  for (const part of parts) {
    const ranked = candidates.map(row => ({ row, score: facetScore(part, row, candidates, chosen[0]) *
      (dimensions ? dimensionWeight(part, row.row) : 1) }))
      .filter(x => x.score > 0).sort((a, b) => b.score - a.score || b.row.score - a.row.score);
    const best = ranked[0];
    if (!best || !chosen.length && best.row.score < first.score * .07) continue;
    const existing = chosen.find(row => row.row.id === best.row.row.id);
    if (existing) continue;
    if (chosen.length) {
      const primary = chosen[0];
      const sharedKey = primary.identifiers.some(key => best.row.identifiers.includes(key));
      const newStatus = qualifier.test(part) && ["pending","rejected"].includes(best.row.row.status);
      const hasNovel = shared(terms(part), best.row.words).some(t => !primary.words.has(t));
      const prior = ranked.find(x => x.row.row.id === primary.row.id);
      if (!newStatus && !sharedKey && (!hasNovel || prior && prior.score >= .8 * best.score)) continue;
      if (strong && !sharedKey && primary.identifiers.length && best.row.identifiers.length &&
          !questionSignals(query).identifiers.length && !newStatus) continue;
    }
    chosen.push(best.row);
  }
  return chosen.length ? chosen : [first];
}

/** Input must already be authorization-filtered, including every ancestor.
 * The renderer quotes evidence directly. It never upgrades a proposal, inferred
 * implementation or provider message into an approval. */
export function selectQuotedEvidence(
  query: string, authorized: readonly Passage[], scope: SparseScope, strategy: Strategy
) {
  const q = questionSignals(query);
  const wanted = terms(query);
  const documents = authorized.filter(row => row.status !== "superseded" || q.past);
  const rows = new Map(documents.map(row => [row.id, row]));
  const index = buildAuthorizedSparseIndex(documents, scope, strategy === "word"
    ? { tokenize: tokenizeSparse } : { tokenize: tokenizeSparseSelective, titleWeight: 2 });
  const dimensions = strategy === "dimensions";
  const guarded = dimensions || ["caution", "clauses", "corroboration"].includes(strategy);
  const coverage = strategy === "coverage" || guarded;
  const decompose = dimensions || strategy === "clauses" || strategy === "corroboration";
  const strong = strategy === "corroboration";
  const byId = new Map<string, Ranked>();
  const refs = new Set<string>();
  function add(id: string, score: number, hop: boolean) {
    const row = rows.get(id)!;
    const words = terms(row.title + " " + row.text), hits = shared(wanted, words);
    const identifiers = technicalKeys(row.title + " " + row.text);
    const anchors = identifiers.filter(i => q.identifiers.includes(i));
    const linked = hop && identifiers.some(i => refs.has(i));
    if (coverage) {
      score *= 1 + hits.length / Math.max(1, wanted.size);
      score += 5 * anchors.length + (linked ? 2 : 0);
      if (q.past && row.status === "superseded") score *= 1.7;
      if (q.authority && row.status === "accepted") score *= 1.35;
      if (row.status === "pending" || row.status === "rejected") score *= q.proposed ? 1.4 : .6;
      if (q.identifiers.length && !anchors.length && !linked) score *= .25;
    }
    if (decompose && scopeExclusion.test(row.text)) score *= .12;
    if (score > (byId.get(id)?.score ?? 0)) byId.set(id, { row, score, words, hits, anchors, identifiers });
  }
  try {
    for (const hit of index.search(query, scope, 100)) add(hit.id, hit.score, false);
    if (decompose && q.multi) {
      for (const clause of facets(query)) {
        for (const hit of index.search(clause, scope, 24)) add(hit.id, hit.score, false);
        if (dimensions) {
          const expansion = dimensionTerms(clause).flatMap(c => c.words);
          if (expansion.length) for (const hit of index.search(expansion.join(" "), scope, 12)) add(hit.id, hit.score, false);
        }
        if (strong) {
          const best = [...byId.values()].sort((a, b) => b.score - a.score)[0];
          const residual = [...terms(clause)].filter(key => !best?.words.has(key));
          if (residual.length) for (const hit of index.search(residual.join(" "), scope, 12)) add(hit.id, hit.score, false);
        }
      }
    }
    if (coverage && q.multi) {
      const first = [...byId.values()].sort((a, b) => b.score - a.score)[0];
      for (const id of first?.identifiers.slice(0, 2) ?? []) {
        if (q.identifiers.includes(id)) continue;
        refs.add(id);
        for (const hit of index.searchIdentifiers([id], scope, 10)) if (hit.id !== first.row.id) add(hit.id, hit.score, true);
      }
    }
  } finally {
    index.dispose();
  }
  const ranked = [...byId.values()].sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
  const ranking = ranked.slice(0, 10).map(h => h.row.id);
  const none = (mode: "clarify" | "abstain", confidence = .1) =>
    ({ mode, ranking, confidence, selected: [] as string[] });
  const first = ranked[0];
  if (guarded && wanted.size <= 2 && !shortScope.test(query) && documents.length > 1) return none("clarify", .08);
  if (guarded && first && requiresMoreEvidence(query, first.row.text)) return none("abstain", .06);
  if (!first || !wanted.size || !first.hits.length) return none("abstain");
  if (q.identifiers.length && !first.anchors.length) return none("abstain");
  const support = first.hits.length / wanted.size;
  if (first.hits.length < 2 && support < .45 && !first.anchors.length) return none("abstain", .25);
  if (coverage) {
    if (q.past && first.row.status !== "superseded" && !history.test(first.row.text)) return none("abstain", .2);
    if (q.authority && !q.proposed && first.row.status !== "accepted" && !denial.test(first.row.text))
      return none("abstain");
    if (q.rollout && !deployed.test(first.row.text) && !denial.test(first.row.text)) return none("abstain");
    if (first.row.status === "pending" && !q.proposed && !proposal.test(first.row.text)) return none("abstain");
  }
  const selected = [first.row.id];
  const conflict = ranked.slice(1, 6).find(hit => hit.score >= first.score * .52 && comparableConflict(first, hit));
  if (conflict) return { mode: "conflict" as const, selected: [...selected, conflict.row.id], ranking, confidence: .88 };
  if (decompose && q.multi && facets(query).length > 1 && !numericalConflict(query)) {
    const picked = selectFacets(query, ranked.slice(0, 24), first, strong, dimensions);
    if (picked.some(hit => requiresMoreEvidence(query, hit.row.text))) return none("abstain", .15);
    const ids = picked.map(hit => hit.row.id);
    return { mode: "answer" as const, selected: ids,
      ranking: [...new Set([...ids, ...ranking])].slice(0, 10), confidence: .88 };
  }
  const threshold = first.score * (coverage ? .24 : .5);
  if (coverage && !q.multi && !q.identifiers.length && ranked[1]?.score >= first.score * .90 &&
      ranked[1].row.sourceId !== first.row.sourceId && first.identifiers.length && ranked[1].identifiers.length &&
      !first.identifiers.some(i => ranked[1].identifiers.includes(i))) return none("clarify", .2);
  if (q.multi) {
    const more = ranked.slice(1, 10).filter(r => r.score >= threshold &&
      (!coverage || r.hits.some(t => !first.words.has(t)) || r.identifiers.some(id => refs.has(id)) ||
        q.proposed && r.row.status !== first.row.status && r.hits.length > 0));
    if (more.length) selected.push(more[0].row.id);
  }
  return { mode: "answer" as const, ranking, selected, confidence: guarded ? (support >= .5 ? .94 : .78) : Math.min(.97, .5 + .47 * support) };
}
