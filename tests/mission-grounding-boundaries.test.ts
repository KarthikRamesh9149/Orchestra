import { describe, expect, it } from "vitest";
import { checkedStream, checkCitedClaims, supportedCitationIndexes, type ClaimSource } from "../src/lib/retrieval/claim-grounding.js";
import { researchAssertions } from "../src/modules/deep-research/assertions.js";
import { buildDeepResearchEvidencePack } from "../src/modules/deep-research/evidence.js";
import { buildDeepResearchUserPrompt } from "../src/modules/deep-research/prompts.js";
import { buildDeepResearchSources, groundDeepResearchOutput } from "../src/modules/deep-research/service.js";
import { buildSocratesV1EvidenceExcerpt } from "../src/modules/socrates/service.js";

const doc = (excerpt: string, truthStatus = "evidence"): ClaimSource => ({
  excerpt, truthStatus, observedAt: null, sourceType: truthStatus === "evidence" ? "document" : "change_proposal"
});

async function decisions(answer: string, source: ClaimSource, title = "Osprey") {
  const emitted: string[] = [];
  const validate = (value: string) => !checkCitedClaims(value, [source]);
  const stream = checkedStream(value => { emitted.push(value); }, 1024, validate);
  for (const delta of [answer.slice(0, 7), answer.slice(7), "\n\n"]) await stream.push(delta);
  const report = researchAssertions(new Map([["E1", {
    title, excerpt: source.excerpt, accepted: source.truthStatus === "accepted"
  }]]));
  return {
    chat: validate(answer), stream: await stream.finish(answer + "\n\n"), emitted: emitted.length > 0,
    summary: Boolean(report.summary(answer)), field: report.field(answer)
  };
}
const all = (ok: boolean) => ({ chat: ok, stream: ok, emitted: ok, summary: ok, field: ok });

