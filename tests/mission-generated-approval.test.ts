import { afterEach, describe, expect, it, vi } from "vitest";
import { applyDraftDecision } from "../src/modules/changes/decision-draft.js";
import { bindRevision, revisionRef, validRevisionBody } from "../src/lib/retrieval/revision-identity.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { readLineage } from "../src/lib/retrieval/lineage.js";

const clock = Date.parse("2026-12-12T00:00:00.000Z");
const projectId = "project", sectionKey = "overview", sectionLabel = "Overview";
const brainId = "11111111-1111-4111-8111-111111111111";
const seal = (refs: { kind: string; id: string; hash?: string }[]) => ({ __lineage: { v: 1, refs } });
const understanding = (content: string) => ({ sectionKey, sectionLabel, content });

// Exercise actual approval, source resolution and receipt code. Only the
// relational reads and writes are fakes. Concurrent writes use PostgreSQL in
// the separate mission-decisions fixture.
function staged(priorTime: number | null) {
  const brain = { id: brainId, projectId, status: "accepted", payloadJson: seal([]) };
  const brainPin = { kind: "artifact", id: brainId, hash: lineageDigest(brain.payloadJson) };
  const publication = { id: "live", projectId, status: "accepted", payloadJson: {
    generatedFromProductBrainId: brainId, sourceRefs: [], ...seal([brainPin]),
    sections: [{ ...understanding("Published"), type: "body", anchorId: "overview", sourceRefs: [] }]
  } };
  const publicationPin = { kind: "artifact", id: publication.id, hash: lineageDigest(publication.payloadJson) };
  const change = { projectId, links: [], sourceMessageCount: 0, impactSummaryJson: { changeSource: "live_doc_edit" } };
  const approval = { ...change, id: "decision", title: "Prior", status: "accepted", acceptedBy: "manager",
    acceptedAt: new Date(clock), newUnderstandingJson: understanding("Earlier"), lineageJson: seal([brainPin]) };
  const prior = { ...bindRevision({ id: "prior", projectId, sectionKey, documentSectionId: null,
    actorUserId: "manager", proposalId: approval.id, eventType: "proposal_accepted", nextContent: "Earlier",
    createdAt: new Date(priorTime ?? clock), artifactVersionId: publication.id, lineageJson: seal([publicationPin, brainPin]) }),
    proposal: approval, draft: null };
  const overlay = priorTime === null ? [] : [revisionRef(prior as unknown as Parameters<typeof revisionRef>[0])];
  const draft = { id: "draft", projectId, sectionKey, sectionLabel, linkedProposalId: "next", status: "needs_review",
    documentSectionId: null, sourceDocumentId: null, sourceDocumentVersionId: null, artifactVersionId: publication.id,
    baseContent: priorTime === null ? "Published" : "Earlier", proposedContent: "New",
    lineageJson: seal([publicationPin, brainPin, ...overlay]) };
  const proposal = { ...change, id: "next", status: "needs_review", oldUnderstandingJson: understanding(draft.baseContent),
    newUnderstandingJson: understanding("New"), lineageJson: seal([brainPin, ...overlay]) };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    project: { findUnique: vi.fn().mockResolvedValue({ orgId: "org" }) },
    projectMember: { findFirst: vi.fn().mockResolvedValue({ projectRole: "manager", project: { orgId: "org" } }) },
    artifactVersion: { findFirst: vi.fn().mockResolvedValue(publication),
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        [brain, publication].filter(row => where.id.in.includes(row.id)) },
    specChangeProposal: { findMany: vi.fn().mockResolvedValue([approval]) },
    liveDocSectionDraft: { findFirst: vi.fn().mockResolvedValue(draft), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    liveDocSectionRevision: { findMany: vi.fn().mockResolvedValue(priorTime === null ? [] : [prior]), upsert: vi.fn() }
  };
  const accept = () => applyDraftDecision(tx as never, proposal as never, "manager", "accepted");
  return { draft, proposal, prior, publication, tx, accept };
}

afterEach(() => vi.restoreAllMocks());
describe("Generated section approval order", () => {
  it.each([null, clock - 1, clock, clock + 90_000])("orders a new approval after %s", async priorTime => {
    vi.spyOn(Date, "now").mockReturnValue(clock);
    const { accept, tx } = staged(priorTime);
    await expect(accept()).resolves.toBe(true);
    expect(tx.liveDocSectionDraft.updateMany).toHaveBeenCalledBefore(tx.$queryRaw);
    expect(tx.$queryRaw).toHaveBeenCalledBefore(tx.artifactVersion.findFirst);
    expect(tx.artifactVersion.findFirst).toHaveBeenCalledBefore(tx.liveDocSectionRevision.findMany);
    const write = tx.liveDocSectionRevision.upsert.mock.calls[0][0].create;
    expect(validRevisionBody(write)).toBe(true);
    expect(write.createdAt.getTime()).toBe(Math.max(clock, (priorTime ?? 0) + 1));
    expect(write.previousContent).toBe(priorTime === null ? "Published" : "Earlier");
    expect(readLineage(write.lineageJson)?.some(ref => ref.kind === "revision" && ref.id === "prior")).toBe(priorTime !== null);
  });

  it.each(["hidden prior", "wrong base", "missing draft pin", "missing proposal pin", "new publication",
    "changed publication", "ambiguous section", "detached draft"])("withholds the edit on %s", async failure => {
    const { accept, tx, draft, prior, proposal, publication } = staged(clock);
    if (failure === "hidden prior") prior.nextContent = "Changed";
    if (failure === "wrong base") draft.baseContent = proposal.oldUnderstandingJson.content = "Published";
    if (failure === "missing draft pin") draft.lineageJson.__lineage.refs.pop();
    if (failure === "missing proposal pin") proposal.lineageJson.__lineage.refs.pop();
    if (failure === "new publication") tx.artifactVersion.findFirst.mockResolvedValue({ ...publication, id: "new" });
    if (failure === "changed publication") publication.payloadJson.sections[0].content = "Changed";
    if (failure === "ambiguous section") {
      publication.payloadJson.sections.push({ ...publication.payloadJson.sections[0] });
      draft.lineageJson.__lineage.refs[0].hash = lineageDigest(publication.payloadJson);
    }
    if (failure === "detached draft") tx.liveDocSectionDraft.updateMany.mockResolvedValue({ count: 0 });
    await expect(accept()).rejects.toMatchObject({
      code: failure === "hidden prior" ? "source_access_changed" : "live_doc_draft_changed"
    });
    expect(tx.liveDocSectionRevision.upsert).not.toHaveBeenCalled();
  });
});
