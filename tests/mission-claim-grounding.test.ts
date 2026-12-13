import { describe, expect, it } from "vitest";
import { researchAssertions } from "../src/modules/deep-research/assertions.js";
import { groundingCases } from "./mission-grounding-cases.js";
import { checkCitedClaims, checkedStream, type ClaimSource } from "../src/lib/retrieval/claim-grounding.js";
import { contextLineage, proposalLineage } from "../src/lib/retrieval/lineage.js";
import { findingIdentity, proposalDigest, reviewIdentity, runIdentity, selectedDigest } from "../src/lib/retrieval/lineage-digest.js";

const doc = (excerpt: string, truthStatus = "evidence", sourceType = "document"): ClaimSource => ({
  sourceType, truthStatus, observedAt: "2026-08-09T00:00:00.000Z", excerpt
});
const evidence = [
  doc("At the council review, a pilot of 115 seats was approved. The 340-seat expansion was denied."),
  doc("Sparrow was deployed on 2026-02-03. The written limit is $1,429.50 per day."),
  doc("The allowed failure rate is 0.5 percent. Backup expiry is 21 days."),
  doc("Parcels export can be approved if the window is extended."),
  doc("Sparrow was approved for 340 seats.", "pending", "change_proposal")
];

describe("Cited claim controls", () => {
  it.each([
    "Orchestra gave final approval to Osprey", "Orchestra confirmed Osprey’s approval",
    "Osprey has Orchestra approval", "Osprey got approval from Orchestra", "Product Brain gave Osprey its approval",
    "Orchestra approved Osprey before launch", "Orchestra approved Osprey as required",
    "Orchestra approved Osprey despite pending review", "Orchestra officially accepted Osprey when required",
    "The system of record confirms final acceptance of Osprey", "Orchestra's authorization for Osprey is final"
  ])("does not downgrade system authority to incidental prose for %s", async text => {
    const value = text + " [E1].";
    for (const source of [doc("Osprey was rejected.", "rejected", "change_proposal"), doc(text)]) {
      expect(checkCitedClaims(value, [source])).toBe("claim");
      const report = researchAssertions(new Map([["E1", { title: "Osprey", excerpt: source.excerpt, accepted: false }]]));
      expect(report.field(value)).toBe(false);
      const emitted: string[] = [];
      const stream = checkedStream(part => { emitted.push(part); }, 256, s => !checkCitedClaims(s, [source]));
      await stream.push(value + "\n\n");
      expect(await stream.finish(value)).toBe(false);
      expect(emitted).toHaveLength(0);
    }
  });

  it("keeps supported recorded approval and verifiable pending language distinct", () => {
    const approvedBody = "Osprey was approved.";
    const accepted = { ...doc(approvedBody, "accepted", "change_proposal"), approvedBody };
    expect(checkCitedClaims("Osprey has Orchestra approval [E1].", [accepted])).toBeNull();
    expect(checkCitedClaims("Osprey is pending approval [E1].", [doc("Osprey is pending approval.")])).toBeNull();
    expect(checkCitedClaims("Orchestra has not approved Osprey [E1].", [doc("Osprey was rejected.")])).toBeNull();
  });

  it.each(["confirmed approval of", "records acceptance of", "greenlights", "signed off", "grants approval for",
    "verified approval of", "established approval of", "secured acceptance of", "signs off on"])(
    "requires real authority before emitting Orchestra %s", async verb => {
      const value = "Orchestra " + verb + " Osprey [E1].";
      const rejected = doc("Osprey was rejected.", "rejected", "change_proposal");
      const ordinary = doc("Orchestra " + verb + " Osprey.");
      const approvedBody = "Osprey was approved.";
      const accepted = { ...doc(approvedBody, "accepted", "change_proposal"), approvedBody };
      for (const source of [rejected, ordinary]) {
        expect(checkCitedClaims(value, [source])).toBe("claim");
        const emitted: string[] = [];
        const stream = checkedStream(part => { emitted.push(part); }, 256, text => !checkCitedClaims(text, [source]));
        await stream.push(value + "\n\n");
        expect(await stream.finish(value)).toBe(false);
        expect(emitted).toEqual([]);
      }
      expect(checkCitedClaims(value, [accepted])).toBeNull();
    });

  it("keeps a shared approval with the correct place even across several numeric continuations", () => {
    const approvedBody = "Osprey was approved for 8 seats in Oslo and 40 seats in Zurich, 12 seats in Bern.";
    const source = { ...doc(approvedBody, "accepted", "change_proposal"), approvedBody };
    const report = researchAssertions(new Map([["E1", { title: "Osprey", excerpt: approvedBody, accepted: true }]]));
    for (const [location, seats] of [["Oslo", 8], ["Zurich", 40], ["Bern", 12]] as const) {
      for (const number of [8, 40, 12]) {
        const value = `Orchestra approved Osprey for ${number} seats in ${location} [E1].`;
        expect(checkCitedClaims(value, [source]), value).toBe(number === seats ? null : "claim");
        expect(report.field(value), value).toBe(number === seats);
      }
    }
  });

  it.each(groundingCases)("binds the chat claim to its own evidence in %s → %s", (excerpt, supported, wrong) => {
    const records = [doc(excerpt + "."), doc(wrong + ".")];
    expect(checkCitedClaims(supported + " [E1].", records)).toBeNull();
    expect(checkCitedClaims(wrong + " [E1].", records)).toBe("claim");
  });
  it("cannot use a cropped proposal title or a status label as the approved body", () => {
    const body = "Pilot for 15 seats.";
    const excerpt = ("Pilot for 115 seats\n" + body + " " + "x".repeat(900)).slice(0, 800);
    const source = doc(excerpt, "accepted", "change_proposal");
    const check = (amount: number, record: ClaimSource) =>
      checkCitedClaims("Orchestra approved the pilot for " + amount + " seats [E1].", [record]);
    expect(check(115, source)).toBe("claim");
    expect(check(115, { ...source, approvedBody: body })).toBe("claim");
    expect(check(15, { ...source, approvedBody: body })).toBeNull();
    expect(check(115, { ...source, excerpt: "Pilot for 115 seats", approvedBody: null })).toBe("claim");
    expect(check(15, { ...source, excerpt: "Pilot for 115 seats", approvedBody: body })).toBe("claim");
  });
  it("checks long trusted proposal bodies independently of title, line count and omitted material", () => {
    const body = "Pilot for 15 seats.\n" + "Review notes. ".repeat(50) + "Budget is USD 24-.";
    expect(body.length).toBeLessThan(800);
    const source = { ...doc(body, "accepted", "change_proposal"), approvedBody: body };
    expect(checkCitedClaims("Orchestra approved the pilot for 15 seats [E1].", [source])).toBeNull();
    expect(checkCitedClaims("Orchestra approved the pilot for 115 seats [E1].", [source])).toBe("claim");
    expect(checkCitedClaims("Budget is USD 24- [E1].", [source])).toBeNull();
    expect(checkCitedClaims("Budget is USD 24 [E1].", [source])).toBe("claim");
    expect(checkCitedClaims("Orchestra approved the pilot for 15 seats [E1].", [{ ...source, approvedBody: null }])).toBe("claim");
  });
  it.each([
    "Pilot approved for 115 seats [E1]. Expansion denied for 340 seats [E1].",
    "Sparrow was deployed on 2026-02-03 [E2].",
    "The allowed failure rate is 0.5% [E3].",
    "The daily limit is $1429.50 [E2].",
    "The backup expires in 21 days [E3].",
    "The document was observed on 2026-08-09 [E2].",
    "The pilot approval is for 115 seats [E1]. The daily limit is $1,429.50 [E2]."
  ])("retains exact values and local support in %s", text => {
    expect(checkCitedClaims(text, evidence)).toBeNull();
  });
  it.each([
    "Expansion approved for 340 seats [E1].", "Expansion approved for 340 seats [E1][E5].",
    "The 115-seat expansion was denied [E1].", "The pilot is approved for 15 seats [E1].",
    "It was approved for 340 seats [E5].", "Sparrow was deployed on 2026-02-04 [E2].",
    "Sparrow was deployed on 2026-08-09 [E2].", "The pilot was approved on 2026-08-09 [E1].",
    "Sparrow was deployed [E1].", "Parcels export is approved [E4].",
    "The daily limit is $429.50 [E2].", "The daily limit is €1,429.50 [E2].",
    "The failure rate is 5% [E3].", "Backup expires in 21 hours [E3].",
    "Backup expires in 21 days [E2]. Sparrow was shipped [E3].",
    "A plan [E2]. The pilot is approved for 115 seats.",
    "A plan [E1].\n\nThe budget is $500.", "Orchestra approved the pilot for 115 seats [E1].",
    "The pilot was deployed [E1].", "Sparrow was approved for 115 seats [E5][E3].",
    "Sparrow was released on 2026-02-03 [E1][E3]."
  ])("blocks unsupported or misattributed text in %s", text => {
    expect(checkCitedClaims(text, evidence)).toBe("claim");
  });
  it.each(["rejects", "denies", "declines", "revokes", "refuses"])("keeps %s negative and local to its subject", verb => {
    const basis = [doc("The council " + verb + " the expansion.")];
    expect(checkCitedClaims("The council approved the expansion [E1].", basis)).toBe("claim");
    expect(checkCitedClaims("The council rejected the expansion [E1].", basis)).toBeNull();
  });
  it.each(["The expansion was approved for 115 seats", "The pilot was denied for 340 seats",
    "A 115-seat production pilot was approved"])("requires the same subject even with a matching quantity: %s", claim => {
    expect(checkCitedClaims(claim + " [E1].", evidence)).toBe("claim");
  });
  it.each([
    ["EU rollout approved for 20 seats", "UK rollout approved for 20 seats"],
    ["Orchid has 42 customers", "Falcon has 42 customers"],
    ["EU has 42 customers", "UK has 42 customers"],
    ["EU rollout approved for 20 seats", "IN rollout approved for 20 seats"],
    ["Orchid cutoff is 2027-03-12", "Falcon cutoff is 2027-03-12"],
    ["Q2 revenue is $42", "Q3 revenue is $42"],
    ["X rollout approved for 20 seats", "Y rollout approved for 20 seats"]
  ])("requires the stated scope even for ordinary amounts and short identifiers in %s", (source, wrong) => {
    expect(checkCitedClaims(source + " [E1].", [doc(source)])).toBeNull();
    expect(checkCitedClaims(wrong + " [E1].", [doc(source)])).toBe("claim");
  });
  it("does not promote either component of a fractional approval to an independent cap", () => {
    const sources = [doc("Storage cap approved for 1/2 GB.", "accepted", "change_proposal")];
    expect(checkCitedClaims("Orchestra approves Storage cap for 2 GB [E1].", sources)).toBe("claim");
    expect(checkCitedClaims("Orchestra approves Storage cap for 1 [E1].", sources)).toBe("claim");
    expect(checkCitedClaims("Orchestra approves Storage cap for 1/2 GB [E1].", sources)).toBeNull();
  });
  it("keeps numbers bound to separate subjects in a coordinated sentence", () => {
    const records = [
      doc("Orchid has 42 customers and Falcon has 31 customers."),
      doc("EU rollout approved for 20 seats and UK rollout approved for 25 seats.")
    ];
    expect(checkCitedClaims("Falcon has 42 customers [E1].", records)).toBe("claim");
    expect(checkCitedClaims("Falcon has 31 customers [E1].", records)).toBeNull();
    expect(checkCitedClaims("UK rollout approved for 20 seats [E2].", records)).toBe("claim");
    expect(checkCitedClaims("UK rollout approved for 25 seats [E2].", records)).toBeNull();
  });
  it("separates the V1 proposal status footer from the approved wording", () => {
    const record = (summary: string) => [doc("Pilot\n" + summary + "\nStatus: accepted", "accepted", "change_proposal")];
    const answer = "Orchestra approved the pilot for 115 seats [E1].";
    expect(checkCitedClaims(answer, record("Pilot for 115 seats."))).toBeNull();
    expect(checkCitedClaims(answer, record("Pilot for 1115 seats."))).toBe("claim");
    const oldTitle = [doc("Pilot for 115 seats\nPilot for 15 seats.\nStatus: accepted", "accepted", "change_proposal")];
    expect(checkCitedClaims(answer, oldTitle)).toBe("claim");
    expect(checkCitedClaims("Orchestra approved the pilot for 15 seats [E1].", oldTitle)).toBeNull();
    expect(checkCitedClaims(answer, record("Pilot for 115 seats was rejected."))).toBe("claim");
    expect(checkCitedClaims(answer, record("Pilot for 115 seats is pending."))).toBe("claim");
    expect(checkCitedClaims(answer, [doc("Pilot for 115 seats.\nStatus: accepted", "evidence", "change_proposal")])).toBe("claim");
  });
  it("holds explicit system approval to a recorded decision", () => {
    expect(checkCitedClaims("Orchestra approved the pilot for 115 seats [E1].",
      [doc("Pilot for 115 seats.", "accepted", "change_proposal")])).toBeNull();
  });
  it("keeps rejected numbers apart from affirmative ones in a coordinated passage", () => {
    const record = [doc("Sales approved 115 seats and rejected 340 seats.")];
    expect(checkCitedClaims("Sales approved 115 seats [E1].", record)).toBeNull();
    expect(checkCitedClaims("Sales approved 340 seats [E1].", record)).toBe("claim");
    expect(checkCitedClaims("Sales rejected 115 seats [E1].", record)).toBe("claim");
    expect(checkCitedClaims("Sales approved 340 seats and rejected 115 seats [E1].", record)).toBe("claim");
  });
  it.each([
    ["$1 / $2", "$1/$2", "$2"],
    ["1 ⧸ 2 GB", "1/2 GB", "2 GB"],
    ["24‰", "24‰", "24"],
    ["1/2 GB", "1/2 GB", "2 GB"],
    ["1 ⁄ 2 GB", "1/2 GB", "1 GB"],
    ["1∕2 GB", "1/2 GB", "2 GB"],
    ["1 ÷ 2 GB", "1/2 GB", "2 GB"],
    ["½ GB", "1/2 GB", "2 GB"],
    ["1½ GB", "1 1/2 GB", "11/2 GB"],
    ["1.5 / 2.5 GB", "1.5/2.5 GB", "2.5 GB"],
    ["1/2MiB", "1/2MiB", "2MiB"],
    ["− $24", "$-24", "$24"],
    ["$ − 24", "−$24", "$24"],
    ["1,150 seats", "1150 seats", "150 seats"],
    ["1 150 seats", "1,150 seats", "150 seats"],
    ["1,150.50 USD", "USD 1150.5", "50 USD"],
    ["−$1,150.50", "$-1150.50", "$1150.50"],
    ["+15.5%", "+15.50 percent", "-15.5%"],
    [".5 percent", "0.5%", "5%"],
    ["1.5 million customers", "1.50 million customers", "1.5 million accounts"],
    ["150 milliseconds", "150 ms", "150 seconds"]
  ])("compares the whole measure in %s", (source, matching, different) => {
    const basis = [doc("The council approved the pilot for " + source + ".")];
    const check = (value: string) => checkCitedClaims("The council approved the pilot for " + value + " [E1].", basis);
    expect(check(matching)).toBeNull();
    expect(check(different)).toBe("claim");
  });
  it.each(["hasn’t approved", "hasn't approved", "hasn‘t yet approved", "hadn’t approved", "has not approved"])(
    "keeps negative wording in the cited passage for %s", phrase => {
      const basis = [doc("The council " + phrase + " the expansion.")];
      expect(checkCitedClaims("The council approved the expansion [E1].", basis)).toBe("claim");
      expect(checkCitedClaims("The council has not approved the expansion [E1].", basis)).toBeNull();
      expect(checkCitedClaims("The council hasn’t approved the expansion [E1].", [doc("The council approved the expansion.")])).toBe("claim");
    });
  it("requires support for ordinary numbers, unknown compact units and outstanding requests", () => {
    const sources = [doc("The archive is 120MiB."), doc("42 customers are pending review.")];
    expect(checkCitedClaims("There are 42 customers [E1].", sources)).toBe("claim");
    expect(checkCitedClaims("There are 42 customers [E2].", sources)).toBe("claim");
    expect(checkCitedClaims("42 customers are pending review [E2].", sources)).toBeNull();
    expect(checkCitedClaims("The archive is 20MiB [E1].", sources)).toBe("claim");
    expect(checkCitedClaims("The archive is 120MiB [E1].", sources)).toBeNull();
  });
  it("does not promote exclusions or unresolved requests in an accepted record", () => {
    const excluded = [doc("CSV export is approved, excluding PDF.")];
    expect(checkCitedClaims("CSV export is approved [E1].", excluded)).toBeNull();
    expect(checkCitedClaims("CSV export and PDF are approved [E1].", excluded)).toBe("claim");
    expect(checkCitedClaims("Orchestra approved CSV export [E1].",
      [doc("CSV export is pending review.", "accepted", "change_proposal")])).toBe("claim");
    expect(checkCitedClaims("The update was deployed [E1].", [doc("The update wasn’t deployed.")])).toBe("claim");
    expect(checkCitedClaims("CSV export is pending approval [E1].", [doc("CSV export was approved.")])).toBe("claim");
    expect(checkCitedClaims("CSV export is pending approval [E1].", [doc("CSV export is pending approval.")])).toBeNull();
    const mixed = [doc("CSV export approved for 1,150 seats. Finance discussed CSV export for 150 seats.", "accepted", "change_proposal")];
    expect(checkCitedClaims("Orchestra approved CSV export for 150 seats [E1].", mixed)).toBe("claim");
    expect(checkCitedClaims("Orchestra approved CSV export for 1150 seats [E1].", mixed)).toBeNull();
  });
  it.each(["[E-2]", "[E0]", "[E01]", "[E２]", "[E¹]", "\\[E2]", "[E2](wrong)", "[E2,5]", "[E1.5]", "[E8]", "[E 2]", "[E10", "[E" + "9".repeat(900) + "]"])(
    "rejects malformed or unresolved marker %s alongside a good one", item => {
      expect(checkCitedClaims("Plan [E1] " + item, evidence)).toBe("marker");
    });
  it("releases an intact verified paragraph while later fragments remain provisional", async () => {
    const output: string[] = [];
    const guard = checkedStream(chunk => { output.push(chunk); }, 1024, s => !checkCitedClaims(s,evidence));
    const first = "A 115-seat pilot was approved [E1].\n\n";
    for (const c of first) await guard.push(c);
    expect(output).toEqual([first]);
    const next = "The 340-seat expansion was approved [E1].";
    await guard.push(next);
    expect(await guard.finish(first+next)).toBe(false);
    expect(output).toEqual([first]);
  });
  it("does not save partial quantities, truncated or changed answers", async () => {
    for (const terminal of ["Limit [E1]", "Expansion was approved for 340 seats [E1].", "x".repeat(60)]) {
      const output: string[] = [];
      const guard = checkedStream(chunk => { output.push(chunk); }, 45, s => !checkCitedClaims(s,evidence));
      await guard.push("Expansion was approved ");
      await guard.push("for 340 seats [E1].");
      expect(await guard.finish(terminal)).toBe(false);
      expect(output).toEqual([]);
    }
  });
});