describe("Approval and assertion boundaries", () => {
  it.each([
    ["Atlas was deployed without downtime", "Atlas was not deployed"],
    ["Atlas shipped with no delays", "Atlas has not shipped"],
    ["Atlas was deployed with no outages", "Atlas was not deployed with no outages"],
    ["Atlas was launched on time, not late", "Atlas was not launched"],
    ["Atlas was approved without changes", "Atlas was not approved"],
    ["Atlas was approved with no objections", "Atlas was never approved"],
    ["Atlas was approved and later suspended", "Atlas was not approved"],
    ["Atlas was not approved without changes", "Atlas was approved without changes"],
    ["Atlas was suspended without notice", "Atlas was not suspended"]
  ])("does not move a qualifier onto the main predicate in %s", async (basis, claim) => {
    const source = doc(basis + ".");
    expect(await decisions(claim + " [E1].", source, "Atlas")).toEqual(all(false));
    const report = researchAssertions(new Map([["E1", { title: "Atlas", excerpt: source.excerpt, accepted: false }]]));
    expect(report.item(["Status", claim], ["E1"])).toBe(false);
  });

  it.each(["Atlas was deployed without downtime", "Atlas was not deployed without downtime",
    "Atlas was not approved", "Atlas was suspended without notice"])(
    "keeps the complete supported statement %s", async statement => {
      expect(await decisions(statement + " [E1].", doc(statement + "."), "Atlas")).toEqual(all(true));
    });

  it.each([
    ["Orchestra may not approve Atlas", "Orchestra did not approve Atlas"],
    ["Orchestra might not approve Atlas", "Orchestra did not approve Atlas"],
    ["Atlas was not approved for production", "Atlas was not approved"],
    ["The Atlas pilot was not approved", "Atlas was not approved"],
    ["Atlas was rejected for internal use", "Atlas was not approved"],
    ["Atlas was not approved for 40 seats", "Atlas was not approved"]
  ])("preserves the scope and certainty of %s", async (basis, overstatement) => {
    const source = doc(basis + ".");
    expect(await decisions(overstatement + " [E1].", source, "Atlas")).toEqual(all(false));
    expect(await decisions(basis + " [E1].", source, "Atlas")).toEqual(all(true));
  });

  it("allows a plain refusal to establish nonapproval of that same subject", async () => {
    expect(await decisions("Atlas was not approved [E1].", doc("Atlas was rejected.", "rejected"), "Atlas")).toEqual(all(true));
  });

  it.each(["did approve", "did accept", "did authorize", "did authorise", "did sign off on"])(
    "requires recorded evidence for the emphatic form %s", async verb => {
      const answer = "Orchestra " + verb + " Osprey [E1].";
      for (const source of [doc("Osprey was rejected.", "rejected"), doc("Osprey was approved.")])
        expect(await decisions(answer, source)).toEqual(all(false));
      expect(await decisions(answer, doc("Osprey was approved.", "accepted"))).toEqual(all(true));
    });
  it.each(["received final approval", "obtained formal authorization", "secured written acceptance"])(
    "retains qualifiers on %s", async phrase => {
      const text = "Osprey " + phrase;
      expect(await decisions(text + " [E1].", doc("Osprey was rejected.", "rejected"))).toEqual(all(false));
      expect(await decisions(text + " [E1].", doc(text + ".", "accepted"))).toEqual(all(true));
    });
  it("keeps negation, speculation and pending decisions separate", async () => {
    const proposal = doc("Osprey was approved.", "accepted");
    expect(await decisions("Osprey did not receive approval [E1].", proposal)).toEqual(all(false));
    expect(await decisions("Orchestra did not approve Osprey [E1].", proposal)).toEqual(all(false));
    expect(await decisions("Orchestra did not approve Osprey [E1].", doc("Osprey was rejected.", "rejected"))).toEqual(all(true));
    expect(await decisions("Orchestra could approve Osprey [E1].", doc("Osprey was rejected.", "rejected"))).toEqual(all(false));
    expect(await decisions("Osprey is awaiting approval [E1].", doc("Osprey is awaiting approval.", "pending"))).toEqual(all(true));
    const tentative = "Osprey could be approved";
    expect(await decisions(tentative + " [E1].", doc("Osprey was rejected.", "rejected"))).toEqual(all(false));
    expect(await decisions(tentative + " [E1].", doc(tentative + "."))).toEqual(all(true));
    expect(await decisions("Osprey was approved [E1].", doc(tentative + ".", "accepted"))).toEqual(all(false));
  });
  it.each(["Product Brain", "System of Record", "Orchestra"])("does not promote the name %s to a decision", async title => {
    const answer = title + " reports Osprey was approved [E1].";
    expect(await decisions(answer, doc("Osprey was approved."), title)).toEqual(all(false));
  });
  it.each(["According to Nimbus, Osprey uses SQLite", "Nimbus reports Osprey uses SQLite"])(
    "checks the named reference even for prose without a number or decision in %s", text => {
      const report = researchAssertions(new Map([["E1", { title: "Atlas", excerpt: "Osprey uses SQLite.", accepted: false }]]));
      expect(report.field(text, ["E1"])).toBe(false);
      expect(report.summary(text + " [E1].")).toBe("");
      expect(report.field(text.replace("Nimbus", "Atlas"), ["E1"])).toBe(true);
    });
  it.each([
    ["Falcon [E1] has 24 seats [E1].", "Osprey has 24 seats."],
    ["Orchestra [E1] approved Osprey [E1].", "Osprey was approved."],
    ["Falcon [E1] costs $24 [E1].", "Osprey costs $24."],
    ["Falcon [E1], and has 24 seats [E1].", "Osprey has 24 seats."],
    ["Osprey has more than [E1] 24 seats [E1].", "Osprey has 24 seats."]
  ])("does not detach a material assertion across citations in %s", async (answer, excerpt) => {
    expect(await decisions(answer, doc(excerpt))).toEqual(all(false));
  });
  it("allows separate complete statements", async () => {
    const text = "Osprey has 24 seats [E1]. Falcon has 30 seats [E1].";
    expect(await decisions(text, doc("Osprey has 24 seats. Falcon has 30 seats."))).toEqual(all(true));
  });
});

