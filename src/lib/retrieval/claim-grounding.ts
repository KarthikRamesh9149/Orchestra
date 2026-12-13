/** Narrow checks over the actual prompt excerpts. Matching text and polarity
 * are necessary checks for these claims. They cannot establish entailment. */
export interface ClaimSource {
  excerpt: string;
  /** The prompt label can identify a speaker. It cannot supply a fact. */
  title?: string;
  /** Body-only text in the prompt. Null means the adapter could not establish it. */
  approvedBody?: string | null;
  truthStatus: string;
  observedAt: string | null;
  sourceType: string;
}

/** Some comparisons put both source labels before one shared predicate.
 * Only the adapter can check these against the requested source identities. */
export interface ComparisonChecks {
  heading: (text: string) => boolean;
  attributed: (text: string, source: ClaimSource) => boolean;
  shared: (text: string) => Set<number>;
}

const marker = /\[E(\d+)\]/gi;
const references = /(?:\[E\d+\][ \t]*)+/gi;
// Extract complete values before reducing prose to words. Keep the sign,
// currency, scale and unit attached to their number, without using floats.
const scalar = String.raw`(?:(?:\d{1,3}(?:[, ]\d{3})+|\d+)(?:\.\d+)?|\.\d+)`;
const sign = String.raw`(?:[+\-±][ \t]*)?`;
const currencyCode = String.raw`(?:USD|AUD|EUR|GBP|JPY|CAD|INR|CNY|CHF|NZD|SGD|HKD)`;
const prefix = String.raw`${sign}(?:(?:\p{Sc}|${currencyCode})[ \t]*${sign})?`;
// A ratio is a single literal value. Neither side can support an independent
// claim. Keep mixed numbers distinct from improper fractions (1½ vs 11/2).
const fraction = String.raw`(?:\d+[ \t]+)?${scalar}(?:[ \t]*[/⁄∕÷⧸:∶][ \t]*${prefix}${scalar})+`;
const measure = String.raw`[%‰‱]|percent\b|milliseconds?\b|seconds?\b|minutes?\b|hours?\b|days?\b|weeks?\b|months?\b|years?\b|seats?\b|users?\b|accounts?\b|requests?\b|licen[cs]es?\b|items?\b|customers?\b|employees?\b|devices?\b|projects?\b|teams?\b|secs?\b|mins?\b|hrs?\b|GB\b|MB\b|KB\b|TB\b|ms\b|${currencyCode}\b`;
const quantities = new RegExp(
  String.raw`(?<![\p{L}\p{N}_.])(?<!\d,)(${prefix})` +
  String.raw`(${fraction}|${scalar})(?:[ \t-]*(thousand|million|billion|trillion|k)\b)?` +
  String.raw`(?:[ \t-]*(${measure})|(\p{L}[\p{L}\p{N}_]*))?(?![\p{L}\p{N}_]|[.,]\d)(?:[ \t]*([+\-±])(?![\p{L}\p{N}_]))?`, "giu");
const amountKey = (number: string) => {
  if (/[/⁄∕÷⧸:∶]/u.test(number)) {
    return "fraction:" + number.replace(/[ \t]*[/⁄∕÷⧸][ \t]*/gu, "/")
      .replace(/[ \t]*[:∶][ \t]*/gu, ":").replace(/[ \t]+/gu, " ");
  }
  const [whole, decimal = ""] = number.replaceAll(/[, ]/g, "").split(".");
  return (whole || "0") + "." + decimal.replace(/0+$/, "");
};
const monetaryUnit = new RegExp("^" + currencyCode + "$", "i");
const unit = (value: string) => value.toLowerCase().replace(/^percent$/, "%")
  .replace(/^milliseconds?$/, "ms").replace(/^licence/, "license").replace(/(?<!^m)s$/, "")
  .replace(/^sec$/, "second").replace(/^min$/, "minute").replace(/^hr$/, "hour");
export const normalizeClaimText = (s: string) => s
  .replace(/(\d)(?=[¼½¾⅐-⅞])/gu, "$1 ").normalize("NFKC").replace(/\p{Cf}/gu, "")
  .replace(/[−–]/gu, "-").replace(/[*\x60]|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "").replace(/[‘’ʼ]/gu, "'")
  .replace(/\b(is|are|was|were|has|have|had|do|does|did|ca|could|wo|would|should|must|need|might|sha)n't\b/gi,
    (_, verb: string) => (verb.toLowerCase() === "ca" ? "can" : verb.toLowerCase() === "wo" ? "will" :
      verb.toLowerCase() === "sha" ? "shall" : verb) + " not")
  // Preserve the object of every exception. Canonicalise before polarity
  // checks so "not including X" does not negate the governing decision.
  .replace(/\b(?:excluding|except(?:ing| for)?|apart from|other than|not including|with the exception of|save for)\b/giu, "except")
  .replace(/\bbut\s+except\b/giu, "except")
  .replace(/\bbut not\s+(?!(?:yet |already )?(?:approved|accepted|rejected|deployed|released|shipped)\b)/giu, "except ")
  .replace(/\b((?:all|every|any)(?: [\p{L}-]+){0,4}),?\s+but\s+/giu, "$1 except ")
  .replace(/\bexcept ([^.!?;\n,]{1,100}?)\s+(?:is|are|was|were|remains?)\s+(?:explicitly )?excluded\b/giu, "except $1")
  .replace(/,\s*except\b/giu, " except");
// A shared predicate ("asked for 12 and was denied") needs its subject.
// A second object ("approved 12 and denied 16") needs a separate check.
const pieces = (s: string) => normalizeClaimText(s).split(/(?:[;?\n]+|!(?!=)|\.(?!\d))/iu)
  .flatMap(sentence => /\bexcept\b/iu.test(sentence) ? [sentence] : sentence.split(/(?:,\s+yet\s+|,?\s+(?:but|whereas|while|although)\s+|(?:,\s+|\s+and\s+)(?=(?:was |is |has |has been )?(?:approved|accepted|deployed|released|rejected|denied|declined|requested|proposed|pending|reviewed|discussed|not approved|shipped|rolled out)\s+\S))/iu));

