import { describe, expect, it } from "vitest";
import { buildDeepResearchEvidencePack } from "../src/modules/deep-research/evidence.js";
import { assertDeepResearchDocumentEvidence, collectExplicitDeepResearchSourceCards, mergeDeepResearchCards } from "../src/modules/deep-research/service.js";

describe("Deep Research evidence coverage", () => {
  it("loads current chunks of an explicitly named document independently of summary retrieval", async () => {
    const prisma = {
      document: { findMany: async (args: any) => {
        expect(args.where).toMatchObject({ projectId: "project", archivedAt: null });
        return [{ id: "doc", title: "Northstar-Launch-PRD", currentVersionId: "version" }];
      } },
      documentChunk: { findMany: async (args: any) => {
        expect(args.where).toMatchObject({ projectId: "project", documentVersionId: { in: ["version"] } });
        const row = { id: "chunk", content: "CSV fields: item_id, title, owner, status.", parseRevision: 2,
          documentVersionId: "version", documentVersion: { parseRevision: 2, document: { id: "doc", title: "Northstar-Launch-PRD" } },
          section: { anchorId: "requirements" } };
        return [row, { ...row, id: "stale", parseRevision: 1 }];
      } }
    };
    const cards = await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project",
      "Audit Northstar-Launch-PRD launch readiness", new Set(["docs"]));
    expect(cards).toHaveLength(1);
    expect(cards[0].excerpt).toContain("item_id, title, owner, status");
    expect(cards[0].openTarget?.targetRef).toMatchObject({ documentId: "doc", anchorId: "requirements" });
    expect(await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project", "Audit another PRD", new Set(["docs"]))).toEqual([]);
  });
  it("does not replace source text with a short contextual retrieval summary", () => {
    const content = "CSV fields: item_id, title, owner, status. Empty projects return column headers without invented rows.";
    const pack = buildDeepResearchEvidencePack({
      candidates: [{ id: "source", sourceType: "document_chunk", domain: "document_chunks",
        content, contextualContent: "Northstar PRD. Introduction. Synthetic demo.", label: "Northstar PRD", score: 1,
        sourcePrecedence: "source_evidence" } as any],
      userQuery: "Audit CSV fields and empty-project behavior", recentHistory: [],
      budget: { maxContextTokens: 12000, maxHistoryTurns: 0, rerankTopK: 8, maxEvidenceItems: 8 }
    });
    expect(pack.evidenceCards[0].excerpt).toContain(content);
  });
  it("preserves document identity when a current chunk has no section anchor", async () => {
    const prisma = {
      document: { findMany: async () => [{ id: "doc", title: "Delivery PRD", currentVersionId: "version" }] },
      documentChunk: { findMany: async () => [{ id: "chunk", content: "Product Lead: Maya.", parseRevision: 2,
        documentVersionId: "version", documentVersion: { parseRevision: 2, document: { id: "doc", title: "Delivery PRD" } }, section: null }] }
    };
    const cards = await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project", "Audit Delivery PRD", new Set(["docs"]));
    expect(cards[0].openTarget).toEqual({ targetType: "document", targetRef: { documentId: "doc", documentVersionId: "version" } });
  });
  it("reserves relevant evidence from each named document before applying the card cap", async () => {
    const documents = [
      { id: "alpha", title: "Alpha PRD", currentVersionId: "alpha-version" },
      { id: "beta", title: "Beta PRD", currentVersionId: "beta-version" }
    ];
    const prisma = {
      document: { findMany: async () => documents },
      documentChunk: { findMany: async (args: any) => {
        expect(args.take).toBe(40);
        const document = documents.find(doc => args.where.documentVersionId.in.includes(doc.currentVersionId))!;
        return Array.from({ length: 12 }, (_, index) => ({ id: `${document.id}-${index}`,
          content: index === 11 ? `Budget owner: ${document.id}.` : "Introduction and project overview.",
          parseRevision: 2, documentVersionId: document.currentVersionId,
          documentVersion: { parseRevision: 2, document }, section: null }));
      } }
    };
    const focus = "Compare the budget owner in Alpha PRD and Beta PRD";
    const cards = await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project", focus, new Set(["docs"]));
    expect(cards).toHaveLength(8);
    expect(cards.slice(0, 2).map(card => card.excerpt)).toEqual(["Budget owner: alpha.", "Budget owner: beta."]);
    const merged = mergeDeepResearchCards(Array.from({ length: 8 }, (_, index) => ({ ...cards[0], evidenceId: `ranked-${index}`, citationRef: { type: "document_chunk", id: `ranked-${index}` }, excerpt: `${focus} budget owner` })), cards, 2, focus);
    expect(new Set(merged.map(card => card.openTarget?.targetRef.documentId))).toEqual(new Set(["alpha", "beta"]));
  });
  it("keeps both requested documents ahead of stronger topical notes while reserving other domains", async () => {
    const focus = "Compare Amber Pilot and Indigo Pilot budget limits";
    const documents = ["Amber Pilot", "Indigo Pilot"].map((title, i) => ({ title, id: `pilot-${i}`, currentVersionId: `v-${i}` }));
    const prisma = {
      document: { findMany: async () => documents },
      documentChunk: { findMany: async (args: any) => {
        const doc = documents.find(row => row.currentVersionId === args.where.documentVersionId.in[0])!;
        return [{ id: doc.id, content: doc.id === "pilot-0" ? "$24 limit" : "$30 limit", parseRevision: 1,
          documentVersionId: doc.currentVersionId, documentVersion: { parseRevision: 1, document: doc }, section: null }];
      } }
    };
    const required = new Set<string>();
    const named = await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project", focus, new Set(["docs"]), required);
    const notes = Array.from({ length: 14 }, (_, i) => ({
      ...named[0], title: `Meeting notes ${i}`, excerpt: focus + " next week.", confidence: 0.75, evidenceId: `note-${i}`,
      whySelected: "Topical current uploaded-document source text", citationRef: { type: "document_chunk", id: `note-${i}` },
      openTarget: { targetType: "document", targetRef: { documentId: `notes-${i}` } }
    }));
    const explicit = [...notes, ...named];
    for (const limit of [2, 3, 10]) {
      const cards = mergeDeepResearchCards([], explicit, limit, focus);
      expect(cards.map(row => row.title)).toEqual(expect.arrayContaining(documents.map(doc => doc.title)));
      expect(cards).toHaveLength(limit);
    }
    expect(required).toEqual(new Set(["pilot-0", "pilot-1"]));
    const slack = { ...notes[0], evidenceId: "slack", sourceType: "communication_message",
      citationRef: { type: "message", id: "slack" }, openTarget: undefined };
    const sources = new Set(["docs", "slack"]);
    const mixed = mergeDeepResearchCards([slack], explicit, 3, focus, required);
    expect(mixed.map(row => row.evidenceId).sort()).toEqual(["document:pilot-0", "document:pilot-1", "slack"]);
    expect(() => assertDeepResearchDocumentEvidence(mixed, sources, required)).not.toThrow();
    expect(() => assertDeepResearchDocumentEvidence(mergeDeepResearchCards([slack], explicit, 2, focus, required),
      sources, required)).toThrow(/every named document/i);
  });

  it("resolves an omitted file extension and requires each quoted file even without a matching current row", async () => {
    const docs = [{ id: "arch", title: "North pier.pdf", currentVersionId: "v-a" },
      { id: "budget", title: "Quay", currentVersionId: "v-b" }];
    const prisma = {
      document: { findMany: async () => docs },
      documentChunk: { findMany: async (args: any) => docs.filter(doc => args.where.documentVersionId.in.includes(doc.currentVersionId))
        .map(doc => ({ id: doc.id, content: "The estimate changed.", parseRevision: 1,
          documentVersionId: doc.currentVersionId, documentVersion: { parseRevision: 1, document: doc }, section: null })) }
    };
    const requested = new Set<string>();
    const load = (focus: string) => collectExplicitDeepResearchSourceCards(prisma as any, {} as any,
      "project", focus, new Set(["docs"]), requested);
    const cards = await load('Compare the documents “North pier” and "Quay" with the meeting notes');
    expect(requested).toEqual(new Set(["arch", "budget"]));
    expect(() => assertDeepResearchDocumentEvidence(cards.filter(row => row.openTarget?.targetRef.documentId === "budget"),
      new Set(["docs"]), requested)).toThrow(/every named document/i);
    await expect(load('Compare the files "North pier.docx" and "Quay"')).rejects.toMatchObject({ code: "deep_research_named_coverage_incomplete" });
    await expect(load('Compare the documents "North pier" and "West basin"')).rejects.toMatchObject({ code: "deep_research_named_coverage_incomplete" });
    for (const question of [
      'Compare "North pier.pdf" and "Missing budget.pdf"',
      'Compare files "North pier.pdf" and "North-pier.pdf"',
      'Compare files "North pier" and "North pier.pdf"',
      'Compare “North pier.pdf” and “Quay.xlsx”'
    ]) {
      await expect(load(question)).rejects.toMatchObject({ code: "deep_research_named_coverage_incomplete" });
    }
    docs.push({ id: "plain", title: "North pier", currentVersionId: "v-c" });
    requested.clear();
    await load('Compare the files "North pier" and "North pier.pdf"');
    expect(requested).toEqual(new Set(["arch", "plain"]));
    requested.clear();
    await load('Compare the files "North pier.pdf" and "Quay"');
    expect(requested).toEqual(new Set(["arch", "budget"]));
    await expect(load('Compare the phrases "left" and "right" in the notes')).resolves.toBeDefined();
    await expect(load('Read the document "North pier" for the term "budget"')).resolves.toBeDefined();
  });

  it("reports incomplete named coverage even when an unreadable or empty source has topical substitutes", async () => {
    const focus = 'Compare "Café" and Azure Grid with the pilot handbook';
    const documents = ["Cafe\u0301", "Azure Grid", "Pilot Hand"].map((title, i) => ({ id: `id-${i}`, title, currentVersionId: `v-${i}` }));
    const required = new Set<string>();
    const prisma = {
      document: { findMany: async () => documents },
      documentChunk: { findMany: async (args: any) => {
        if (!args.where.documentVersionId.in.includes("v-1")) return [];
        return [{ id: "chunk", content: "$30 limit", parseRevision: 1, documentVersionId: "v-1",
          documentVersion: { parseRevision: 1, document: documents[1] }, section: null }];
      } }
    };
    const cards = await collectExplicitDeepResearchSourceCards(prisma as any, {} as any, "project", focus, new Set(["docs"]), required);
    expect(required).toEqual(new Set(["id-0", "id-1"]));
    expect(cards).toHaveLength(1);
    expect(() => assertDeepResearchDocumentEvidence(cards, new Set(["docs"]), required)).toThrow(/every named document/i);
    const blank = { ...cards[0], excerpt: " ", openTarget: { targetType: "document", targetRef: { documentId: "id-0" } } };
    expect(() => assertDeepResearchDocumentEvidence([...cards, blank], new Set(["docs"]), required)).toThrow(/every named document/i);
  });

  it("retains owners beyond the interactive chat excerpt boundary", () => {
    const content = "PRD introduction. ".repeat(60) + "Product Lead: Maya Reddy. Backend Lead: Devraj Patel. Non-goals: no provider writes.";
    const pack = buildDeepResearchEvidencePack({
      candidates: [{ id: "chunk", sourceType: "document_chunk", domain: "document_chunks", content, label: "Delivery PRD", score: 1, sourcePrecedence: "supporting_context" } as any],
      userQuery: "Identify the Product Lead, Backend Lead and non-goals in Delivery PRD", recentHistory: [],
      budget: { maxContextTokens: 12000, maxHistoryTurns: 0, rerankTopK: 8, maxEvidenceExcerptChars: 900, maxEvidenceItems: 8 }
    });
    expect(pack.evidenceCards[0].excerpt).toContain("Maya Reddy");
    expect(pack.evidenceCards[0].excerpt).toContain("Devraj Patel");
  });
  it("still bounds large evidence excerpts", () => {
    const pack = buildDeepResearchEvidencePack({
      candidates: [{ id: "chunk", sourceType: "document_chunk", domain: "document_chunks", content: "x".repeat(10000), label: "PRD", score: 1 } as any],
      userQuery: "Review PRD", recentHistory: [],
      budget: { maxContextTokens: 12000, maxHistoryTurns: 0, rerankTopK: 8, maxEvidenceExcerptChars: 900 }
    });
    expect(pack.evidenceCards[0].excerpt.length).toBeLessThanOrEqual(4000);
  });
});