describe("Complete factual assertions", () => {
  it.each(["Blocking", "Prohibiting", "Preventing", "Halting", "Limiting", "Delaying", "Discontinuing", "Revisiting"])(
    "retains %s as part of an explicit approved action", async action => {
      const source = doc(action + " Jade deployment was approved.", "accepted");
      expect(await decisions("Orchestra approved Jade deployment [E1].", source, "Jade deployment")).toEqual(all(false));
      expect(await decisions("Orchestra approved " + action.toLowerCase() + " Jade deployment [E1].",
        source, "Jade deployment")).toEqual(all(true));
    });
  it.each(["is capped at", "is limited to", "is restricted to", "has a ceiling of"])(
    "never turns %s into an observed count", async bound => {
      const text = "Osprey " + bound + " 40 seats";
      const source = doc(text + ".");
      expect(await decisions("Osprey has 40 seats [E1].", source)).toEqual(all(false));
      expect(await decisions(text + " [E1].", source)).toEqual(all(true));
    });
  it.each(["uses", "runs on", "depends on", "is built on"])("checks the object in %s", async verb => {
    const statement = "Jade " + verb + " SQLite";
    const source = doc("Jade " + verb + " PostgreSQL.");
    expect(await decisions(statement + " [E1].", source)).toEqual(all(false));
    expect(await decisions(statement + " [E1].", doc(statement + "."))).toEqual(all(true));
  });
  it("requires each attached citation to support a scoped assertion", async () => {
    const sources = [doc("Jade uses SQLite."), doc("Violet uses PostgreSQL.")];
    const report = researchAssertions(new Map(sources.map((s, i) => ["E" + (i + 1), { title: "DB", excerpt: s.excerpt, accepted: false }])));
    const both = "Jade uses SQLite [E1]. Violet uses PostgreSQL [E2].";
    const unrelated = "Jade uses SQLite [E1] [E2].";
    expect(checkCitedClaims(both, sources)).toBeNull();
    expect(report.summary(both)).toBe(both);
    expect(checkCitedClaims(unrelated, sources)).toBe("claim");
    expect(report.summary(unrelated)).toBe("");
    expect(report.field(unrelated)).toBe(false);
  });
});

describe("Bound quantities", () => {
  it.each([
    [">24", "<24"], [">24", "24"], ["≥24", ">24"], ["≠24", "24"], ["=24", "≠24"],
    ["more than 24", "24"], ["at least 24", "at most 24"], ["no more than 24", "no less than 24"],
    ["under 24", "over 24"], ["approximately 24", "24"], ["up to 24", "24"], ["24 or fewer", "24"],
    ["less than $24", "$24"], ["<=24", "<24"], ["24 or more", "24 or less"]
  ])("preserves %s and rejects %s", async (amount, changed) => {
    const value = (s: string) => "Osprey has " + s + " seats";
    const source = doc(value(amount) + ".");
    expect(await decisions(value(changed) + " [E1].", source)).toEqual(all(false));
    expect(await decisions(value(amount) + " [E1].", source)).toEqual(all(true));
  });
});

function researchExcerpt(content: string) {
  return buildDeepResearchEvidencePack({
    candidates: [{ id: "chunk", sourceType: "document_chunk", domain: "document_chunks",
      content, label: "Budget", finalScore: 1, isClientSafe: true, isInternalOnly: false }],
    userQuery: "Budget", recentHistory: [],
    budget: { maxContextTokens: 12000, maxHistoryTurns: 0, rerankTopK: 8, maxEvidenceItems: 8 }
  }).evidenceCards[0];
}
describe("Bounded source windows", () => {
  const at = (n: number, suffix: string) => {
    const end = " Osprey costs $24";
    return "Budget".padEnd(n - end.length, " x") + end + suffix;
  };
  it.each(["000 per day.", ".50 per day.", " million.", " per day if approved.", " / 48 seats."])(
    "never publishes a partial monetary amount before %s", async suffix => {
      for (const [max, offset, query] of [[800, 794, "Budget"], [220, 217, "unrelated"]] as const) {
        const excerpt = buildSocratesV1EvidenceExcerpt(at(offset, suffix), query, max);
        expect(excerpt.length).toBeLessThanOrEqual(max);
        expect(excerpt).not.toContain("$24");
        expect(await decisions("Osprey costs $24 [E1].", doc(excerpt))).toEqual(all(false));
      }
      const card = researchExcerpt(at(3997, suffix));
      expect(card.excerpt.length).toBeLessThanOrEqual(4000);
      expect(card.excerpt).not.toContain("$24");
      expect(await decisions("Osprey costs $24 [E1].", doc(card.excerpt))).toEqual(all(false));
    });
  it("does not manufacture a new amount when the start falls inside a value", () => {
    const prefix = "x".repeat(180);
    const text = prefix + "$90024 seats for Osprey." + " filler".repeat(100);
    const excerpt = buildSocratesV1EvidenceExcerpt(text, "Osprey", 32);
    expect(excerpt).not.toMatch(/(?<!\d)24 seats/);
    expect(excerpt.length).toBeLessThanOrEqual(32);
  });
  it("observes small and multi-window character budgets", () => {
    const text = "Field. ".repeat(150) + "Osprey has 1200 seats. ";
    for (const max of [1, 3, 4, 6, 7, 12, 20, 40, 120, 220, 800])
      expect(buildSocratesV1EvidenceExcerpt(text, "Field Osprey", max).length).toBeLessThanOrEqual(max);
  });
  it("retains intact source text around cuts and in the prompt and references", () => {
    const full = "Budget is $24000 per day. " + " filler".repeat(900);
    const card = researchExcerpt(full);
    expect(card.excerpt).toContain("Budget is $24000 per day.");
    const prompt = buildDeepResearchUserPrompt({ evidenceCards: [card], researchFocus: "Budget", outputFormat: "exec_summary", sources: ["docs"], webResults: [] });
    expect(prompt).toContain(card.excerpt);
    expect(buildSocratesV1EvidenceExcerpt(full, "Budget", 220)).toContain("Budget is $24000 per day.");
    const sample = { ...card, openTarget: undefined, excerpt: at(900, "000 per day.") };
    expect(buildDeepResearchSources([sample], [])[0].excerpt).not.toContain("$24");
  });
  it("does not ground web claims against content omitted from the model prompt", () => {
    const snippet = "Context. ".repeat(500) + "Osprey costs $24.";
    const web = [{ title: "Report", snippet, url: "https://example.org/report" }];
    const result = groundDeepResearchOutput({ executiveSummary: "", findings: [], recommendedActions: [], expansionOpportunities: [],
      marketContext: [{ title: "Budget", body: "Osprey costs $24 [W1]." }] }, [], web);
    expect(result.marketContext).toEqual([]);
  });
});