// Keep a subject and its values together, including ledgers ("A: $10,
// B: $20") and verbs we have never seen. Amount lists without a new
// lexical subject and dependent predicates retain their original context.
export function independentClaims(sentence: string) {
  // Never detach a list of exceptions from its predicate. When a second
  // assertion shares the sentence, require the whole rather than guessing.
  if (/\bexcept\b/iu.test(sentence)) return [sentence];
  const clauses: string[] = [];
  let start = 0, shared = "";
  const parts = Array.from(sentence.matchAll(/(?:,\s*(?:and\s+)?|\s(?:and|&)\s+|\|\s*)/giu));
  for (const [i, divider] of parts.entries()) {
    const next = divider.index + divider[0].length;
    const right = sentence.slice(next, parts[i + 1]?.index);
    // In "8 seats in X and 40 seats in Y", carry only the common
    // predicate. Keeping both amounts in one bag would let X and Y
    // exchange values. A grouping comma inside a scalar is not a list.
    const left = shared + sentence.slice(start, divider.index);
    const first = left.matchAll(quantities).next().value;
    const second = right.matchAll(quantities).next().value;
    if (first && second?.index === 0 &&
        !(divider[0] === "," && /\d$/u.test(left)) &&
        /^\s+(?:in|at|on|for|across|within|from|to|under|per|by)\s+\S/iu.test(right.slice(second[0].length)) &&
        /^\s+(?:in|at|on|for|across|within|from|to|under|per|by)\s+\S/iu.test(left.slice(first.index + first[0].length))) {
      clauses.push(left);
      shared = left.slice(0, first.index);
      start = next;
      continue;
    }
    if (!/^\p{L}/u.test(right) || /^(?:has|have|is|are|was|were|not|never|still|when|if|unless|until|before|after|for|with|without|excluding|except)\b/iu.test(right)) continue;
    const twoAmounts = /\d/u.test(right) && /\d/u.test(left);
    const twoReleases = releaseState(right) !== "none" && releaseState(left) !== "none";
    if (!twoAmounts && !twoReleases) continue;
    clauses.push(left);
    shared = "";
    start = next;
  }
  clauses.push(shared + sentence.slice(start));
  return clauses;
}

// A separate "Except ..." fragment still limits the preceding assertion.
// Do not manufacture a second, unrestricted passage by splitting it off.
export function evidenceClauses(excerpt: string) {
  // Keep the terminal mark until questions have been removed. Splitting
  // at a conjunction first can turn part of a question into a fact.
  const statements = normalizeClaimText(excerpt)
    // Window boundaries can hide an earlier negation or a later restriction.
    // Keep other complete sentences, never the clipped fragment itself.
    .replace(/\.{3}/gu, "…")
    .replace(/[.;\n]+\s*(?:[-•>]\s*)?(?=except\b)/giu, " ")
    .replace(/[.;\n]+\s*(?:exceptions?|exclusions?)\s*:\s*/giu, " except ")
    .replace(/(?:[,.;\n]\s*|\s+but\s+)(?:but\s+)?([^.!?;\n,]{1,100}?)\s+(?:is|are|was|were|remains?)\s+(?:explicitly )?excluded\b/giu, " except $1")
    .split(/(?<=[?؟])|(?<=\.)(?!\d)|(?<=!)(?!=)/u)
    .filter(value => !value.includes("…") && !/[?؟]\s*$/u.test(value) &&
      !/^\s*(?:[-*>]\s*)?(?:question\s*:|(?:does|do|did|is|are|was|were|can|could|should|would|has|have|will|might)\s+\S)/iu.test(value));
  return statements.flatMap(pieces).flatMap(independentClaims).flatMap(included => {
    if (/\bexcept\b/iu.test(included)) return [included];
    // "Approved for 20 seats, 40 seats are pending" has two subjects.
    // "CSV and PDF are approved" has only one shared predicate.
    const divider = /(?:,\s+|\s+and\s+)(?=(?:[\p{L}\d.,-]+\s+){1,6}(?:is|are|was|were|remains?)\s+(?:not\s+)?(?:approved|rejected|accepted|pending|proposed|denied|excluded|requested)\b)/iu.exec(included);
    if (divider && /\b(?:approved|accepted|pending|rejected|denied|proposed|requested)\b/i.test(included.slice(0, divider.index))) {
      return [included.slice(0, divider.index), included.slice(divider.index + divider[0].length)];
    }
    return [included];
  }).map(sentence => sentence.trim()).filter(Boolean);
}

// Two distinct, explicitly named output formats have disjoint scope. This
// permits a status report about the included format alone, never a report
// about a region, cohort, arbitrary acronym or all outputs.
export function specificFormatDecision(sentence: string) {
  const format = /^(?:csv|tsv|xlsx?|pdf|docx?|json|xml|markdown|html)$/iu;
  const match = /^((\p{L}+) (?:export|import|download|upload) (?:is |was )?approved) except (\p{L}+)$/iu.exec(sentence.trim());
  return match && format.test(match[2]) && format.test(match[3]) && match[2].toLowerCase() !== match[3].toLowerCase()
    ? match[1] : sentence;
}

function exceptionObject(text: string) {
  const normalized = normalizeClaimText(text).toLowerCase().replace(/\s+/gu, " ").trim();
  return normalized.match(/\bexcept\b.*$/u)?.[0].replace(/[.!]+$/u, "")
    .replace(/\s+(?:is|are|was|were) (?:approved|accepted)$/u, "").trim() ?? "";
}

const stamps = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?(?![\d:T])/gi;

// Keep each comparator on the side of the value where it occurred. A
// numerical bound is a distinct assertion even with only one operand.
// Preserve the original wording when equivalence cannot be established.
const beforeAmount = /(?:!=|[<>=]{1,2}|[≠≤≥≲≳≦≧≈≉≃~]|\b(?:(?:no |not )?(?:greater|more|higher|less|fewer|lower) than(?: or equal to)?|at (?:most|least)|up to|over|under|above|below|(?:maximum|minimum|max|min|ceiling|floor|cap|limit|quota)(?: of| is)?|(?:capped|limited|restricted|constrained|bounded) (?:at|to|by)|between|roughly|approximately|about))[\s(\[{]*$/iu;
const afterAmount = /^[\s)\]},]*(?:!=|[<>=]{1,2}|[≠≤≥≲≳≦≧≈≉≃]|(?:at (?:most|least)|maximum|minimum|max|min|(?:or|and) (?:more|fewer|greater|higher|lower|less|above|below))\b)/iu;
function boundKey(before: string, after: string) {
  const key = (s?: string) => s?.toLowerCase().replace(/[\s()[\]{},]/gu, "") ?? "";
  return key(before.match(beforeAmount)?.[0]) + "#" + key(after.match(afterAmount)?.[0]);
}

