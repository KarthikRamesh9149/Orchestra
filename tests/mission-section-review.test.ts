import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { readLineage } from "../src/lib/retrieval/lineage.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { bindRevision, revisionRef } from "../src/lib/retrieval/revision-identity.js";
import { readSectionOverlay } from "../src/modules/changes/decision-draft.js";
import { proposalReviewDigest, type ProposalWithEvidence } from "../src/modules/changes/decision-snapshot.js";
import { requireReviewedSection, sealProposalReview } from "../src/modules/changes/manual-section-review.js";

const projectId = "project", actor = "manager";
const passage = { id: "section", documentVersionId: "version", parseRevision: 2, anchorId: "start", normalizedText: "Base" };
const sectionPin = { kind: "document_section", id: passage.id, hash: passage.documentVersionId, revision: 2 };
const versionPin = { kind: "document_version", id: passage.documentVersionId, hash: "source", revision: 2 };
const passagePin = { kind: "document_passage", id: passage.id, hash: lineageDigest(passage), revision: 2 };
const links = [{ linkType: "document_section", linkRefId: passage.id }];
const proposal = { links, newUnderstandingJson: { text: "Proposed" } };
const conflict = { statusCode: 409, code: "proposal_section_changed" };

// Keep the real visibility checks, revision receipts, transitive seals and
// review digest. Supply only the Prisma rows for a section and its last edit.
function fixture(priorId?: string, text = "Approved", tick = 1) {
  const legacy = { id: "accepted", projectId, status: "accepted", acceptedAt: new Date(1), acceptedBy: actor,
    title: "Previous", sourceMessageCount: 0, links, newUnderstandingJson: { text },
    lineageJson: { __lineage: { v: 1, refs: [sectionPin, versionPin] } } };
  const prior = { ...bindRevision({
    id: priorId ?? "unused", createdAt: new Date(tick), sectionKey: "doc:" + passage.id,
    eventType: "proposal_accepted", actorUserId: actor, proposalId: legacy.id, projectId,
    sourceDocumentVersionId: passage.documentVersionId, documentSectionId: passage.id,
    nextContent: text, previousContent: passage.normalizedText,
    lineageJson: { __lineage: { v: 1, refs: [sectionPin, versionPin, passagePin] } }
  }), proposal: legacy, draft: null };
  const section = { ...passage, documentVersion: { documentId: "doc" } };
  const db = {
    project: { findUnique: vi.fn().mockResolvedValue({ orgId: "org" }) },
    projectMember: { findFirst: vi.fn().mockResolvedValue({ projectRole: "manager", project: { orgId: "org" } }) },
    documentSection: { findFirst: vi.fn().mockResolvedValue(section), findMany: vi.fn().mockResolvedValue([passage]) },
    documentVersion: { findMany: vi.fn().mockResolvedValue([{ id: passage.documentVersionId, parseRevision: 2,
      checksumSha256: versionPin.hash, document: { currentVersionId: passage.documentVersionId } }]) },
    liveDocSectionRevision: { findMany: vi.fn().mockResolvedValue(priorId ? [prior] : []) },
    specChangeProposal: { findMany: vi.fn().mockResolvedValue([legacy]) }
  };
  const tx = db as unknown as Prisma.TransactionClient;
  const current = () => readSectionOverlay(tx, projectId, actor, passage.id);
  const prepare = (oldUnderstandingJson?: object) =>
    sealProposalReview(tx, projectId, actor, { ...proposal, oldUnderstandingJson }, [sectionPin]);
  return { tx, db, current, prepare, prior, legacy };
}