describe("Decision scope and source assertions", () => {
  const accepted = (approvedBody: string): ClaimSource => ({ ...doc(approvedBody, "accepted"), approvedBody });
  it.each([
    ["Cancel Jade deployment.", "Jade deployment"],
    ["Jade deployment was canceled.", "Jade deployment"],
    ["Jade deployment was cancelled.", "Jade deployment"],
    ["Approval was granted to cancel Jade deployment.", "Jade deployment"],
    ["Disable use of Jade.", "use of Jade"],
    ["Defer Jade release until review.", "Jade release"],
    ["Restrict Jade deployment to staging.", "Jade deployment"],
    ["Archive the Jade deployment.", "Jade deployment"],
    ["Approve cancellation of Jade deployment.", "Jade deployment"],
    ["Falcon deployment was approved.", "Jade deployment"],
    ["Jade pilot for 40 seats.", "Jade pilot"],
    ["Jade staging rollout was approved.", "Jade rollout"]
  ])("does not expand an accepted action or its scope from %s", async (body, action) => {
    expect(await decisions("Orchestra approved " + action + " [E1].", accepted(body), "Jade")).toEqual(all(false));
  });
  it.each([
    ["Jade deployment.", "Orchestra approved Jade deployment"],
    ["Disable use of Jade.", "Orchestra approved disabling use of Jade"],
    ["Cancel Jade deployment.", "Orchestra approved cancellation of Jade deployment"],
    ["Jade pilot for 40 seats.", "Orchestra approved the Jade pilot for 40 seats"],
    ["Jade was approved for release.", "Orchestra cleared Jade for release"],
    ["Jade staging rollout was approved.", "Orchestra approved Jade staging rollout"]
  ])("keeps the exact action and scope for %s", async (body, assertion) => {
    expect(await decisions(assertion + " [E1].", accepted(body), "Jade")).toEqual(all(true));
  });
  it.each(["cleared Jade for release", "cleared Jade", "gave Jade clearance for release", "ratified Jade", "permitted Jade deployment"])(
    "requires authority for the approval paraphrase %s", async predicate => {
      const answer = "Orchestra " + predicate + " [E1].";
      for (const source of [doc("Jade was rejected.", "rejected"), doc(answer.replace(" [E1]", ""))])
        expect(await decisions(answer, source, "Jade")).toEqual(all(false));
    });
  it.each([
    "Jade launch is not 2026-09-18.", "Jade launch is proposed for 2026-09-18.",
    "Jade launch is planned for 2026-09-18.", "Jade launch could be 2026-09-18.",
    "Jade launch is after 2026-09-18.", "Jade launch is by 2026-09-18.",
    "Jade launch is scheduled before 2026-09-18.", "Jade launch was canceled on 2026-09-18."
  ])("retains date qualifiers for %s", async source => {
    expect(await decisions("Jade launch is 2026-09-18 [E1].", doc(source), "Jade")).toEqual(all(false));
    expect(await decisions(source.slice(0,-1) + " [E1].", doc(source), "Jade")).toEqual(all(true));
  });
  it("keeps the observation timestamp distinct from an event date", async () => {
    const record = { ...doc("Jade launch is 2026-09-18."), observedAt: "2026-12-11T10:00:00.000Z" };
    expect(await decisions("Jade launch is 2026-09-18 [E1].", record, "Jade")).toEqual(all(true));
    expect(checkCitedClaims("The source was observed on 2026-12-11 [E1].", [record])).toBeNull();
    expect(checkCitedClaims("The source was observed on 2026-09-18 [E1].", [record])).toBe("claim");
    expect(checkCitedClaims("Jade launch was observed on 2026-12-11 [E1].", [record])).toBe("claim");
  });
  it.each([
    "Does Jade have 40 seats?", "Does Jade have 40 seats？", "Jade has 40 seats?", "Does Jade have 40 seats",
    "Question: Jade has 40 seats?", "Does Jade have 40 seats and Falcon have 70 seats?"
  ])("does not turn a question into an answer for %s", async question => {
    expect(await decisions("Jade has 40 seats [E1].", doc(question + " Jade has 60 seats."), "Jade")).toEqual(all(false));
    expect(await decisions("Jade has 60 seats [E1].", doc(question + ". Jade has 60 seats."), "Jade")).toEqual(all(true));
  });
  it("keeps approval questions out of the accepted body", async () => {
    const source = accepted("Was Jade deployment approved? Approve Jade after review.");
    expect(await decisions("Orchestra approved Jade deployment [E1].", source, "Jade")).toEqual(all(false));
  });
  it.each([
    "40 seats at most", "40 seats at least", "40 seats maximum", "(40 seats) or fewer",
    "a cap of 40 seats", "a minimum of 40 seats", "a ceiling of 40 seats", "a limit of 40 seats",
    "40 seats per day", "40 seats per account", "40 seats / month", "40 seats per 200 accounts", "40 seats / approximately 200 accounts"
  ])("keeps the complete bound or rate for %s", async quantity => {
    const text = "Jade has " + quantity;
    const source = doc(text + ".");
    expect(await decisions("Jade has 40 seats [E1].", source, "Jade")).toEqual(all(false));
    expect(await decisions(text + " [E1].", source, "Jade")).toEqual(all(true));
  });
});

