import { groundDeepResearchOutput } from "../src/modules/deep-research/service.js";
import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/config/env.js";
import { OpenAiSearchProvider } from "../src/lib/search/openai-search.js";

const client = vi.hoisted(() => ({ responses: { create: vi.fn() } }));
vi.mock("../src/lib/ai/openai-client.js", () => ({ createOpenAiClient: () => client }));

describe("public research query authorization", () => {
  it.each(["network failure", "success"])("rechecks the next request after a prior %s", async first => {
    const search = new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv);
    const create = client.responses.create.mockReset();
    if (first === "network failure") create.mockRejectedValueOnce(new Error("simulated timeout"));
    else create.mockResolvedValueOnce({ output: [] });
    const refused = new Error("source_access_changed");
    const before = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(refused);
    await expect(search.search(["synthetic query", "withdrawn query", "also withheld"], 4, before)).rejects.toBe(refused);
    expect(before).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0].input).toContain("synthetic query");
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
    client.responses.create.mockReset().mockResolvedValueOnce({ output_text:"Global summary about Alpha $10 and Beta $40.",
      output:[{type:"message", content:[{type:"output_text", text:part, annotations}]}] });
    return new OpenAiSearchProvider({ SOCRATES_MODEL: "fixture" } as AppEnv).search(["public cost"], 4);
  }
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
