import { withAiDispatch } from "../ai/dispatch.js";
import OpenAI from "openai";
import type { AppEnv } from "../../config/env.js";
import { createOpenAiClient } from "../ai/openai-client.js";
import type { SearchProvider, SearchResult } from "./provider.js";

/**
 * Web search via OpenAI's hosted `web_search_preview` tool (Responses API). No new
 * vendor. Only focus-derived PUBLIC queries are sent — never internal evidence text.
 * On any runtime error it degrades to an empty result set (caller treats web as
 * unavailable, and the report's marketContext is simply omitted).
 */
export class OpenAiSearchProvider implements SearchProvider {
  readonly kind = "openai" as const;
  private readonly client: OpenAI;

  constructor(private readonly env: AppEnv) {
    this.client = createOpenAiClient({ apiKey: env.OPENAI_API_KEY! });
  }

  // Web search needs a capable model that supports the tool — use the main
  // generation/escalation model, not the fast/nano router.
  private searchModel(): string {
    return this.env.SOCRATES_ESCALATION_MODEL
      ?? this.env.SOCRATES_MODEL
      ?? this.env.OPENAI_GENERATION_MODEL
      ?? "gpt-4o";
  }

  async search(queries: string[], maxResults: number, beforeQuery?: () => Promise<void>): Promise<SearchResult[]> {
    const model = this.searchModel();
    const collected: SearchResult[] = [];
    for (const query of queries) {
      const trimmed = query.trim();
      if (!trimmed) continue;
      // A withdrawal between queries must stop the loop. Keep this outside
      // the network-error handler so denial cannot degrade to empty results.
      await beforeQuery?.();
      try {
        const send = () => this.client.responses.create({
          model,
          store: false,
          tools: [{ type: "web_search_preview" }],
          input:
            `Search the public web for: ${trimmed}\n` +
            `Summarize the most relevant, recent PUBLIC context (industry benchmarks, ` +
            `competitor signals, best practices) and cite your sources. ` +
            "Use one complete, concise factual sentence per line followed by one inline URL citation. " +
            "Do not include any private or internal information."
        });
        const response = await (beforeQuery ? withAiDispatch(beforeQuery, send) : send());
        collected.push(...extractResults(response));
      } catch {
        // graceful degrade — skip this query, keep any results already gathered
      }
      if (collected.length >= maxResults) break;
    }
    return dedupeByUrl(collected).slice(0, maxResults);
  }
}

// URL annotations belong to one output_text part, never to the response's
// concatenated summary. Only a single, bounded claim followed by its own
// marker can become web evidence. Ambiguous spans carry no factual credit.
function extractResults(response: unknown): SearchResult[] {
  const out: SearchResult[] = [];
  const output = (response as {output?:unknown} | null)?.output;
  if (!Array.isArray(output)) return out;
  for (const message of output) {
    if (message?.type !== "message" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "output_text" || typeof part.text !== "string" || !Array.isArray(part.annotations)) continue;
      const text: string = part.text;
      const annotations = part.annotations.filter((a: any) => a?.type === "url_citation");
      if (!annotations.length || annotations.some((a: any) =>
        !Number.isSafeInteger(a.start_index) || !Number.isSafeInteger(a.end_index) ||
        a.start_index < 0 || a.end_index <= a.start_index || a.end_index > text.length ||
        /[\r\n]/u.test(text.slice(a.start_index, a.end_index)))) continue;
      for (const a of annotations) {
        const start = text.lastIndexOf("\n", a.start_index - 1) + 1;
        const next = text.indexOf("\n", a.end_index);
        const end = next < 0 ? text.length : next;
        if (annotations.some((other: any) => other !== a && other.start_index < end && other.end_index > start)) continue;
        const marker = text.slice(a.start_index, a.end_index).trim();
        const tail = text.slice(a.end_index, end).trim();
        if (!/^(?:\[[^\]\n]+\](?:\([^()\n]*\))?|\uE200[^\n]+\uE201)$/u.test(marker) || !/^[.!?)]?$/u.test(tail)) continue;
        const snippet = text.slice(start, a.start_index).trim().replace(/\s*\($/u, "").trim();
        if (!snippet || snippet.length > 400 || !/[\p{L}\p{N}]/u.test(snippet) ||
            /[.!?]\s+\S|[;\[\]\r\u2028\u2029]/u.test(snippet)) continue;
        if (typeof a.url !== "string") continue;
        let url: URL;
        try { url = new URL(a.url); } catch { continue; }
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
        const linked = marker.match(/\]\(([^()\n]+)\)$/u);
        if (linked && linked[1] !== a.url) continue;
        const title = typeof a.title === "string" && a.title.trim() ? a.title.trim() : url.href;
        out.push({ title, url:url.href, snippet, publishedAt:null });
      }
    }
  }
  return out;
}

function dedupeByUrl(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    out.push(r);
  }
  return out;
}