describe("Recorded status versus action", () => {
  it.each(["canceled", "cancelled", "disabled", "suspended", "deferred", "abandoned", "postponed"])(
    "requires the matching event and polarity for %s", async status => {
      const text = "Jade deployment was " + status;
      for (const basis of ["Jade deployment was approved.", "Jade deployment was not " + status + ".", "Falcon deployment was " + status + "."]) {
        expect(await decisions(text + " [E1].", doc(basis), "Jade")).toEqual(all(false));
      }
      expect(await decisions(text + " [E1].", doc(text + "."), "Jade")).toEqual(all(true));
    });
  it("never treats an unanswered question as a declarative citation", async () => {
    expect(await decisions("Jade uses SQLite [E1].", doc("Does Jade use SQLite?"), "Jade")).toEqual(all(false));
  });
  it.each(["cleared for release", "canceled", "disabled", "suspended"])(
    "does not expose %s without the qualification that follows it", status => {
      const text = "Budget review. Jade deployment was " + status + " if verified." + " filler".repeat(500);
      const max = text.indexOf(" if verified") + 3;
      const excerpt = buildSocratesV1EvidenceExcerpt(text, "unrelated", max);
      expect(excerpt).toContain("Budget review.");
      expect(excerpt).not.toContain(status);
    });
  it.each(["Blocking", "Prohibiting", "Forbidding", "Suspending", "Postponing", "Preventing"])(
    "does not turn %s into a title-only approval", action => {
      const report = researchAssertions(new Map([["E1", { title: "Jade deployment",
        accepted: true, excerpt: action + " Jade deployment was approved." }]]));
      const text = "Recorded approval was verified for Jade deployment";
      expect(report.summary(text + " [E1].")).toBe("");
      expect(report.field(text, ["E1"])).toBe(false);
    });
  it("cannot expand the scope of a title-only decision", () => {
    const report = researchAssertions(new Map([["E1", { title: "Jade deployment",
      accepted: true, excerpt: "Jade staging deployment was approved." }]]));
    expect(report.field("Recorded approval was verified for Jade deployment", ["E1"])).toBe(false);
  });
  it("does not let a record's title confer authority on a contrary action", () => {
    const title = "Jade deployment";
    const report = researchAssertions(new Map([["E1", { title, accepted: true, excerpt: "Cancellation of Jade deployment was approved." }]]));
    expect(report.summary("Recorded approval was verified for Jade deployment [E1].")).toBe("");
    expect(report.field("Recorded approval was verified for Jade deployment", ["E1"])).toBe(false);
  });
});