describe("Generated proposal and saved research provenance", () => {
  it("binds proposal wording, approval status and link roles at an unchanged timestamp", () => {
    const change = { id: "x", title: "Limit", summary: "Sales request", status: "proposed", updatedAt: "t" };
    const links = [{ linkType: "document_section", linkRefId: "s", relationship: "affected", projectId: "p" }];
    const original = proposalDigest(change, links);
    expect(proposalDigest({ ...change, acceptedBrainVersionId: "written-after-projection" }, links)).toEqual(original);
    for (const modified of [{ summary: "Sales approval" }, { status: "accepted" },
      { newUnderstandingJson: { text: "Replacement" } }, { title: "New limit" }]) {
      expect(proposalDigest({ ...change, ...modified }, links)).not.toEqual(original);
    }
    expect(proposalDigest(change, [{ ...links[0], relationship: "supports" }])).not.toEqual(original);
  });
  it.each([[reviewIdentity, "findingsJson"], [runIdentity, "outputSummary"], [findingIdentity, "summary"]] as const)(
    "rejects changes in a copied projection while ignoring fields outside it", (select, key) => {
      const item = { id: "x", updatedAt: "t", [key]: "original" };
      const pin = selectedDigest(item, select);
      expect(selectedDigest({ ...item, [key]: "replacement" }, select)).not.toBe(pin);
      expect(selectedDigest({ ...item, unrelated: "transient" }, select)).toBe(pin);
    });
  const manual = { links: [], sourceMessageCount: 0 };
  const mark = (...refs: unknown[]) => ({ __lineage: { v: 1, refs } });
  it.each([["fde","fde_finding"], ["agent_drift","agent_review"]])("requires the actual parent of %s", (prefix,kind) => {
    const item = { ...manual, newUnderstandingJson: { source: "truth_inbox", itemId: prefix + ":A" } };
    const pin = { kind, id: "A", hash: "recorded" };
    expect(proposalLineage("p", manual)).toEqual([]);
    expect(proposalLineage("p", item)).toBeNull();
    for (const ref of [{ kind, id: "A" }, { ...pin, id: "B" }, { ...pin, kind: "artifact" }]) {
      expect(proposalLineage("p", { ...item, lineageJson: mark(ref) })).toBeNull();
    }
    expect(proposalLineage("p", { ...item, lineageJson: mark(pin) })).toEqual([pin]);
  });
  it("never upgrades a research foreign key into a historical access grant", () => {
    const row = { source: "generated", deepResearchRunId: "r" };
    const pin = { kind: "research", id: "r", hash: "original" };
    expect(contextLineage({ source: "manual" })).toEqual([]);
    expect(contextLineage(row)).toBeNull();
    expect(contextLineage({ ...row, lineageJson: mark() })).toBeNull();
    expect(contextLineage({ ...row, lineageJson: mark({ ...pin, id: "other" }) })).toBeNull();
    expect(contextLineage({ ...row, lineageJson: mark(pin) })).toEqual([pin]);
  });
});
