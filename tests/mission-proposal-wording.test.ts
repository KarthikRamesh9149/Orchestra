import { describe, it, expect } from "vitest";
import { SocratesService } from "../src/modules/socrates/service.js";
import { AgentContextPackService } from "../src/modules/agent-context/service.js";
import { hybridRetrieve } from "../src/lib/retrieval/hybrid.js";
import { loadLinkedEvidenceForCandidates } from "../src/lib/retrieval/brain-evidence.js";
import { authorizeLineage, bindAnswerWording, sealLineage, type Lineage } from "../src/lib/retrieval/lineage.js";
import { assertAnswerCurrent, visibleMessages } from "../src/modules/socrates/answer-access.js";
import { SocratesFeedbackService } from "../src/modules/socrates/feedback.service.js";
import { lineageDigest } from "../src/lib/retrieval/lineage-digest.js";
import { activeAgentMember } from "./agent-lineage.fixture.js";

const projectId = "65555555-5555-4555-8555-555555555555";
const orgId = "15555555-5555-4555-8555-555555555555";
const actor = "25555555-5555-4555-8555-555555555555";
const approved = "Require five reviewers.";
const summary = "Require two reviewers.";
const accepted = { id: "35555555-5555-4555-8555-555555555555", title: "Review policy", status: "accepted", projectId,
  acceptedBy: actor, acceptedAt: new Date(), summary, proposalType: "decision_change", links: [], sourceMessageCount: 0,
  newUnderstandingJson: { statement: approved } };
const conflict = { ...accepted, id: "45555555-5555-4555-8555-555555555555", newUnderstandingJson: { statement: approved, wording: summary } };
const pending = { ...accepted, id: "55555555-5555-4555-8555-555555555555", status: "needs_review", acceptedAt: null, acceptedBy: null };
const many = { findMany: async () => [] };
const db = {
  projectMember: activeAgentMember(orgId), specChangeProposal: { findMany: async ({ where }: any) =>
    [accepted, conflict, pending].filter(row => !where.id?.in || where.id.in.includes(row.id)) },
  documentSection: many, specChangeLink: many, brainNode: many, communicationMessage: many,
  decisionRecord: { findMany: async () => [{ ...accepted, id: "45555555-5555-4555-8555-555555555556", statement: "Independent statement." }] },
  artifactVersion: { findFirst: async () => null }, dashboardSnapshot: { findFirst: async () => null }
};
const preflight = () => Object.assign(Object.create(AgentContextPackService.prototype), { prisma: db, env: {} });
const chat = Object.assign(Object.create(SocratesService.prototype), { env: {} });

const approvalPin = { kind: "change_proposal", id: accepted.id };
const assistant = (id: string, seal: Lineage, content: string) => ({
  id, role: "assistant", content, responseStatus: "completed", session: { project: { orgId } },
  citations: [], feedback: [], openTargets: [], answerPayloadJson: { __lineage: seal, answer_md: content }
});