describe("Decision labels in research reports", () => {
  const report = (excerpt: string, title = "Harbor scope", accepted = true) =>
    researchAssertions(new Map([["E1", { title, excerpt, accepted }]]));
  it("allows an explicit decision about the named feature to identify its own scope", () => {
    const source = report("Harbor import was approved for 120 seats.");
    expect(source.summary("Orchestra approves Harbor scope for 120 seats [E1]."))
      .toBe("Orchestra approves Harbor scope for 120 seats [E1].");
    for (const text of ["Harbor scope is approved", "Orchestra approves Harbor scope for 12 seats",
      "Harbor import and export scope is approved for 120 seats", "Orchestra approves Harbor scope for 120 users"])
      expect(source.summary(text + " [E1].")).toBe("");
  });
  it.each(["Limiting Harbor import was approved.", "Harbor pilot export was approved.",
    "Harbor export suspension was approved.", "Harbor export was approved for internal use.",
    "Harbor deployment block was approved.", "Harbor export was approved only for staging.",
    "Raven import was approved.", "Harbor export was not approved.", "Harbor export is pending.",
    "Harbor import and Harbor export were approved.", "Harbor export was approved if tested."])(
    "keeps the narrower or unrelated statement %s out of a general approval", excerpt => {
      expect(report(excerpt).summary("Harbor scope is approved [E1].")).toBe("");
    });
  it("requires explicit named attribution and the same subject for a scope reference", () => {
    const source = report("The approved scope is Harbor import.", "Harbor brief", false);
    const first = "The Harbor brief describes Harbor import as approved [E1].";
    const next = "The Harbor brief describes that scope as approved [E1].";
    expect(source.summary(first + " " + next)).toBe(first + " " + next);
    expect(source.summary(next)).toBe("");
    expect(source.summary("The Harbor brief describes Harbor export as approved [E1]. " + next)).toBe("");
    expect(source.summary("Orchestra approves Harbor import [E1].")).toBe("");
    expect(source.summary("The Harbor brief describes Harbor as approved [E1].")).toBe("");
    const mixed = researchAssertions(new Map([["E1", { title: "Harbor brief", excerpt: "The approved scope is Harbor import.", accepted: false }],
      ["E2", { title: "Pilot memo", excerpt: "The approved scope is Harbor export.", accepted: false }]]));
    expect(mixed.summary(first + " The Pilot memo describes that scope as approved [E2].")).toBe(first);
  });
});