// Retain rates and limits even if the qualifier is separated from
// the number by a non-standard unit. "Daily" and "per day" are the
// same rate. A bare amount cannot establish one, or vice versa.
const rateUnit: Record<string, string> = {
  daily: "day", hourly: "hour", weekly: "week", monthly: "month",
  yearly: "year", annual: "year", annually: "year"
};
function measureContext(s: string) {
  const lower = s.toLowerCase();
  const rates = Array.from(lower.matchAll(/\b(?:daily|hourly|weekly|monthly|yearly|annual|annually)\b|(?:\b(?:per|each|every)\s+|[/⁄∕÷⧸]\s*)((?:(?:working|business|calendar)\s+)?\p{L}[\p{L}\p{Pd}]*)|\ban?\s+((?:(?:working|business|calendar)\s+)?(?:millisecond|second|minute|hour|day|week|fortnight|month|quarter|year))\b/gu),
    m => m[1] || m[2] ? unit((m[1] ?? m[2]).replace(/\s+/gu, " ")) : rateUnit[m[0]]);
  const limits = Array.from(lower.matchAll(/\b(?:at most|at least|maximum|minimum|max|min|ceiling|floor|cap|limit|quota|capped|limited|restricted|constrained|bounded|or fewer|or more|or less|or greater)\b/gu), m => m[0]);
  return JSON.stringify([rates, limits]);
}

// Ending a deployment is an event. It cannot be inferred from a
// decision to end it, or from a refusal to do so.
function eventStatus(text: string) {
  const statuses = text.toLowerCase().replace(/\bcancelled\b/gu, "canceled")
    .match(/\b(?:canceled|disabled|suspended|abandoned|postponed|deferred|revoked|withdrawn|reverted|rolled back)\b/gu);
  if (!statuses) return null;
  return JSON.stringify([statuses, /\b(?:not|never|no|without|cannot)\b/iu.test(text), pendingClaim.test(text), qualifiedClaim(text)]);
}

// A refusal implies non-approval. Non-approval alone does not establish
// a refusal, and a negated refusal is evidence of neither conclusion.
const refusal = /\b(?:reject(?:ed|s)|deni(?:ed|es)|declin(?:ed|es)|refus(?:ed|es)|revok(?:ed|es)|(?:not|never) (?:reject|deny|decline|refuse|revoke))\b/iu;
function refusalMeaning(text: string) {
  if (!refusal.test(text)) return null;
  const negated = /\b(?:not|never|no|neither|without|cannot)\b/iu.test(text);
  const qualified = qualifiedClaim(text) || pendingClaim.test(text.replace(/\brequested\b/giu, "request"));
  return negated || qualified ? normalizeClaimText(text).replace(/[.!?]+$/gu, "").trim().toLowerCase() : "refused";
}

// A clause-wide negative flag cannot tell "deployed without downtime"
// from "not deployed", or a suspension from a refusal. Retain the whole
// assertion unless the only negative is a direct denial of approval.
function negationScope(text: string, numbers: number, dates: number) {
  if (!negativeClaim.test(text)) return null;
  const denial = /\bnot (?:yet )?(?:been )?(?:approve[ds]?|accept(?:ed|s)?|authori[sz]e[ds]?|sign(?:ed)? off)\b/iu;
  const rest = text.replace(denial.test(text) ? denial : refusal, " ");
  if (!negativeClaim.test(rest) && approvalState(rest) === "none" && releaseState(rest) === "none" &&
      !qualifiedClaim(text) && !/\b(?:only|after)\b/iu.test(text) &&
      !pendingClaim.test(text.replace(/\brequested\b/giu, "request"))) {
    // A direct denial can be reworded, but it cannot lose the object,
    // deployment environment, quantity or date that bounded the decision.
    // "X requested 40 seats" can support "the request for 40 seats".
    // The ordinary subject check still requires any named requester to match.
    const scope = numbers === 1 ? rest.replace(/^\s*[\p{L}\p{N}-]+ requested (?=[\p{Sc}\d])/iu, "request for ") : rest;
    return JSON.stringify(["denial", topicWords(scope.replace(/\bhad\b/giu, "")), numbers, dates]);
  }
  return passageText(text).replace(/\bcancelled\b/gu, "canceled");
}

export function claimFacts(text: string) {
  const s = normalizeClaimText(text);
  const dates = Array.from(s.matchAll(stamps), m => m[0]);
  const numbers: string[] = [];
  const words = s.replace(stamps, " ").replace(quantities, (token: string, prefix: string, number: string,
    scale = "", suffix = "", compact = "", trailingSign = "", offset: number, input: string) => {
    const amount = amountKey(number);
    const sign = prefix.replace(/[^+±-]/g, "");
    const currency = prefix.replace(/[+±\-\s]/g, "").toLowerCase();
    const measure = unit(suffix);
    const code = monetaryUnit.test(measure) && !currency;
    const bound = boundKey(input.slice(0, offset), input.slice(offset + token.length));
    numbers.push([sign + amount + trailingSign, code ? measure : currency, scale.toLowerCase().replace(/^k$/, "thousand"),
      compact ? "literal:" + compact : code ? "" : measure, bound].join("|"));
    return " ";
  }).replace(/(?<![\p{L}\p{N}_])[+-]?[$£€¥]?\d+(?:[.,]\d+)*[\p{L}\p{N}_]*/gu, token => {
    // Unknown compact units and unusual groupings still need exact textual
    // evidence. They must not disappear merely because parsing failed.
    numbers.push("literal|" + token);
    return " ";
  });
  // When several amounts survive within a single clause, retain their
  // grammatical roles as well as their order. Require the full relation
  // rather than guessing at which endpoint or operand was asserted.
  const frame = numbers.length > 1 || dates.length > 1
    ? s.replace(stamps, " #date ").replace(quantities, " #amount ")
      .toLowerCase().replace(/[⁄∕÷⧸]/gu, "/").replace(/[∶]/gu, ":")
      .replace(/\s+/gu, " ").trim().replace(/[.!?]+$/u, "").trim()
    : null;
  const dateRoles = Array.from(s.matchAll(stamps), m => {
    const prefix = s.slice(0, m.index);
    return prefix.match(/\b(?:by|after|before|on or before|on or after|until|since|starting|ending|through|prior to|no later than|no earlier than)\s*$/iu)?.[0].toLowerCase().trim() ?? "";
  });
  return { dates, numbers, words, frame, dateRoles, exception: exceptionObject(s), refusal: refusalMeaning(s),
    negationScope: negationScope(s, numbers.length, dates.length), status: eventStatus(s), measure: numbers.length ? measureContext(s) : null };
}