describe("Manual section review", () => {
  it("pins the displayed passage without requiring a caller-supplied base", async () => {
    const { prepare, current } = fixture();
    const review = await prepare();
    expect(review.oldUnderstandingJson).toEqual({ documentSectionId: passage.id, content: "Base", revisionId: null });
    expect(readLineage(review.lineageJson)).toContainEqual(passagePin);
    const snapshot = await current();
    expect(() => requireReviewedSection(review, snapshot)).not.toThrow();
    snapshot.section.anchorId = "different";
    expect(() => requireReviewedSection(review, snapshot)).toThrowError(expect.objectContaining(conflict));
  });

  it.each([{ text: "Stale" }, { content: "Stale" }, { requirement: "Stale" }, { revisionId: "forged" },
    { sectionKey: "doc:other" }, { documentSectionId: "other" }, { text: "Base", content: "Stale" }])
  ("rejects mismatched explicit old wording or identity %o", async old => {
    await expect(fixture().prepare(old)).rejects.toMatchObject(conflict);
  });

  it("binds the effective revision separately from its ancestors and checks both ID and digest", async () => {
    const { prepare, current, prior, legacy } = fixture("first", "Base");
    const before = structuredClone(legacy);
    const review = await prepare({ text: "Base" });
    expect(review.oldUnderstandingJson).toMatchObject({ revisionId: "first", documentSectionId: passage.id, content: "Base" });
    const pins = readLineage(review.lineageJson);
    expect(pins).toContainEqual(passagePin);
    expect(pins).toContainEqual(revisionRef(prior as unknown as Parameters<typeof revisionRef>[0]));
    const snapshot = await current();
    expect(() => requireReviewedSection(review, snapshot)).not.toThrow();
    expect(legacy).toEqual(before);
    for (const changed of [fixture(), fixture("second", "Base"), fixture("first", "Base", 2), fixture("first", "Changed")]) {
      const next = await changed.current();
      expect(() => requireReviewedSection(review, next)).toThrowError(expect.objectContaining(conflict));
    }
  });

  it("rejects an unbound pending edit and an identical restoration under a different approval", async () => {
    const { prepare, current } = fixture();
    const review = await prepare();
    const original = await current();
    const restored = await fixture("return", "Base").current();
    expect(() => requireReviewedSection(review, restored)).toThrowError(expect.objectContaining(conflict));
    for (const incomplete of [
      { ...review, oldUnderstandingJson: { content: "Base" } },
      { ...review, lineageJson: null },
      { ...review, lineageJson: { __lineage: { v: 1, refs: [sectionPin, versionPin] } } },
      { ...review, lineageJson: { __lineage: { v: 1, refs: [passagePin, passagePin] } } }
    ]) expect(() => requireReviewedSection(incomplete, original)).toThrowError(expect.objectContaining(conflict));
  });

  it("includes the selected base and exact seal in the existing review digest", async () => {
    const review = await fixture("prior", "Base").prepare();
    const digest = (changes = {}) => proposalReviewDigest({
      ...proposal, ...review, ...changes, projectId, id: "candidate", status: "needs_review", decisionRecord: null
    } as unknown as ProposalWithEvidence);
    expect(digest()).not.toBe(digest({ oldUnderstandingJson: { ...review.oldUnderstandingJson, revisionId: null } }));
    expect(digest()).not.toBe(digest({ lineageJson: { __lineage: { v: 1, refs: [sectionPin] } } }));
  });

  it("keeps non-replacements and structured drafts on their existing review paths", async () => {
    const { tx, db } = fixture();
    for (const wording of [{ newUnderstandingJson: { statement: "Decision" } },
      { impactSummaryJson: { changeSource: "live_doc_edit" } }, { newUnderstandingJson: { text: "A", content: "B" } }]) {
      const old = { text: "Description" };
      const result = await sealProposalReview(tx, projectId, actor,
        { ...proposal, ...wording, oldUnderstandingJson: old }, [sectionPin]);
      expect(result.oldUnderstandingJson).toEqual(old);
      expect(readLineage(result.lineageJson)).not.toContainEqual(passagePin);
    }
    expect(db.documentSection.findFirst).not.toHaveBeenCalled();
  });
});
