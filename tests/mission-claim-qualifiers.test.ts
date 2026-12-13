import { describe, expect, it } from "vitest";
import { checkedStream, checkCitedClaims, supportedCitationIndexes, type ClaimSource } from "../src/lib/retrieval/claim-grounding.js";
import { researchAssertions } from "../src/modules/deep-research/assertions.js";
import { buildDeepResearchSources, computeStats, groundDeepResearchOutput } from "../src/modules/deep-research/service.js";
import { renderReportMarkdown } from "../src/modules/deep-research/report-render.js";
import type { EvidenceCard } from "../src/lib/retrieval/evidence-pack.js";

const record = (excerpt: string, title = "Dispatch note", accepted = false): ClaimSource => ({
  title, excerpt, sourceType: accepted ? "change_proposal" : "document", observedAt: null,
  truthStatus: accepted ? "accepted" : "evidence", ...(accepted ? { approvedBody: excerpt } : {})
});
const research = (...sources: ClaimSource[]) => researchAssertions(new Map(sources.map((s, i) => [
  "E" + (i + 1), { title: s.title!, excerpt: s.excerpt, accepted: s.truthStatus === "accepted" }
])));

async function verify(statement: string, source: ClaimSource, supported: boolean) {
  const answer = statement + " [E1].";
  const emitted: string[] = [];
  const validate = (value: string) => checkCitedClaims(value, [source]) === null;
  const stream = checkedStream(chunk => { emitted.push(chunk); }, 2048, validate);
  for (const token of answer.split(/(?<=\s)/u)) await stream.push(token);
  expect(emitted).toEqual([]);
  expect(await stream.finish(answer), answer).toBe(supported);
  expect(emitted, answer).toEqual(supported ? [answer] : []);
  expect(validate(answer), answer).toBe(supported);
  const report = research(source);
  expect(report.summary(answer), answer).toBe(supported ? answer : "");
  expect(report.item(["Status", statement], ["E1"]), answer).toBe(supported);
  expect(report.field(answer), answer).toBe(supported);
}

describe("Approval qualifiers", () => {
  const claim = "Orchestra approved weekend access for all branches";
  it.each(["except", "except for", "apart from", "other than", "excluding", "not including",
    "with the exception of", "but", "but not", "but excluding"])("preserves an exception introduced with %s", async phrase => {
    const source = record("Weekend access was approved for all branches, " + phrase + " Hampton.", "Weekend access", true);
    await verify(claim + " except Hampton", source, true);
    for (const tail of ["", " except Arbor", " including Hampton", " only in Hampton", " except Hampton and Arbor"]) {
      await verify(claim + tail, source, false);
    }
  });

  it.each([". Except Hampton.", ";\nexcluding Hampton.", ". Exclusions: Hampton.", ". Hampton is excluded.",
    ", but Hampton is excluded."])("binds a following exception to the decision (%s)", async suffix => {
    const source = record("Weekend access was approved for all branches" + suffix, "Weekend access", true);
    await verify(claim, source, false);
    await verify(claim + " except Hampton", source, true);
  });

  it("does not treat a geographical code as a different file format or drop restrictions before a verb", async () => {
    await verify("Orchestra approved XML export", record("XML export is approved, excluding EU.", "XML export", true), false);
    const source = record("Weekend access for all branches except Hampton was approved.", "Weekend access", true);
    await verify(claim + " except Hampton", source, true);
    await verify(claim, source, false);
  });

  it("keeps quantities and additional exclusion text with the same approval", async () => {
    const source = record("Weekend access was approved for 18 branches except the north and central offices.", "Weekend access", true);
    const base = "Orchestra approved weekend access for 18 branches except ";
    await verify(base + "the north and central offices", source, true);
    await verify(base + "the north offices", source, false);
    await verify(base + "the north or central offices", source, false);
    await verify(base.replace("18", "81") + "the north and central offices", source, false);
  });
});