export function matchesClaimFacts(claim: ReturnType<typeof claimFacts>, basis: ReturnType<typeof claimFacts>, observed?: string | null) {
  // A possibility, a requirement, a pending request and an observed count
  // are distinct assertions, even when they share the same subject and value.
  // A citation's observation date comes only from its metadata and
  // cannot be substituted for an event date appearing in the body.
  if (observed) {
    return claim.numbers.length === 0 && claim.dates.length === 1 &&
      (claim.dates[0] === observed || (claim.dates[0].length === 10 && observed.startsWith(claim.dates[0] + "T")));
  }
  if (claim.negationScope !== basis.negationScope) return false;
  if (claim.exception !== basis.exception || claim.exception === "except") return false;
  if (pendingClaim.test(claim.words) && negativeClaim.test(claim.words) !== negativeClaim.test(basis.words)) return false;
  if (claim.refusal && claim.refusal !== basis.refusal) return false;
  if (basis.refusal && basis.refusal !== "refused" && claim.refusal !== basis.refusal) return false;
  if ((claim.status || claim.numbers.length || claim.dates.length) && claim.status !== basis.status) return false;
  if (claim.numbers.length && claim.measure !== basis.measure) return false;
  if (claim.dates.length && claim.dateRoles.some((role, i) => role !== basis.dateRoles[i])) return false;
  if (claim.numbers.length || claim.dates.length) {
    if ([negativeClaim, modality, requirement].some(
      qualifier => qualifier.test(claim.words) !== qualifier.test(basis.words))) return false;
    // The same denial can be expressed as "requested X and was denied"
    // or "the request for X was denied".
    const pending = (s: string) => pendingClaim.test(negativeClaim.test(s) ? s.replace(/\brequest\b/gi, "requested") : s);
    if (pending(claim.words) !== pending(basis.words)) return false;
  }
  if ((claim.numbers.length || claim.dates.length) && (claim.frame !== null || basis.frame !== null)) {
    return claim.frame === basis.frame && claim.numbers.length === basis.numbers.length &&
      claim.numbers.every((n, i) => n === basis.numbers[i]) && claim.dates.length === basis.dates.length &&
      claim.dates.every((d, i) => d === basis.dates[i]);
  }
  return claim.numbers.every(n => basis.numbers.includes(n)) && claim.dates.every(date =>
    basis.dates.some(d => d === date || (date.length === 10 && d.startsWith(date + "T"))));
}

export const pendingClaim = /\b(?:pending|proposed|planned|awaiting|unverified|requested|conditional|subject to|under review)\b/i;
const modality = /\b(?:if|unless|when|can|could|might|may(?!\s+\d)|would|should|will|expected|before|whether|until|assuming|potentially|possibly|estimated|forecast)\b/i;
const requirement = /\b(?:needs?|require[ds]?|must)\b/i;
const qualifiedClaim = (s: string) => modality.test(s) || requirement.test(s);
export const negativeClaim = /\b(?:not|never|no|neither|without|cannot|excluded|excludes|reject(?:ed|s)|deni(?:ed|es)|declin(?:ed|es)|withdrawn|revok(?:ed|es)|refus(?:ed|es)|cancell?ed|disabled|suspended|abandoned|postponed|deferred|reverted|rolled back)\b/i;
export const blocksAffirmation = (s: string) => negativeClaim.test(s) || pendingClaim.test(s) || qualifiedClaim(s);

export const hasRecordAuthority = (text: string) =>
  /\b(?:orchestra|product brain|system of record)\b/iu
    .test(normalizeClaimText(text).replace(/[^\p{L}\p{N}]+/gu, " "));

const decisionNoun = /\b(?:approvals?|acceptance|authori[sz]ation|clearance|permission|consent|sign off|green light|go ahead)\b/i;
const decisionVerb = /\b(?:approv(?:ed|es)|accept(?:ed|s)|authori[sz](?:ed|es)|sign(?:ed|s) off|greenlit|greenlights|clear(?:ed|s)(?= (?:\p{L}+ ){0,8}(?:for|to)\b)|ratifi(?:ed|es)|sanction(?:ed|s)|endors(?:ed|es))\b/iu;
// Base verbs after an auxiliary can assert a decision just as strongly
// as the simple past. An imperative in a source is not proof of approval.
const auxiliaryDecision = /\b(?:did|do|does|can|could|may|might|would|will|must|should|not|never) (?:\p{L}+ ){0,4}(?:approve|accept|authori[sz]e|sign off|greenlight|clear|ratify|permit|sanction|endorse)\b/iu;
const decisionOutcome = /\b(?:has|have|had|receives?|received|obtains?|obtained|gets?|got|secures?|secured|gave|gives|gains?|gained|records?|recorded|grants?|granted|confirms?|confirmed|documents?|documented|verifies|verified|establishes|established) (?:\p{L}+ ){0,4}(?:approvals?|acceptance|authori[sz]ation|clearance|permission|consent|sign off|green light|go ahead)\b/iu;

// Use the same decision vocabulary for research fields and chat before
// any content can be streamed. The caller still checks source authority.
export function assertsApproval(text: string) {
  const affirmative = normalizeClaimText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\b(?:not|never|isn t|wasn t|hasn t|haven t) (?:yet )?(?:been )?(?:approve[ds]?|accept(?:ed|s)?|authori[sz]e[ds]?|sign(?:ed|s)? off|greenlit|greenlight|cleared|permitted|ratified|sanctioned|endorsed|(?:receive|obtain|get|secure) (?:\p{L}+ ){0,3}(?:approval|acceptance|authori[sz]ation))\b/gu, "")
    .replace(/\b(?:approval|acceptance) (?:is |was |has been )?(?:not |still )?(?:pending|unverified|unknown|required|requested|missing|denied|rejected|refused|revoked|not established|not verified|not granted)\b/g, "")
    .replace(/\b(?:cannot verify|no|without|awaiting|seeking|seek|request|need|needs|requires?|pending) (?:recorded )?(?:approval|acceptance)\b/g, "");
  // A system attribution can put the decision noun before or after
  // the subject, with intervening words. Do not rely on verb adjacency.
  // A rule saying which sign-in methods a document permits is not
  // a recorded decision. Authority or an explicit grant makes it one.
  return (hasRecordAuthority(affirmative) &&
    (decisionNoun.test(affirmative) || /\b(?:cleared|clears|permitted|permits)\b/u.test(affirmative))) ||
    decisionVerb.test(affirmative) || auxiliaryDecision.test(affirmative) || decisionOutcome.test(affirmative) ||
    /\b(?:approval|acceptance|authori[sz]ation) (?:is|was|has|for|of|covers|includes|applies to|granted|established|recorded|confirmed|documented|verified|secured)\b/.test(affirmative);
}