describe("proposal wording in saved assistant answers", () => {
  it("separates otherwise identical pins across answers, descendants and ordinary user questions", async () => {
    const seal = await sealLineage(db as any, projectId, actor, [approvalPin]);
    const current = bindAnswerWording(seal, [{ id: accepted.id, body: approved }]);
    const wrong = bindAnswerWording(seal, [{ id: accepted.id, body: summary }]);
    const rows = [
      assistant("current", JSON.parse(JSON.stringify(current)), approved),
      assistant("stale", seal, summary), assistant("wrong", wrong, summary),
      { id: "original", role: "user", content: summary, answerPayloadJson: null },
      assistant("missing", bindAnswerWording(seal), summary)
    ];
    const store = { ...db, socratesMessage: { findMany: async ({ where }: any) => rows.filter(row => where.id.in.includes(row.id)) } } as any;
    await expect(assertAnswerCurrent(store, projectId, actor, wrong)).rejects.toThrow();
    await expect(assertAnswerCurrent(store, projectId, actor, current)).resolves.toBeUndefined();
    await expect(visibleMessages(store, projectId, actor, rows)).resolves.toEqual([true, false, false, true, false]);
    const groups = rows.map(row => [{ kind: "socrates_message", id: row.id }]);
    await expect(authorizeLineage(store, projectId, actor, groups)).resolves.toEqual([true, false, false, true, false]);
    const inherited = bindAnswerWording(await sealLineage(store, projectId, actor, groups[0]));
    await expect(assertAnswerCurrent(store, projectId, actor, inherited)).resolves.toBeUndefined();
    await expect(sealLineage(store, projectId, actor, groups[1])).rejects.toThrow();
    expect(() => bindAnswerWording(seal, [{ id: accepted.id, body: approved }, { id: accepted.id, body: summary }])).toThrow();
    expect(() => bindAnswerWording(seal, [{ id: conflict.id, body: approved }])).toThrow();
  });

  it("withholds stale history, resumed deltas and feedback while preserving the user transcript", async () => {
    const seal = await sealLineage(db as any, projectId, actor, [approvalPin]);
    const stale = assistant("stale", seal, summary);
    const current = assistant("current", bindAnswerWording(seal, [{ id: accepted.id, body: approved }]), approved);
    const question = { id: "original", role: "user", content: "What was approved?", answerPayloadJson: null };
    const store = { ...db, socratesMessage: {
      findMany: async () => [question, stale, current],
      findFirst: async ({ where }: any) => where.id === stale.id ? stale : current
    } };
    const service = Object.assign(Object.create(SocratesService.prototype), { prisma: store, ensureSessionAccess: async () => true });
    const history = await service.getHistory(projectId, "session", actor);
    expect(history[0]).toEqual(question);
    expect(history[1]).toMatchObject({ withheld: true, answerPayloadJson: null, citations: [] });
    expect(history[2].content).toEqual(approved);
    expect(JSON.stringify(history)).not.toContain(summary);
    expect(JSON.stringify(history)).not.toContain("answerWording");
    const resume = async (id: string) => {
      let text = "";
      await service.resumeV1ProjectMemory(projectId, "session", id, actor, 0, { raw: {
        writeHead() {}, write(value: string) { text += value; }, end() {}
      } });
      return text;
    };
    const blocked = await resume("stale");
    expect(blocked).toContain("source_access_changed");
    expect(blocked).not.toContain(summary);
    expect(await resume("current")).toContain(approved);
    const feedback = new SocratesFeedbackService(store as any, { ensureProjectMemberCanUseSocrates: async () => true } as any, {} as any);
    await expect(feedback.record({ projectId, sessionId: "session", actorUserId: actor, actorOrgId: orgId,
      assistantMessageId: stale.id, reason: "helpful" })).rejects.toMatchObject({ code: "socrates_feedback_message_not_found" });
  });

  it("preserves compatible old approvals and independently pinned decisions", async () => {
    const prior = { ...accepted, newUnderstandingJson: { content: approved } };
    const store = { ...db, specChangeProposal: { findMany: async () => [prior] } } as any;
    const seal = await sealLineage(store, projectId, actor, [approvalPin]);
    const citation = { id: accepted.id, refId: accepted.id, sourceType: "change_proposal", excerpt: approved };
    const synthesis = { __lineage: seal, artifact: null, citations: [citation],
      modelMetadata: { provider: "openai", degraded: false, guidanceVersion: 1 } };
    const independent = await sealLineage(store, projectId, actor, [{ kind: "decision_record", id: "45555555-5555-4555-8555-555555555556" }]);
    const payloads = [synthesis, { ...synthesis, citations: [{ ...citation, excerpt: summary }] },
      { ...synthesis, modelMetadata: { ...synthesis.modelMetadata, degraded: true } },
      { ...synthesis, artifact: { content: summary } }, { __lineage: independent }];
    await expect(visibleMessages(store, projectId, actor, payloads.map(answerPayloadJson => ({ role: "assistant", answerPayloadJson }))))
      .resolves.toEqual([true, false, false, false, true]);
    const unchanged = { ...db, specChangeProposal: { findMany: async () => [{ ...prior, summary: approved }] } } as any;
    const stable = await sealLineage(unchanged, projectId, actor, [approvalPin]);
    await expect(visibleMessages(unchanged, projectId, actor, [assistant("stable", stable, approved), assistant("mutated", seal, approved)]))
      .resolves.toEqual([true, false]);
  });
});