describe("Authority, actors and complete citations", () => {
  it.each(["rejected", "denied", "refused", "declined", "revoked", "rejects", "denies"])(
    "keeps the actor and object of %s in order", async verb => {
      const basis = doc(`Mika ${verb} Jade.`);
      expect(await decisions(`Jade ${verb} Mika [E1].`, basis)).toEqual(all(false));
      expect(await decisions(`Mika ${verb} Jade [E1].`, basis)).toEqual(all(true));
      expect(await decisions(`Jade was ${verb} by Mika [E1].`, doc(`Mika was ${verb} by Jade.`))).toEqual(all(false));
    });
  it.each(["a day", "an hour", "a month", "a year", "a minute", "a second", "a working day"])(
    "does not credit a count when the rate is %s", async cadence => {
      const source = doc(`Cedar has 40 requests ${cadence}.`);
      expect(await decisions("Cedar has 40 requests [E1].", source)).toEqual(all(false));
      expect(await decisions(`Cedar has 40 requests ${cadence} [E1].`, source)).toEqual(all(true));
      expect(await decisions(`Cedar has 40 requests ${cadence} [E1].`, doc("Cedar has 40 requests."))).toEqual(all(false));
    });
  it.each(["pending QA", "pending sign-off", "subject to QA", "if QA passes"])(
    "requires evidence for a conditional approval %s", async qualifier => {
      const clause = `Cedar was approved ${qualifier}`;
      expect(await decisions(clause + " [E1].", doc("Cedar was rejected.", "rejected"), "Cedar")).toEqual(all(false));
      expect(checkCitedClaims("See the report [E1]. " + clause + ".", [doc("Cedar was rejected.")])).toBe("claim");
      expect(checkCitedClaims(clause + " [E1].", [doc("Cedar was approved.")])).toBe("claim");
      expect(await decisions(clause + " [E1].", doc(clause + "."), "Cedar")).toEqual(all(true));
      expect(await decisions(clause + " [E1].", doc("Cedar was approved pending warranty."), "Cedar")).toEqual(all(false));
    });
  it.each(["[E2]", "— [E2]", "... [E2]", "\n\n[E2]", "\n[E2]"])(
    "never counts standalone markers in the completed answer or stream (%s)", async trailing => {
      const sources = [doc("Birch uses SQLite."), doc("Oak uses Postgres.")];
      const answer = "Birch uses SQLite [E1]. " + trailing;
      const emitted: string[] = [];
      const stream = checkedStream(text => { emitted.push(text); }, 1024, text => !checkCitedClaims(text, sources));
      await stream.push(answer + "\n\n");
      expect(await stream.finish(answer + "\n\n")).toBe(false);
      expect(emitted.join("")).not.toContain("[E2]");
      expect(checkCitedClaims(answer, sources)).toBe("claim");
      expect(checkCitedClaims("[E2]\n\nBirch uses SQLite [E1].", sources)).toBe("claim");
      expect(checkCitedClaims("Birch uses SQLite [E1]. Oak uses Postgres [E2].", sources)).toBeNull();
    });
  it.each(["Harbor export was rejected.", "The exception is pending review.", "Correction: limited to the pilot."])(
    "does not generalize a qualifying sentence into a whole-scope decision (%s)", tail => {
      const report = researchAssertions(new Map([["E1", { title: "Harbor scope", accepted: true,
        excerpt: "Harbor import was approved. " + tail }]]));
      expect(report.summary("Harbor scope is approved [E1].")).toBe("");
    });

  it.each(["denied", "rejected", "declined", "refused"])("does not invert %s or infer it from missing approval", async status => {
    const claim = "Cedar was " + status;
    const opposite = "Cedar was not " + status;
    for (const [value, basis] of [[claim, opposite], [opposite, claim], [claim, "Cedar was not approved"],
      [claim, "Cedar may be " + status], ["Cedar was not approved", opposite]]) {
      expect(await decisions(value + " [E1].", doc(basis + "."), "Cedar")).toEqual(all(false));
    }
    for (const statement of [claim, opposite])
      expect(await decisions(statement + " [E1].", doc(statement + "."), "Cedar")).toEqual(all(true));
  });
  it.each([
    ["Mika owns Cedar", "Cedar owns Mika"],
    ["Cedar is owned by Lin", "Cedar is owned by Priya"],
    ["Cedar is assigned to Kai", "Cedar used to be assigned to Kai"],
    ["Isabel leads Cedar", "Isabel might lead Cedar"],
    ["The owner of Cedar is Zoe", "The owner of Cedar is Arun"],
    ["Cedar's owner is Sam", "Cedar's owner is Blake"],
    ["Rae is responsible for Cedar", "Rae is responsible for Ash"],
    ["Lin transferred 40 seats to Cedar", "Cedar transferred 40 seats to Lin"],
    ["Mika assigned 40 tickets to Kai", "Kai assigned 40 tickets to Mika"],
    ["Cedar has 40 seats", "Cedar has 40 seats each week"],
    ["Cedar has 40 seats", "Cedar has 40 seats every month"]
  ])("preserves the parties and obligations of %s", async (claim, other) => {
    const answer = claim + " [E1].";
    expect(await decisions(answer, doc(other + "."))).toEqual(all(false));
    expect(await decisions(answer, doc(claim + "."))).toEqual(all(true));
    expect(checkCitedClaims("See the memo [E1]. " + claim + ".", [doc(other + ".")])).toBe("claim");
  });
  it("preserves numeric spelling equivalence when checking the recipient", async () => {
    expect(await decisions("Kai transferred 1,150 seats to Lina [E1].", doc("Kai transferred 1150 seats to Lina."))).toEqual(all(true));
  });
  it("requires all listed sources to support the actual finding or action", () => {
    const cards = ["Birch uses SQLite.", "Oak uses Postgres."].map((body, index) => ({
      ...researchExcerpt(body), title: "System " + index, excerpt: body
    }));
    const data = { severity: "HIGH" as const, category: "Delivery", title: "Storage",
      sources: "E1 · E2", description: "Birch uses SQLite [E1]." };
    const action = { priority: "THIS WEEK" as const, source: data.sources, action: data.description };
    const both = data.description + " Oak uses Postgres [E2].";
    const valid = { ...data, description: both };
    const actionBoth = { ...action, action: both };
    const result = groundDeepResearchOutput({
      executiveSummary: "", expansionOpportunities: [], marketContext: [],
      findings: [data, { ...data, title: "Background [E2]" }, valid],
      recommendedActions: [action, actionBoth]
    }, cards, []);
    expect(result.findings).toEqual([valid]);
    expect(result.recommendedActions).toEqual([actionBoth]);
  });
  it("counts only material comparison support and withholds partial results after any later failure", () => {
    const pair = [doc("Birch uses SQLite."), doc("Fawn uses Cloud SQL.")];
    const both = "Birch uses SQLite [E1]. Fawn uses Cloud SQL [E2].";
    expect(supportedCitationIndexes(both, pair)).toEqual(new Set([0, 1]));
    expect(supportedCitationIndexes("Sources [E1]. Fawn uses Cloud SQL [E2].", pair)).toEqual(new Set([1]));
    for (const tail of [" · [E2]", " Exceeds 90 seats.", " Fawn uses SQLite [E1].", " No [E9]."])
      expect(supportedCitationIndexes(both + tail, pair)).toEqual(new Set());
    expect(supportedCitationIndexes("Birch uses SQLite. Fawn uses Cloud SQL [E1][E2].", pair)).toEqual(new Set([0, 1]));
  });
  it("cannot pad a material citation set with punctuation or a neutral preface", () => {
    const pair = [doc("Birch uses SQLite."), doc("Fawn uses Cloud SQL.")];
    const report = researchAssertions(new Map(pair.map((s, i) => ["E" + (i + 1),
      { title: "Systems", excerpt: s.excerpt, accepted: false }])));
    const marked = "Birch uses SQLite. [E1][E2].";
    expect(checkCitedClaims(marked, pair)).toBe("claim");
    expect(checkCitedClaims("Background [E2]. Birch uses SQLite [E1][E2].", pair)).toBe("claim");
    expect(report.summary(marked)).toBe("");
    expect(report.field("Background, but Birch uses SQLite [E1][E2].")).toBe(false);
    expect(report.field("Birch uses SQLite [E1]. Fawn uses Cloud SQL [E2].")).toBe(true);
  });
});