type State = "negative" | "conditional" | "positive" | "none";
function state(text: string, claim: "approval" | "release"): State {
  const s = text.replace(/\s+/gu, " ");
  if (!(claim === "approval"
    ? assertsApproval(s) || decisionVerb.test(s) || auxiliaryDecision.test(s) ||
      (decisionNoun.test(s) && blocksAffirmation(s)) ||
      refusal.test(s)
    : /\b(?:shipped|deployed|released|rolled out|went live|gone live|launched|(?:is|are|was|were|not|now|already|been|currently) (?:now |yet |currently )?live|in production|(?:not|never|cannot|could|might|will|would|may) (?:yet )?(?:ship|deploy|release|roll out|go live|launch))\b/i.test(s))) return "none";
  if (negativeClaim.test(s)) return "negative";
  if (pendingClaim.test(s) || qualifiedClaim(s)) return "conditional";
  return "positive";
}

export const approvalState = (text: string) => state(text, "approval");
export const speculativeApproval = (text: string) =>
  /\b(?:can|could|may|might|would|should|will)\b/iu.test(text) &&
  approvalState(text) === "conditional" && assertsApproval(text);
export const releaseState = (text: string) => state(text, "release");

// An accepted proposal can approve the act of disabling a feature.
// Preserve that action when comparing a gerund or noun to the imperative.
export const normalizeDecisionActions = (value: string) => value
  .replace(/\bcancelled\b/giu, "canceled")
  .replace(/\b(?:cancell?ing|cancell?ation)\b/giu, "cancel")
  .replace(/\b(?:disabling|disablement)\b/giu, "disable")
  .replace(/\b(?:removing|removal)\b/giu, "remove")
  .replace(/\b(?:restricting|restriction)\b/giu, "restrict")
  .replace(/\b(?:suspending|suspension)\b/giu, "suspend")
  .replace(/\b(?:deferring|deferral)\b/giu, "defer")
  .replace(/\b(?:postponing|postponement)\b/giu, "postpone");

// Units, action verbs and boilerplate are not subjects. Never let the
// shared word "seats" link an approval for one scope to another.
const topicWords = (s: string) => normalizeDecisionActions(normalizeClaimText(s))
  .replace(/^\s*(?:tell|inform|notify|remind)\s+[^.?!]{1,60}?\s+that\s+/iu, "")
  .replace(stamps, " ").replace(quantities, " ").match(/\p{L}[\p{L}\p{N}]*/gu)
  // Keep two-letter scope codes such as IN even when the same letters
  // in lowercase are a common preposition.
  ?.filter(w => /^\p{Lu}{2}$/u.test(w) || !/^(?:a|an|in|to|as|on|at|of|is|it|be|or|by|we|do|does|did|approve|accept|authori[sz]e|sign|cleared|clears|clearance|permitted|permits|ratified|ratifies|sanctioned|sanctions|endorsed|endorses|the|and|has|have|been|yet|still|this|that|its|are|also|was|were|can|not|for|from|with|after|only|approval|approves|approved|accepts|accepted|recorded|released|acceptance|authori[sz](?:ed|es)|records|verifies|verified|confirms|confirmed|documents|documented|establishes|established|grants|granted|signs|signed|off|greenlit|greenlights|receives|received|secures|secured|gains|gained|gives|gave|rejects|denies|declined|declines|refused|refuses|revokes|revoked|orchestra|system|record|brain|being|into|according|about|under|against|through|during|than|that|rolled|out|shipped|deployed|rejected|denied|earlier|request|requested|says|report|reported|current|source|document|decision|project|now|live)$/iu.test(w))
  .map(word => word.toLowerCase().replace(/^daily$/, "day").replace(/^(?:expiry|expires?)$/, "expiration")) ?? [];