describe("proposal wording at evidence boundaries", () => {
  it.each(["statement", "wording", "understanding", "text", "requirement", "decision", "content"])(
    "uses the recorded %s for chat ranking and verification", key => {
      const item = chat.socratesV1FromProposal({ ...accepted, newUnderstandingJson: { [key]: approved } });
      expect(item.text).toContain(approved);
      expect(item.text).not.toContain(summary);
      expect(chat.socratesV1ClaimSource(item, "Review policy")).toMatchObject({ excerpt: approved, approvedBody: approved });
    });
  it("drops ambiguous approvals without promoting pending proposals", () => {
    expect(chat.socratesV1FromProposal(conflict)).toBeNull();
    expect(chat.socratesV1FromProposal(pending)).toMatchObject({ truthStatus: "pending", text: expect.stringContaining(summary) });
    const item = chat.socratesV1FromProposal({ ...accepted, newUnderstandingJson: null });
    expect(item.approvedBody).toBe(summary);
  });
  it("never substitutes an unverified label for an independently approved decision", async () => {
    const linked = { ...accepted, decisionRecordId: "45555555-5555-4555-8555-555555555556", newUnderstandingJson: null };
    const store = { ...db, specChangeProposal: { findMany: async () => [linked] } };
    expect(chat.socratesV1FromProposal(linked)).toBeNull();
    const { candidates } = await preflight().collectCandidates(projectId, {}, store);
    expect(candidates).toMatchObject([{ id: linked.decisionRecordId, excerpt: "Independent statement." }]);
    expect(chat.socratesV1FromProposal({ ...linked, newUnderstandingJson: { statement: approved } }).approvedBody).toBe(approved);
  });
  it("uses the recorded statement in both linked and ordinary retrieval", async () => {
    const linked = await loadLinkedEvidenceForCandidates(db as any, projectId, [{ linkedChangeProposalIds: [accepted.id, conflict.id] }] as any,
      { roleSafety: { allowInternalChanges: true } } as any, ["reviewers"]);
    const direct = await hybridRetrieve(db as any, {} as any, orgId, {
      projectId, query: "reviewers", domains: { includeChanges: true }, acceptedTruthBoost: 1, minScore: 0
    } as any);
    for (const rows of [linked, direct]) {
      expect(rows.map(row => row.id)).toEqual([accepted.id]);
      expect(rows[0].content).toContain(approved);
      expect(rows[0].content).not.toContain(summary);
    }
  });
  it("keeps independent decisions, pending suggestions and checked wording separate", async () => {
    const { candidates } = await preflight().collectCandidates(projectId, {}, db);
    expect(candidates).toHaveLength(3);
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: accepted.id, excerpt: approved, isCurrentTruth: true }),
      expect.objectContaining({ id: pending.id, excerpt: summary, isPending: true }),
      expect.objectContaining({ sourceType: "decision_record", excerpt: "Independent statement.", isCurrentTruth: true })
    ]));
  });
  it("validates indirect pack wording without changing existing valid pack digests", async () => {
    const seal = await sealLineage(db as any, projectId, actor, [{ kind: "change_proposal", id: accepted.id }]);
    const packId = "65555555-5555-4555-8555-555555555558";
    const source = { id: actor, projectId, orgId, sourceRefType: "change_proposal", sourceRefId: accepted.id };
    const identity = { id: packId, sourceCount: 1, sources: [source], generatedAt: new Date(), sectionsJson: { __lineage: seal },
      bodyMarkdown: approved };
    const check = async (excerpt: string) => authorizeLineage({ ...db, agentContextPack: { findMany: async ({ select }: any) => [
      select.sources.select.excerpt ? { ...identity, sources: [{ ...source, title: accepted.title, excerpt,
        evidenceStatus: "accepted_change" }] } : identity
    ] } } as any, projectId, actor, [[{ kind: "agent_pack", id: packId, hash: lineageDigest(identity) }]]);
    await expect(check(summary)).resolves.toEqual([false]);
    await expect(check(approved)).resolves.toEqual([true]);
  });
  it.each([false, true])("refuses outdated summary-only snapshots, inspect history %s", async (inspect) => {
    const read = (excerpt: string) => preflight().assertRecordedTruth({
      orgId, projectId, generatedAt: new Date(), sourceCount: 1,
      sources: [{ projectId, orgId, sourceType: "change_proposal", sourceRefType: "change_proposal", sourceRefId: accepted.id,
        title: accepted.title, excerpt, evidenceStatus: "accepted_change", relationship: "accepted_change" }],
      sectionsJson: { __lineage: { v: 1, refs: [{ kind: "change_proposal", id: accepted.id }] } }
    }, actor, inspect);
    await expect(read(summary)).rejects.toMatchObject({ code: "agent_context_source_refresh_required" });
    await expect(read(approved)).resolves.toBe(false);
  });
});