describe("review policy and decision extent", () => {
  const statement = "Atlas requires 9 seats [E1].";
  const reminder = "Bridge remains communication evidence until a manager accepts the review item";
  const rule = "Bridge approval is evidence only until a manager accepts the review item.";
  const source = (body: string) => doc("Atlas requires 9 seats. " + body);
  it("requires a matching cited policy for an evidence-only procedural reminder", () => {
    const text = statement + " " + reminder + ".";
    expect(checkCitedClaims(text, [source(rule)])).toBe(null);
    expect(checkCitedClaims(text, [source(""), doc(rule)])).toBe("claim");
    expect(checkCitedClaims(text.replace(". ", ".\n\n"), [source(rule)])).toBe("claim");
    expect(checkCitedClaims(reminder + " [E1].", [doc("Random note.")])).toBe("claim");
    expect(checkCitedClaims(reminder + " [E1].", [doc(rule)])).toBe(null);
    for (const changed of ["Acme approval", "a reviewer accepts", "the LiveDoc review item", "not evidence only"]) {
      const wording = changed === "Acme approval" ? "Bridge approval" : changed === "a reviewer accepts" ?
        "a manager accepts" : changed === "the LiveDoc review item" ? "the review item" : "evidence only";
      expect(checkCitedClaims(text, [source(rule.replace(wording, changed))])).toBe("claim");
    }
    expect(checkCitedClaims(text, [source(rule.replace(".", "?"))])).toBe("claim");
  });
  it("keeps whole-scope assertions bound to the whole scope even if the body repeats its title", () => {
    const read = (tail: string) => researchAssertions(new Map([["E1",
      { title: "Harbor scope", accepted: true, excerpt: "Harbor scope is approved." + tail }]]));
    const claim = "Harbor scope is approved [E1].";
    expect(read("").summary(claim)).toBe(claim);
    for (const tail of [" Harbor export rejected.", " Correction: approval suspended.", " Except the pilot."]) {
      expect(read(tail).summary(claim)).toBe("");
    }
  });
});
