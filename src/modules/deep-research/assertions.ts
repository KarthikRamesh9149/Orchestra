import {
  approvalState, assertionText, assertsApproval, blocksAffirmation, citationBoundary, claimFacts, evidenceClauses,
  hasRecordAuthority, concreteRelation, independentClaims, matchesClaimFacts, matchesDecisionScope, normalizeDecisionActions,
  matchesAttribution, matchesPassage, matchesValueFrame, negativeClaim, normalizeClaimText, passageAttribution,
  pendingClaim, presentationOnly, releaseState, scopedAbstention, specificFormatDecision, speculativeApproval
} from "../../lib/retrieval/claim-grounding.js";

/** A narrow publication check. Markers scope to the preceding assertion.
 * Structured report fields can share the item's declared source IDs, but
 * never another field's title, attribution, or inline citation. */
export type ResearchSource = { title: string; excerpt: string; accepted: boolean };

export const numberedRefs = (value: string) => (value.match(/\b[EW]\d+\b/gi) ?? []).map(ref => ref.toUpperCase());
const markerGroups = /(?:\[\s*[EW]\d+(?:\s*[,·]\s*[EW]\d+)*\s*\][ \t]*)+/gi;
const statements = (value: string) => value.trim().split(/(?<=[.!?])\s+(?!\s*\[[EW]\d+\])|\n+|(?<=;)\s*/iu).filter(Boolean);
const normalize = (value: string) => normalizeClaimText(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const hasText = (value: string) => /[\p{L}\p{N}]/u.test(value);

// A named decision cannot approve a second object appended to its title.
// Keep identifying terms and quantities, ignoring only the reporting frame.
function sameSubject(claim: string, basis: string) {
  const terms = new Set(normalizeDecisionActions(basis).split(" "));
  return normalizeDecisionActions(claim).split(" ").filter(Boolean).every(word => terms.has(word) ||
    /^(?:a|an|the|that|this|there|yet|still|for|by|not|on|do|does|did|approve|accept|authori[sz]e|sign|cleared|clears|clearance|permitted|permits|ratified|ratifies|sanctioned|sanctions|endorsed|endorses|of|as|in|to|only|is|are|was|were|has|have|been|now|orchestra|decision|reference|record|records|recorded|approval|acceptance|approved|approves|accepted|accepts|authori[sz](?:ed|es)|verifies|verified|confirms|confirmed|documents|documented|establishes|established|grants|granted|signs|signed|off|greenlit|greenlights|receives|received|secures|secured|gains|gained|gives|gave|implement|use|review|with|and)$/.test(word));
}

// A named scope is a label for a recorded decision. Only accept a
// status report about that exact label when the same subject leads a
// simple affirmative feature statement. Do not drop an action, qualifier,
// additional subject, limit or date to manufacture a title match.
function reportsNamedScope(title: string, statement: string, evidence: string) {
  const label = normalizeClaimText(title).toLowerCase().trim();
  const name = label.match(/^(\p{L}[\p{L}\p{N}-]*(?: \p{L}[\p{L}\p{N}-]*){0,5}) scope$/u)?.[1];
  if (!name) return false;
  const a = claimFacts(statement), b = claimFacts(evidence);
  if (a.dates.length || b.dates.length || a.numbers.length !== b.numbers.length ||
      a.numbers.length > 1 || !matchesClaimFacts(a, b)) return false;
  function frame(text: string) {
    const value = normalizeClaimText(text).toLowerCase().trim().replace(/[.,]$/u, "").trim();
    if (!a.numbers.length) return value;
    const at = value.lastIndexOf(" for ");
    if (at < 0) return "";
    const amount = claimFacts(value.slice(at + 5));
    return amount.numbers.length === 1 && !amount.words.trim() ? value.slice(0, at) : "";
  }
  const report = frame(statement).replace(/^,?\s*and\s+/u, "");
  if (![label + " is approved", "approved " + label, "orchestra approves " + label,
    "orchestra records approval for " + label].includes(report)) return false;
  const body = frame(evidence);
  return body.startsWith(name + " ") &&
    /^(?:import|export|preview|sync|upload|download|search|integration|migration|report|dashboard) (?:(?:is|was|has been) )?approved$/u
      .test(body.slice(name.length + 1));
}

// A generic scope label cannot discard a second decision or restriction.
// Preserve an independently tracked quantity only when it cannot be
// mistaken for the exact quantity carried by the claim.
function completeScopeRecord(source: ResearchSource, sentence: string) {
  const raw = normalizeClaimText(source.excerpt).trim();
  const body = sentence.trim().replace(/[,.\s]+$/u, "");
  if (!body || !raw.startsWith(body)) return false;
  const rest = raw.slice(body.length).replace(/[.!]\s*$/u, "").trim();
  if (!rest) return true;
  const primary = claimFacts(body), other = claimFacts(rest);
  if (primary.numbers.length !== 1 || other.numbers.length !== 1 || other.dates.length ||
      primary.numbers[0] === other.numbers[0]) return false;
  return /^(?:(?:,?\s*(?:and|but)\s+)?(?:is|are|was|were)?\s*pending|(?:and|[.,]\s*(?:\p{L}+\s+)?)\s*(?:discussed|tracked|measured|counted|reported))$/iu
    .test(other.words.trim().replace(/\s+/gu, " "));
}

// Taxonomy labels can accompany a supported finding. They cannot count
// towards citation coverage or introduce a new factual assertion.
function reportLabel(text: string, sources: ResearchSource[]) {
  const label = assertionText(text);
  if (presentationOnly(label) ||
      /^(?:(?:project|research|web|market|delivery|technical|security|product) )?(?:facts?|risks?|findings?|scope|delivery|security|access|operations|storage|owners?|ownership|coverage|requirements?|policy|quality|privacy|reliability|availability|costs?|onboarding|suggested follow-up)$/iu.test(label) ||
      /^(?:current |total )?[\p{L}-]+ (?:count|coverage|status)$/iu.test(label)) return true;
  // A short, exact source label may head its own report. It never supplies
  // evidence for any of the statements below it, or counts as a contributor.
  return /^(?:\p{L}[\p{L}-]*|(?:[\p{L}-]+ ){1,4}(?:note|memo|plan|brief|specification|report|policy|scope|requirements))$/iu.test(label) &&
    sources.some(source => normalize(source.title) === normalize(label));
}

function supportsAssertion(text: string, sources: ResearchSource[]): boolean {
  // Parse attribution before checking polarity. A document's name can itself
  // contain a number or a status word such as "pending".
  const raw = normalizeClaimText(text).trim();
  const attribution = passageAttribution(raw);
  const subject = assertionText(attribution?.[2] ?? raw);
  const parts = independentClaims(subject);
  if (parts.length > 1) {
    const prefix = raw.slice(0, raw.length - subject.length);
    return parts.every(part => supportsAssertion(prefix + part, sources));
  }
  const claim = normalize(subject);
  const facts = claimFacts(subject);
  const terms = normalize(facts.words);
  const speculative = speculativeApproval(subject);
  const conditional = approvalState(subject) === "conditional" && assertsApproval(subject);
  const affirmative = !conditional && !speculative && assertsApproval(claim);
  const negative = !affirmative && approvalState(claim) === "negative";
  const pending = !affirmative && pendingClaim.test(claim);
  const release = releaseState(subject);
  const relation = concreteRelation(subject);
  const material = relation || release !== "none" || affirmative || speculative || negative || pending ||
    facts.status || facts.numbers.length || facts.dates.length;

  return sources.some(source => {
    const title = normalize(source.title);
    if (attribution) {
      const label = normalize(attribution[1]);
      const named = matchesAttribution(attribution[1], source.title) || (label === "prd" && /\bprd\b/.test(title) &&
        sources.filter(item => /\bprd\b/.test(normalize(item.title))).length === 1);
      if (!named) return false;
    }

    const clauses = evidenceClauses(source.excerpt ?? "");
    if (!material) {
      if (reportLabel(raw, [source])) return clauses.length > 0;
      return clauses.some(sentence => {
        if (matchesPassage(subject, sentence)) return true;
        if (attribution && /\bspecifies\s+/iu.test(raw) && /^(?:the )?approved scope (?:is|was) /iu.test(sentence))
          return matchesPassage(subject, sentence.replace(/^(?:the )?approved scope (?:is|was) /iu, ""));
        // A request to review a named subject is not a fact about it.
        // Keep the entire object and require it at the start of the source.
        const review = /^review (?:the )?([\p{L}\p{N} -]+)$/iu.exec(subject);
        return Boolean(review && (" " + normalize(sentence) + " ").startsWith(" " + normalize(review[1]) + " "));
      });
    }
    const explicitDecision = affirmative && clauses.some(part =>
      assertsApproval(normalize(part)) || negativeClaim.test(part) || pendingClaim.test(part));
    return clauses.some(part => {
      const sentence = affirmative && !facts.exception ? specificFormatDecision(part) : part;
      if (relation && concreteRelation(sentence) !== relation) return false;
      if (release !== "none" && releaseState(sentence) !== release) return false;
      const basis = claimFacts(sentence);
      if (!matchesClaimFacts(facts, basis)) return false;
      if ((facts.numbers.length || facts.dates.length) && !relation &&
          approvalState(subject) === "none" && release === "none" && !matchesValueFrame(subject, sentence)) return false;
      const words = normalize(basis.words);
      if (!affirmative) {
        if (conditional && (hasRecordAuthority(raw) || approvalState(sentence) !== "conditional")) return false;
        if (speculative && !speculativeApproval(sentence)) return false;
        if (negative && approvalState(sentence) !== "negative") return false;
        if (pending && !pendingClaim.test(sentence)) return false;
        return sameSubject(terms, words);
      }
      if (!title || blocksAffirmation(sentence)) return false;
      // An accepted title identifies the decision. It does not supply the
      // numeric evidence, which must occur in this same eligible clause.
      if (!attribution && source.accepted && (" " + claim + " ").includes(" " + title + " ")) {
        // A repeated title in the body must not hide a later exception,
        // reversal or limit which would fail the narrower feature check.
        if (/\bscope$/u.test(title) && !completeScopeRecord(source, part)) return false;
        return (!explicitDecision || assertsApproval(normalize(sentence))) &&
          (matchesDecisionScope(subject, sentence, !explicitDecision, source.title) ||
            (explicitDecision && completeScopeRecord(source, part) &&
              reportsNamedScope(source.title, subject, sentence))) &&
          sameSubject(terms, title + " " + words);
      }
      // An ordinary source can describe its own approval claim. It cannot
      // establish server-recorded acceptance, even if its prose says otherwise.
      return Boolean(attribution) && !hasRecordAuthority(raw) && !/\b(?:recorded approval|accepted decision)\b/.test(normalize(raw))
        && assertsApproval(normalize(sentence)) && sameSubject(terms, words)
        && (matchesDecisionScope(subject, sentence, false) ||
          (/^(?:the )?approved scope (?:is|was) .+$/iu.test(sentence) &&
            matchesDecisionScope(subject, sentence.replace(/^(?:the )?approved scope (?:is|was) /iu, "approved "), false)));
    });
  });
}

export function researchAssertions(sources: Map<string, ResearchSource>) {
  // A finding's source list covers all its fields together. Neutral
  // headings and a marker elsewhere are insufficient to support a claim.
  type Coverage = Set<string>;
  function supported(value: string, refs: string[], coverage?: Coverage, inline = false) {
    const cited = refs.map(ref => sources.get(ref));
    if (!cited.length || !cited.every(source => source !== undefined)) return false;
    const parts = normalizeClaimText(value).split(/,?\s+(?:but|whereas|while|although)\s+/iu).flatMap(independentClaims);
    if (!parts.length || !parts.every(clause => supportsAssertion(clause, cited))) return false;
    if (cited.length === 1 && !coverage) return true;
    const material = parts.filter(part => !reportLabel(part, cited));
    if (!material.length) return true;
    const contributors = refs.filter((_, i) => material.some(clause => supportsAssertion(clause, [cited[i]])));
    contributors.forEach(ref => coverage?.add(ref));
    // Inline markers have local scope. Unmarked fields can draw on
    // separate contributors within a single item, checked as a whole.
    return coverage && !inline ? contributors.length > 0 : contributors.length === refs.length;
  }

  function validStatement(value: string, declared?: string[], webOnly = false, coverage?: Coverage) {
    let cursor = 0, previous = "";
    for (const match of value.matchAll(markerGroups)) {
      const refs = numberedRefs(match[0]);
      const assertion = value.slice(cursor, match.index);
      if ((cursor && !citationBoundary(previous, assertion)) ||
        !hasText(assertion) || numberedRefs(assertion).length ||
        refs.some(ref => (declared && !declared.includes(ref)) || (webOnly && !ref.startsWith("W"))) ||
        !supported(assertion, refs, coverage, true)) return false;
      previous = assertion;
      cursor = match.index + match[0].length;
    }
    if (cursor) return !hasText(value.slice(cursor));
    return Boolean(declared && hasText(value) && !numberedRefs(value).length && supported(value, declared, coverage));
  }

  return {
    summary(value: string) {
      // A reference to "that scope" needs an immediately preceding,
      // independently supported assertion with the very same citation.
      // Revalidate the new attribution with the full original object.
      let anchor: { object: string; ref: string } | undefined;
      const kept = statements(value).filter(part => {
        const named = part.match(/^[\p{L}\p{N} -]{1,100} describes ([\p{L}\p{N} -]{1,160}) as approved \[([EW]\d+)\][.]?$/iu);
        const previous = anchor;
        anchor = undefined;
        if (named && /^that scope$/iu.test(named[1])) {
          return previous?.ref === named[2] &&
            validStatement(part.replace(/\bthat scope(?= as approved )/iu, previous.object));
        }
        if (!validStatement(part)) {
          return !numberedRefs(part).length && scopedAbstention(part);
        }
        if (named) anchor = { object: named[1], ref: named[2] };
        return true;
      });
      return kept.some(part => numberedRefs(part).length) ? kept.join(" ") : "";
    },
    item(fields: string[], declared: string[]) {
      const coverage: Coverage = new Set();
      if (!declared.length || !fields.length || !fields.every(value => {
        const parts = statements(value);
        return parts.length && parts.every(part => validStatement(part, declared, false, coverage));
      })) return false;
      return declared.every(ref => coverage.has(ref));
    },
    field(value: string, declared?: string[], webOnly = false) {
      const parts = statements(value);
      return parts.length > 0 && parts.every(part => validStatement(part, declared, webOnly));
    }
  };
}