// For implicit approval the accepted action itself is the evidence.
// Every substantive word must survive in order, even if the action is
// unfamiliar. An explicit decision can have a reporting subject but
// cannot shed a restriction or acquire a different action from its title.
export function matchesDecisionScope(claim: string, basis: string, implicit: boolean, title?: string) {
  if (exceptionObject(claim) !== exceptionObject(basis)) return false;
  // A leading meeting locator and the subject of "recorded approval
  // for" identify the report, not an additional approved action.
  const action = implicit ? basis : basis
    .replace(/^\s*at (?:the )?(?:[\p{L}]+ ){0,3}(?:meeting|review|hearing|session),\s*/iu, "")
    .replace(/^\s*\p{Lu}[\p{L}\p{M}-]*\s+(?=recorded approval (?:of|for)\s)/u, "");
  const body = topicWords(action);
  const direction = (value: string) => normalizeDecisionActions(normalizeClaimText(value)).toLowerCase()
    .match(/\b(?:cancel|disable|remove|restrict|suspend|defer|postpone|withdraw|deprecate|retire|stop|abort|block|ban|prevent|delay|pause|reverse|roll back|rollback|archive|reject|deny)\b/gu) ?? [];
  if (direction(claim).join(" ") !== direction(basis).join(" ")) return false;
  const a = claimFacts(claim), b = claimFacts(basis);
  if (a.numbers.length !== b.numbers.length || a.dates.length !== b.dates.length) return false;
  if (title) {
    // An authenticated record can certify its exact title. This exception
    // is limited to a status report about that record, with no new action,
    // amount, date or other assertion inferred from the title.
    const label = (s: string) => normalizeClaimText(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const name = label(claim).replace(/^recorded (?:approval|acceptance) (?:(?:is|was|has been) (?:verified|confirmed|documented|established) )?(?:of|for) (?:the )?/u, "");
    const aboutRecord = !implicit && name !== label(claim) && name === label(title).replace(/^the /u, "");
    // A descriptive label for a limit may name the metric while the body
    // spells out its extent. Never strip an unrecognised action or status
    // modifier from a decision simply because its title is shorter.
    const metricLabel = /\b(?:ceiling|cap|limit|quota|threshold|allowance)$/iu.test(name);
    const metricStatement = /^(?:(?:release|usage|project) )?(?:approval|acceptance) covers (?:(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)[ -]){1,5}(?:(?:production|staging|pilot|internal|external) )?([a-z]+)[.!]?$/iu.exec(action.trim());
    if (aboutRecord && metricLabel && metricStatement &&
        topicWords(title).some(term => unit(term) === unit(metricStatement[1]))) return true;
    const subject = topicWords(title).filter(term => !/^(?:scope|proposal|change|decision|request)$/u.test(term));
    if (!subject.every(term => body.includes(term))) return false;
  }
  const restrictions = (value: string) => value.toLowerCase()
    .match(/\b(?:pilot|staging|sandbox|test|production|internal|external|temporary|temporarily|limited|only)\b/gu) ?? [];
  if (restrictions(claim).join(" ") !== restrictions(basis).join(" ")) return false;
  // Explicit approval changes the reporting frame, not the decision.
  // A subset can drop an arbitrary predicate, including an unknown verb.
  return body.length > 0 && body.join(" ") === topicWords(claim).join(" ");
}

// Implementation and responsibility statements need evidence even
// without a number or decision. Keep punctuation within product names.
// Requiring the complete clause prevents an unrelated title or a correct
// subject with a substituted object from being treated as support.
export function concreteRelation(text: string): string | null {
  const value = normalizeClaimText(text).trim().replace(/[.!?]+$/u, "").trim()
    .replace(/\s+/gu, " ").toLowerCase();
  // Preserve the ordered roles. Compare a quantity's unit and value
  // separately via matchesClaimFacts so spelling differences remain safe.
  const ownership = /\b(?:owns|owned by|co-owns|leads|led by|managed by|reports? to|assigned to|responsible for|accountable for|in charge of|(?:owner|assignee|lead|manager) (?:of|for|is|was)|(?:is|was) (?:the )?(?:owner|assignee|lead|manager))\b|\b(?:owner|lead|assignee)\s*:/iu;
  const transfer = /\b(?:transfers?|transferred|assigns?|assigned|delegates?|delegated|allocates?|allocated|grants?|granted|sends?|sent)\b.+\b(?:to|from)\s+\S/iu;
  // A denial with a named object (including "by X" in passive
  // voice) cannot swap the two parties. An objectless final denial
  // still admits "requested X and was denied" / "request for X was denied".
  const denial = refusal.exec(value);
  const object = denial ? value.slice(denial.index + denial[0].length).trim() : "";
  if (denial && /[\p{L}\p{N}]/u.test(value.slice(0, denial.index)) && /[\p{L}\p{N}]/u.test(object) &&
      !/^for\s+(?=[\p{Sc}\d])/u.test(object)) {
    // Match the parties independently of the reporting verb. The fact
    // check still distinguishes negation, uncertainty and revocation.
    return value.replace(refusal, "#refusal").replace(quantities, " #amount ").replace(/\s+/gu, " ").trim();
  }
  const conditional = approvalState(value) === "conditional" && assertsApproval(value);
  if (ownership.test(value) || transfer.test(value) || conditional) {
    return value.replace(quantities, " #amount ").replace(/\s+/gu, " ").trim();
  }
  return /[\p{L}\p{N}]\s+(?:uses?|runs? on|depends? on|(?:is|are) (?:built|hosted|based) on|relies on|integrates? with|stores? data in)\s+(?!of\b)\S/iu.test(value)
    ? value : null;
}

// A short list of presentation-only utterances can stand without a fact.
// Do not infer neutrality from a missing verb in a dictionary, a heading
// style, or the absence of numbers. Unknown predicates are still claims.
export function presentationOnly(text: string) {
  const value = normalizeClaimText(text).trim().replace(/^#{1,6}\s+/u, "").replace(/[:.!]$/u, "").trim();
  return !/[\p{L}\p{N}]/u.test(value) ||
    /^(?:(?:the )?(?:selected |cited |retrieved )?(?:document )?(?:sources|references|excerpts|evidence)(?: are)?|background(?: notes)?|summary|findings|limitations|next steps|answer|status)$/iu.test(value);
}

export function scopedAbstention(text: string) {
  const value = normalizeClaimText(text).trim().replace(/[.]$/u, "");
  return /^(?:I cannot verify recorded approval from the retrieved evidence|I (?:cannot|can not) (?:verify|establish|confirm) (?:that|this|it) (?:from|in) (?:these|the retrieved|the supplied) (?:excerpts|evidence)|(?:whether [\p{L}\p{N} -]{1,100}|(?:[\p{L}-]+ ){0,2}[\p{L}-]+) (?:is|are) not established by (?:these|the supplied) excerpts)$/iu.test(value)
    && !assertsApproval(value);
}

// Keep predicate, arguments, qualifiers and polarity in order. Apart from
// presentation and a role/value ledger, do not guess which words are safe
// to discard. Unrecognised paraphrases fall back to attributed excerpts.
export function assertionText(text: string) {
  return normalizeClaimText(text).trim().replace(/^(?:[-•>]\s+)+(?=[\p{L}"“'])/u, "")
    .replace(/^,\s*(?:and|but|whereas|while|although)\s+/iu, "")
    .replace(/[.!]+$/u, "").trim().replace(/^["“']|["”']$/gu, "")
    .replace(/[.!]+$/u, "").trim().replace(/\s+/gu, " ");
}

const passageText = (text: string) => assertionText(text).toLowerCase().replace(/\bcan not\b/gu, "cannot");

export function matchesPassage(claim: string, sentence: string) {
  const value = passageText(claim), body = passageText(sentence);
  if (!value || !body || !/[\p{L}\p{N}]/u.test(value)) return false;
  if (value === body) return true;
  const role = /^((?:[\p{L}-]+ ){0,4}(?:owner|lead|manager|assignee|contact)):\s*([\p{L}'-]+(?: [\p{L}'-]+){0,3})$/u.exec(body);
  return Boolean(role && (value === role[2] + " is " + role[1] || value === role[2] + " is the " + role[1]));
}

// A matching amount or date cannot license swapping the payer and payee.
// Units, signs, rates and exact values are compared by matchesClaimFacts.
export function matchesValueFrame(claim: string, sentence: string) {
  const frame = (text: string) => passageText(text.replace(stamps, " #date ").replace(quantities, " #amount "))
    .replace(/^there (?:are|is) (?=#amount)/u, "")
    .replace(/\b(?:a|an|the) /gu, "")
    .replace(/\bexpiry is\b|\bexpires? in\b/gu, "expiration")
    .replace(/\b(?:written|documented) (?=(?:limit|cap|ceiling|quota)\b)/gu, "")
    .replace(/\b(?:daily|hourly|weekly|monthly|yearly|annual|annually) |\s+per (?:hour|day|week|month|year)\b/gu, "");
  return frame(claim) === frame(sentence);
}

// Parse the speaker before checking support. A reference to the source
// itself is unambiguous. A named attribution must identify this source.
export function passageAttribution(text: string) {
  const value = normalizeClaimText(text).trim().replace(/^(?:[-•>]\s+)+/u, "");
  return value.match(/^(?:the )?(.+?)\s+(?:describes|states|says|reports|claims|labels|calls|lists|marks|specifies|notes|documents)\s+(?:that\s+)?(.+)$/iu)
    ?? value.match(/^according to (?:the )?([^,]+),\s*(.+)$/iu)
    ?? value.match(/^(?:the )?(source|excerpt|document)\s*:\s*(.+)$/iu);
}

export function matchesAttribution(name: string, title?: string) {
  const label = passageText(name);
  return /^(?:source|excerpt|document)$/u.test(label) ||
    Boolean(title && label === passageText(title).replace(/^the /u, ""));
}

// An evidence-only reminder can restate the policy in a cited excerpt.
// Bind both the named channel and the complete review condition. Neither
// the presence of a review verb nor the name of a channel implies a grant.
function reviewPolicy(clause: string) {
  const match = /^\s*((?:[\p{L}\p{N}-]+ ){1,3}?)(?:(?:remains|is) (?:communication )?evidence(?: only)?|approval is evidence only) (until (?:a|the) (?:manager|reviewer|owner) (?:accepts|approves) the (?:LiveDoc )?review item)\s*$/iu.exec(clause);
  if (!match) return null;
  const channel = match[1].trim();
  if (!/^(?:\p{Lu}[\p{L}\p{N}-]*)(?: \p{Lu}[\p{L}\p{N}-]*){0,2}$/u.test(channel)) return null;
  return channel + " " + match[2].toLowerCase();
}

function citesReviewPolicy(policy: string, sources: ClaimSource[]) {
  return sources.some(source => !["rejected", "assistant_suggestion"].includes(source.truthStatus) &&
    normalizeClaimText(source.excerpt).split(/(?<=[.!?؟])\s+|\n/u).some(part => {
      const sentence = part.trim().replace(/[.!]$/u, "");
      return reviewPolicy(sentence) === policy && evidenceClauses(sentence).length === 1;
    }));
}

function supported(clause: string, sources: ClaimSource[], comparison?: ComparisonChecks, allowAttribution = true): boolean {
  clause = assertionText(clause);
  if (presentationOnly(clause) || scopedAbstention(clause)) return true;
  const policy = reviewPolicy(clause);
  if (policy) return citesReviewPolicy(policy, sources);
  const claim = claimFacts(clause);
  const approval = state(clause, "approval"), release = state(clause, "release");
  // A time or requirement qualifier elsewhere in the statement cannot
  // exempt an explicit system decision from checking its authority.
  const attributed = hasRecordAuthority(clause);
  const speculative = speculativeApproval(clause);
  const needsDecision = approval === "positive" || (attributed && assertsApproval(clause) && !speculative);
  const recorded = /\b(?:recorded approval|accepted decision)\b/iu;
  const needsRelease = release === "positive";
  const pending = /\b(?:pending|awaiting)\b/i.test(clause) && /\b(?:approval|review|decision|acceptance)\b/i.test(clause);
  const relation = concreteRelation(clause);
  const material = relation || pending || speculative || needsDecision || release !== "none" || approval !== "none"
    || claim.status !== null || claim.dates.length > 0 || claim.numbers.length > 0;
  if (!sources.length) return false;
  const attribution = allowAttribution && passageAttribution(clause);
  const terms = topicWords(clause);
  return sources.some(source => {
    if (attribution && !hasRecordAuthority(attribution[1]) && matchesAttribution(attribution[1], source.title)) {
      const statement = attribution[2].replace(/^["“']|["”']$/gu, "");
      return !presentationOnly(statement) && !scopedAbstention(statement) && supported(statement, [source], undefined, false);
    }
    if (approval === "conditional" && (source.truthStatus === "rejected" ||
        (attributed && assertsApproval(clause)))) return false;
    if ((needsDecision || needsRelease) && ["rejected","pending","assistant_suggestion"].includes(source.truthStatus)) return false;
    if (needsDecision && attributed &&
      !(source.sourceType === "change_proposal" && source.truthStatus === "accepted")) return false;
    const acceptedProposal = source.truthStatus === "accepted" && source.sourceType === "change_proposal";
    // The V1 adapter appends a status footer. Only the authenticated proposal
    // status provides authority. Its rendered label is not a second assertion.
    let excerpt = source.excerpt;
    if (acceptedProposal && source.approvedBody !== undefined) {
      if (!source.approvedBody?.trim() || !excerpt.includes(source.approvedBody)) return false;
      excerpt = source.approvedBody;
    } else if (acceptedProposal && /(?:^|\s)Status: accepted\s*$/u.test(excerpt)) {
      excerpt = excerpt.replace(/(?:^|\s)Status: accepted\s*$/u, "");
      // The full V1 projection also includes a title above its summary.
      // An earlier amount in a title is not the approved body.
      if (needsDecision && excerpt.includes("\n")) excerpt = excerpt.slice(excerpt.indexOf("\n") + 1);
    } else if (acceptedProposal && needsDecision && /[\n…]|\.\.\./u.test(excerpt)) {
      // A partial projection has no reliable title/body boundary.
      return false;
    }
    const clauses = evidenceClauses(excerpt);
    if (!material && comparison?.attributed(clause, source)) return true;
    const implicitDecision = needsDecision && acceptedProposal
      && !clauses.some(part => state(part, "approval") !== "none" || pendingClaim.test(part));
    return clauses.some(part => {
      if (!material) return matchesPassage(clause, part);
      const sentence = needsDecision && !claim.exception ? specificFormatDecision(part) : part;
      if (relation && concreteRelation(sentence) !== relation) return false;
      const basis = claimFacts(sentence);
      // Observation time describes the evidence. It is never the date a
      // decision was made, a feature shipped, or a deadline fell.
      const observation = claim.dates.length === 1 && !claim.numbers.length &&
        /^\s*(?:(?:(?:the|this) )?(?:document|source|report|record|excerpt|evidence|item) (?:was |is )?)?observed (?:on|at)\s*$/iu.test(claim.words);
      if (observation && !source.observedAt) return false;
      const observed = observation ? source.observedAt : null;
      if (!matchesClaimFacts(claim, basis, observed)) return false;
      if (!observed && (claim.numbers.length || claim.dates.length) && !relation &&
          approval === "none" && release === "none" && !matchesValueFrame(clause, sentence)) return false;
      if (approval === "conditional" && approvalState(sentence) !== "conditional") return false;
      if (speculative && !speculativeApproval(sentence)) return false;
      if (pending && !pendingClaim.test(sentence) && source.truthStatus !== "pending") return false;
      if (needsDecision && (blocksAffirmation(sentence) || (!implicitDecision && state(sentence, "approval") !== "positive"))) return false;
      if (needsDecision && !matchesDecisionScope(clause, sentence, implicitDecision)) return false;
      // A document can quote a recorded approval by an outside party.
      // Require that wording in the same clause unless the authenticated
      // decision itself is present. A system attribution still requires it.
      if (needsDecision && !acceptedProposal && recorded.test(clause) && !recorded.test(sentence)) return false;
      if (release !== "none" && releaseState(sentence) !== release) return false;
      if (approval === "negative" && state(sentence,"approval") !== "negative") return false;
      if (claim.status || claim.numbers.length || (claim.dates.length && !observed) || pending || speculative ||
          needsDecision || release !== "none" || approval !== "none") {
        const basisTerms = new Set(topicWords(sentence));
        if (!terms.every(t => basisTerms.has(t))) return false;
      }
      return true;
    });
  });
}

// An inline citation cannot reset the subject before a quantity or
// decision. Only a new sentence or a visibly separate coordinated clause
// can begin another assertion. Consecutive markers form one group.
export function citationBoundary(before: string, after: string) {
  if (/[.!?;]\s*$/u.test(before) || /^\s*(?:[!?;]|\.(?!\d))/iu.test(after)) return true;
  if (!/^\s*(?:\n|,\s*(?:and|but|whereas|while|although)\b)/iu.test(after)) return false;
  return /\d/u.test(before) || pendingClaim.test(before) || approvalState(before) !== "none" || releaseState(before) !== "none";
}

// Evidence markers apply to preceding text within this paragraph. A trailing
// material claim cannot inherit the previous sentence's marker.
export function checkCitedClaims(answer: string, sources: ClaimSource[], comparison?: ComparisonChecks): "marker" | "claim" | null {
  return validateCitations(answer, sources, comparison);
}

/** Only indexes attached to a supported assertion qualify. A detached
 * marker or later verification failure invalidates the whole set. */
export function supportedCitationIndexes(answer: string, sources: ClaimSource[], comparison?: ComparisonChecks): Set<number> {
  const supported = new Set<number>();
  return validateCitations(answer, sources, comparison, supported) === null ? supported : new Set();
}

function validateCitations(answer: string, sources: ClaimSource[], comparison?: ComparisonChecks, contributors?: Set<number>): "marker" | "claim" | null {
  if (/\[E0|\[E\d+\]\s*\(|\\\[E\d/i.test(answer) ||
      /\[\s*E(?:\s*[+\-.,#\d]|\s*\])/i.test(answer.replace(marker,"").normalize("NFKC")) ||
      Array.from(answer.matchAll(marker)).some(match => Number(match[1]) > sources.length)) return "marker";
  let seen = false;
  for (const paragraph of answer.split(/\n\s*\n/)) {
    let cursor = 0, previous = "";
    const referenced = new Set<ClaimSource>();
    if (comparison) {
      if (comparison.heading(paragraph)) continue;
      const first = paragraph.split(/[.!?;\n]/u, 1)[0];
      const shared = comparison.shared(first);
      if (shared.size) {
        for (const index of shared) {
          referenced.add(sources[index]);
          contributors?.add(index);
        }
        cursor = first.length;
        previous = first;
        seen = true;
      }
    }
    for (const group of paragraph.matchAll(references)) {
      if (group.index < cursor) continue;
      const indexes = Array.from(group[0].matchAll(marker), m => Number(m[1]) - 1);
      const cited = indexes.map(i => sources[i]);
      const statement = paragraph.slice(cursor, group.index);
      if (!/[\p{L}\p{N}]/u.test(statement)) return "claim";
      const clauses = pieces(statement).flatMap(independentClaims);
      if (cursor && !citationBoundary(previous, statement) && clauses.some(clause => !supported(clause, []))) return "claim";
      if (!clauses.every(clause => supported(clause, cited, comparison))) return "claim";
      // Preserve joint support for multiple assertions, but do not attach
      // a bystander citation to a concrete, independently verifiable fact.
      if (cited.length > 1 || contributors) {
        const material = clauses.filter(clause => !supported(clause, []));
        if (material.length) {
          if (cited.length > 1 && !cited.every(source => material.some(clause => supported(clause, [source], comparison)))) return "claim";
          for (const index of indexes) contributors?.add(index);
        }
      }
      for (const source of cited) referenced.add(source);
      previous = statement;
      cursor = group.index + group[0].length;
      seen = true;
    }
    if (!pieces(paragraph.slice(cursor)).flatMap(independentClaims).every(clause => {
      const policy = reviewPolicy(clause);
      return policy ? citesReviewPolicy(policy, [...referenced]) : supported(clause, []);
    })) return "claim";
  }
  return seen ? null : "marker";
}

// Release closed paragraphs after verification. A material sentence is one
// event so an interrupted stream never saves a misleading partial negation.
export function checkedStream(emit: (chunk: string) => Promise<void> | void, max: number,
  valid: (block: string) => boolean) {
  let tail = "", received = "", sent = 0, blocked = false;
  let pending: string[] = [];
  return {
    async push(chunk: string) {
      if (blocked || !chunk) return;
      if (received.length + chunk.length > max) { blocked = true; return; }
      received += chunk;
      tail += chunk;
      pending.push(chunk);
      if (!chunk.includes("\n")) return;
      const end = tail.lastIndexOf("\n\n");
      if (end < 0) return;
      const complete = tail.slice(0,end+2);
      if (!/\[E\d+\]/i.test(complete)) return;
      if (!valid(complete)) { blocked = true; return; }
      tail = tail.slice(end+2);
      pending = tail ? [tail] : [];
      sent += complete.length;
      await emit(complete);
    },
    async finish(answer: string) {
      if (blocked || received.trim() !== answer.trim() || !valid(answer)) return false;
      if (sent && !answer.startsWith(received.slice(0,sent))) return false;
      if (received !== answer || !presentationOnly(tail.replace(marker,""))) {
        if (answer.length > sent) await emit(answer.slice(sent));
      } else {
        // Only neutral presentation can survive a mid-delta interruption.
        for (const part of pending) await emit(part);
      }
      return true;
    }
  };
}