describe("Local support for ordinary prose", () => {
  it.each([
    ["Lark does not seal invoices", "Lark seals invoices"],
    ["Lark seals invoices", "Lark does not seal invoices"],
    ["Lark may seal invoices", "Lark seals invoices"],
    ["Lark seals invoices after review", "Lark seals invoices"],
    ["Lark seals invoices", "Lark signs invoices"],
    ["Lark seals invoices", "Lark seals receipts"],
    ["Lark preserves team_id", "Lark preserves teamid"],
    ["Lark notifies Teal", "Teal notifies Lark"],
    ["Lark bills Teal $40", "Teal bills Lark $40"],
    ["Lark did not audit Teal on 2026-01-01", "Teal did not audit Lark on 2026-01-01"],
    ["Lark is not pending", "Lark is pending"],
    ["Lark is pending", "Lark is not pending"],
    ["Lark notifies Teal", "The lake freezes"],
    ["Lark allows guests except inspectors", "Lark allows guests"],
    ["Only analysts read exports", "Analysts read exports"]
  ])("requires the ordered statement in %s", async (excerpt, contradiction) => {
    const source = record(excerpt + ".");
    await verify(excerpt, source, true);
    await verify(contradiction, source, false);
  });

  it("keeps full quotes, named attribution and contractions without admitting a substituted speaker", async () => {
    const source = record("Lark doesn’t seal invoices.");
    await verify("Lark does not seal invoices", source, true);
    await verify("“Lark doesn’t seal invoices.”", source, true);
    await verify("The Dispatch note states “Lark does not seal invoices.”", source, true);
    await verify("The other memo states “Lark does not seal invoices.”", source, false);
    await verify("Lark seals invoices", source, false);
    await verify("Lark may not seal invoices", source, false);
    await verify("Lark cannot sign invoices", record("Lark can't sign invoices."), true);
    await verify("The Dispatch note says “Lark uses a ledger.”", record("Lark uses a ledger."), true);
    await verify("“Lark uses a ledger.”", record("Lark uses a ledger."), true);
  });

  it("never uses a clipped sentence as support for an apparently complete claim", async () => {
    for (const body of ["...Lark signs invoices.", "Lark signs invoices…", "Introduction. Lark signs invoices..."]) {
      await verify("Lark signs invoices", record(body), false);
    }
    await verify("Lark signs invoices", record("...an incomplete sentence. Lark signs invoices. Context..."), true);
  });

  it("distinguishes Markdown bullets and block quotes from signed or bounded quantities", async () => {
    for (const prefix of ["- ", "> "]) {
      await verify(prefix + "Lark signs invoices", record("Lark signs invoices."), true);
      await verify(prefix + "24 seats", record("24 seats."), false);
    }
  });

  it("rejects unrelated markers, uncited tails and reused citations while keeping supported sentences", () => {
    const first = "Lark validates invoices [E1].", second = "Teal validates receipts [E2].";
    const sources = [record("Lark validates invoices."), record("Teal validates receipts.")];
    const report = research(...sources);
    const complete = first + " " + second;
    expect(supportedCitationIndexes(complete, sources)).toEqual(new Set([0, 1]));
    expect(report.summary(complete)).toBe(complete);
    expect(report.item(["Status", complete], ["E1", "E2"])).toBe(true);
    for (const tail of ["Teal validates receipts.", "Teal validates receipts [E1].", "Lark validates receipts [E1].",
      "Lark validates invoices [E1][E2].", "## Teal validates receipts"]) {
      const answer = first + " " + tail;
      expect(checkCitedClaims(answer, sources), tail).toBe("claim");
      expect(supportedCitationIndexes(answer, sources), tail).toEqual(new Set());
      expect(report.summary(answer), tail).toBe(first);
      expect(report.item(["Status", answer], ["E1"]), tail).toBe(false);
    }
    expect(checkCitedClaims("## Summary\n\n" + first + " Cost is not established by these excerpts.", sources)).toBeNull();
    expect(checkCitedClaims(first + "\n\nLark discards receipts.", sources)).toBe("claim");
    expect(checkCitedClaims(first + " Lark signs invoices and its status is not established by these excerpts.", sources)).toBe("claim");
  });

  it("renders only the supported summary, findings, evidence number and exact source excerpt", () => {
    const source: EvidenceCard = {
      evidenceId: "notebook", title: "Dock privileges", sourceType: "decision_record",
      excerpt: "Dock privileges are approved for all vessels except ferries.",
      confidence: 1, whySelected: "Current decision", sourcePrecedence: "accepted_decisions",
      trace: { decisionRecordId: "notebook" }, citationRef: { type: "decision_record", id: "notebook" }
    };
    const prefix = "Orchestra approved dock privileges for all vessels";
    const good = prefix + " except ferries", bad = prefix + " including ferries";
    const content = groundDeepResearchOutput({
      executiveSummary: good + " [E1]. " + bad + " [E1].",
      findings: [good, bad, prefix].map(description => ({ category: "Status", title: good,
        severity: "MEDIUM" as const, description, sources: "E1" })),
      marketContext: [], expansionOpportunities: [], recommendedActions: []
    }, [source], []);
    expect(content.findings.map(item => item.description)).toEqual([good]);
    expect(content.executiveSummary).toBe(good + " [E1].");
    const sources = buildDeepResearchSources([source], []);
    expect(sources[0]).toMatchObject({ ref: "E1", excerpt: source.excerpt });
    const markdown = renderReportMarkdown("Access", { ...content, sources, stats: computeStats([source], [], Date.now()) });
    expect(markdown).toContain(good + " [E1].");
    expect(markdown).toContain("_Evidence: E1_");
    expect(markdown).not.toContain(bad);
  });

  it("does not let a matching source title support a contradictory finding or action", () => {
    const source: EvidenceCard = {
      evidenceId: "memo", title: "Dispatch note", sourceType: "document_chunk",
      excerpt: "Lark does not seal invoices.", confidence: 1, whySelected: "Matched note",
      sourcePrecedence: "source_evidence", trace: { documentChunkId: "memo" }
    };
    const statements = ["Lark does not seal invoices", "Lark seals invoices", "Teal seals invoices"];
    const grounded = groundDeepResearchOutput({
      executiveSummary: statements.map(value => value + " [E1].").join(" "),
      findings: statements.map(description => ({ category: "Scope", severity: "MEDIUM" as const,
        title: source.title, description, sources: "E1" })),
      recommendedActions: statements.map(action => ({ action, priority: "IMMEDIATE" as const, source: "E1" })),
      expansionOpportunities: [], marketContext: []
    }, [source], []);
    expect(grounded.executiveSummary).toBe(statements[0] + " [E1].");
    expect(grounded.findings.map(item => item.description)).toEqual(statements.slice(0, 1));
    expect(grounded.recommendedActions.map(item => item.action)).toEqual(statements.slice(0, 1));
  });
});
