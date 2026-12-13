import { diversifyPassages } from "../src/lib/retrieval/passage-diversity.js";
import { rankAuthorizedShortlist } from "../src/lib/retrieval/shortlist.js";
import {describe, expect, it, vi} from "vitest";
import {SocratesService} from "../src/modules/socrates/service.js";
import {buildRecallPreservingWebsearchQuery} from "../src/lib/retrieval/lexical.js";

function subject() {
  return Object.assign(Object.create(SocratesService.prototype), {
    prisma: {}, env: {SOCRATES_MAX_CITATIONS:6,SOCRATES_MAX_OPEN_TARGETS:6},
    v1EvidenceCache: new Map(), v1EvidenceLoads: new Map()
  });
}

describe("Socrates authority and passage lifetime",()=>{
  it.each(["superseded","rejected","needs_review"])("does not turn an old timestamp on %s into current approval",status=>{
    const s=subject();
    const proposal={id:"p",title:"Old",status,acceptedAt:new Date(),acceptedBy:"reviewer"};
    expect(s.socratesV1FromProposal(proposal).truthStatus).not.toBe("accepted");
    expect(s.socratesV1FromLiveDocRevision({eventType:"proposal_accepted",proposal}).truthStatus).not.toBe("accepted");
  });
  it("requires the actor and acceptance time for affirmative evidence",()=>{
    const s=subject();
    const proposal = { status: "accepted", summary: "Require peer review." };
    expect(s.socratesV1FromProposal(proposal).truthStatus).not.toBe("accepted");
    const recorded = { ...proposal, acceptedBy: "owner", acceptedAt: new Date() };
    expect(s.socratesV1FromProposal(recorded).truthStatus).toBe("accepted");
    expect(s.socratesV1FromProposal({ ...recorded, summary: "" })).toBeNull();
  });
  it("freshly loads change state and current GitHub records even during the cache lifetime",async()=>{
    const s=subject();
    const findMany=()=>vi.fn().mockResolvedValueOnce([{id:"original",title:"quartz"}]).mockResolvedValue([]);
    s.prisma={gitHubEngineeringEvidence:{findMany:findMany()},specChangeProposal:{findMany:findMany()},liveDocSectionRevision:{findMany:findMany()}};
    for(const method of ["findSocratesV1GitHubEvidence","findSocratesV1Proposals","findSocratesV1LiveDocRevisions"]){
      expect(await s[method]("test","quartz")).toHaveLength(1);
      expect(await s[method]("test","quartz")).toEqual([]);
    }
  });
  it("preserves short identifiers and keeps operator syntax out of user terms",()=>{
    expect(buildRecallPreservingWebsearchQuery("What does PL-07 require?")).toBe("pl-07 OR require");
    expect(buildRecallPreservingWebsearchQuery("WX_37, wx_37 and rate")).toBe("wx_37 OR rate");
    expect(buildRecallPreservingWebsearchQuery("A or X")).toBe("");
  });
  it("rejects a now-archived document when a matching indexed id is loaded",()=>{
    const version={status:"ready",id:"v",parseRevision:3,document:{currentVersionId:"v",archivedAt:new Date()}};
    expect(subject().isCurrentParsedChunk({parseRevision:3,documentVersion:version})).toBe(false);
  });
  it("previews the actual retrieved passage, not just the first lines of a long chunk",()=>{
    const text="Supplier handbook. ".repeat(42)+"Inspection gate operator is Iona Finch. "+"Supplier handbook. ".repeat(36);
    const [cite]=subject().socratesV1ResponseCitations([{evidenceId:"a",citation:{id:"b"},text}],"Who is the inspection gate operator?");
    expect(cite.excerpt).toContain("Iona Finch");
    expect(cite.excerpt.length).toBeLessThanOrEqual(220);
  });
});

describe("authorized shortlist", () => {
  it("reorders only supplied hits and keeps stable original order on ties", () => {
    const rows = Array.from({ length: 10 }, (_, id) => ({ id, text: id === 9 ? "área ZX42" : "área daily" }));
    const ranked = rankAuthorizedShortlist(rows, "ÁREA zx42", row => row.text);
    expect(ranked.map(row => row.id)).toEqual([9, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows[0].id).toBe(0);
    expect(rankAuthorizedShortlist(rows, "unseen", row => row.text)).toEqual(rows);
    expect(rankAuthorizedShortlist(rows.slice(2), "ZX42", row => row.text)).toEqual(rows.slice(2));
  });
});

describe("topical context coverage", () => {
  const notices = Array.from({ length: 11 }, (_, i) => ({
    id: i, content: "Routine dispatch reminder for the evening handover. ".repeat(4) + "Batch " + i
  }));
  const policy = { id: 11, content: "Verify dispatch with the harbour coordinator. Cutoff is 19:00." };
  it("keeps a distinct source in view behind many renamed copies of repeated text", () => {
    const rows = [...notices, policy];
    const result = diversifyPassages(rows, ["dispatch"], row => row.content);
    expect(result.slice(0, 2)).toEqual([notices[0], policy]);
    expect(result.slice(2)).toEqual(notices.slice(1));
    expect(rows[1]).toBe(notices[1]);
  });
  it("preserves targeted exceptions, distinct numbers and contradictory passages", () => {
    const exception = { id: 12, content: notices[0].content + " Dispatch cancelled for zone 72." };
    const alternative = { id: 13, content: "Verify dispatch at 18:00, not 19:00." };
    const rows = [notices[0], exception, policy, alternative, ...notices.slice(1)];
    expect(diversifyPassages(rows, ["dispatch", "72"], row => row.content).slice(0, 4)).toEqual(rows.slice(0, 4));
    expect(diversifyPassages(rows, [], row => row.content)).toEqual(rows);
  });
});
