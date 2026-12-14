import { groundDeepResearchOutput } from "../src/modules/deep-research/service.js";
import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/config/env.js";
import { OpenAiSearchProvider } from "../src/lib/search/openai-search.js";

const client = vi.hoisted(() => ({ responses: { create: vi.fn() } }));
vi.mock("../src/lib/ai/openai-client.js", () => ({ createOpenAiClient: () => client }));

const tool = { type: "web_search_call", status: "completed" };
function completed(text = "No matching sources.", annotations: unknown[] = []) {
  return { status: "completed", output: [tool, { type: "message", status: "completed", role: "assistant",
    content: [{ type: "output_text", text, annotations }] }] };
}

describe("public research query authorization", () => {
  it("rechecks before each new query and stops immediately after withdrawal", async () => {
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    const create = client.responses.create.mockReset().mockResolvedValueOnce(completed());
    const refused = new Error("source_access_changed");
    const before = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(refused);
    await expect(search.search(["synthetic query", "withdrawn query", "also withheld"], 4, before)).rejects.toBe(refused);
    expect(before).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0].input).toContain("synthetic query");
  });

  it("distinguishes a completed search with no usable evidence from a missing search", async () => {
    const create = client.responses.create.mockReset().mockResolvedValueOnce(completed());
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    await expect(search.search(["synthetic query"], 4)).resolves.toEqual([]);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      store: false, tool_choice: "required", max_tool_calls: 1, tools: [{ type: "web_search_preview" }]
    }));
  });

  it("stops on the first transport failure without another disclosure or a false empty result", async () => {
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    const create = client.responses.create.mockReset().mockRejectedValueOnce(new Error("sensitive upstream failure"));
    const before = vi.fn();
    const result = search.search(["first", "second"], 4, before);
    await expect(result).rejects.toMatchObject({ code: "deep_research_web_failed" });
    await expect(result).rejects.not.toThrow(/sensitive/);
    expect(create).toHaveBeenCalledOnce();
    expect(before).toHaveBeenCalledOnce();
  });

  const answer = completed().output[1];
  it.each([
    ["truncated response", { ...completed(), status: "incomplete" }],
    ["unknown response", { ...completed(), status: undefined }],
    ["failed response", { ...completed(), error: { message: "failure" } }],
    ["truncation details", { ...completed(), incomplete_details: { reason: "max_output_tokens" } }],
    ["no call", { status: "completed", output: [answer] }],
    ["mismatched aggregate", { ...completed(), output_text: "This claim was never verified." }],
    ["unexpected extra tool", { status: "completed", output: [tool, tool, answer] }],
    ["answer before search", { status: "completed", output: [answer, tool] }],
    ["failed tool", { status: "completed", output: [{ ...tool, status: "failed" }, answer] }],
    ["missing answer", { status: "completed", output: [tool] }],
    ["empty answer", completed(" ")],
    ["unfinished answer", { status: "completed", output: [tool, { ...answer, status: "in_progress" }] }],
    ["refusal", { status: "completed", output: [tool, { ...answer, content: [{ type: "refusal" }] }] }]
  ])("does not report a clean no-results outcome for %s", async (_condition, response) => {
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    client.responses.create.mockReset().mockResolvedValueOnce(response);
    await expect(search.search(["public cost"], 4)).rejects.toMatchObject({ code: "deep_research_web_failed" });
  });
});

describe("per-URL web evidence", () => {
  const first = "Alpha costs $10. [Alpha]";
  const second = "Beta costs $40. [Beta]";
  const text = first + "\n" + second;
  const annotate = (label: string, value = text) => {
    const marker = "[" + label + "]";
    const start_index = value.indexOf(marker);
    return { type: "url_citation", title: label, url: "https://example.org/" + label,
      start_index, end_index: start_index + marker.length };
  };
  async function collect(part: string, annotations: unknown[]) {
    client.responses.create.mockReset().mockResolvedValueOnce({
      ...completed(part, annotations), output_text: part
    });
    return new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv).search(["public cost"], 4);
  }
  it("reports one SDK attempt when the first query fills the result limit", async () => {
    const create = client.responses.create.mockReset().mockResolvedValueOnce(completed(text, [annotate("Alpha"), annotate("Beta")]));
    const attempt = vi.fn();
    const check = vi.fn();
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    const sources = await search.search(["first", "unused", "also unused"], 2, check, attempt);
    expect(sources).toHaveLength(2);
    expect(create).toHaveBeenCalledOnce();
    expect(attempt).toHaveBeenCalledOnce();
    expect(check.mock.invocationCallOrder[0]).toBeLessThan(attempt.mock.invocationCallOrder[0]);
    expect(attempt.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it("keeps each URL local to its claim through report validation", async () => {
    const sources = await collect(text, [annotate("Alpha"), annotate("Beta")]);
    expect(sources.map(s => s.snippet)).toEqual(["Alpha costs $10.", "Beta costs $40."]);
    const ground = (executiveSummary:string) => groundDeepResearchOutput({
      executiveSummary, findings:[], marketContext:[], expansionOpportunities:[], recommendedActions:[]
    }, [], sources).executiveSummary;
    expect(ground("Alpha costs $10 [W1].")).toContain("Alpha costs $10");
    expect(ground("Alpha costs $10 [W2].")).not.toContain("Alpha costs $10");
  });
  it("withholds ambiguous, unbounded or malformed annotations", async () => {
    const ambiguous = first + " " + second;
    expect(await collect(ambiguous,[annotate("Alpha",ambiguous),annotate("Beta",ambiguous)])).toEqual([]);
    expect(await collect(text,[{...annotate("Alpha"),end_index:9000}])).toEqual([]);
    expect(await collect(text,[{...annotate("Alpha"),url:"javascript:bad()"}])).toEqual([]);
    expect(await collect(text,[{...annotate("Alpha"),start_index:0,end_index:second.length+first.length}])).toEqual([]);
    expect(await collect("Alpha costs $10. "+second,[annotate("Beta","Alpha costs $10. "+second)])).toEqual([]);
    expect(await collect(text,[{type:"url_citation",url:"https://example.org/unknown"}])).toEqual([]);
  });
});
