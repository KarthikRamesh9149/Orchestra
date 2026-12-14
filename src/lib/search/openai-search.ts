import { AppError } from "../../app/errors.js";
import { completedOpenAiText } from "../ai/openai-completion.js";
import { withAiDispatch } from "../ai/dispatch.js";
import type OpenAI from "openai";
import type { AppEnv } from "../../config/env.js";
import { createOpenAiClient } from "../ai/openai-client.js";
import type { SearchProvider, SearchResult } from "./provider.js";

// The Responses API accepts this input, but SDK 6.49 only types it on the response.
type SearchRequest = OpenAI.Responses.ResponseCreateParamsNonStreaming & { max_tool_calls: 1 };

/**
 * Web search via OpenAI's hosted `web_search_preview` tool (Responses API). No new
 * vendor. Only focus-derived PUBLIC queries are sent — never internal evidence text.
 * An empty result means a completed search returned no usable citations.
 * A failed or skipped search cannot be represented as a completed report.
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

  async search(queries: string[], maxResults: number, beforeQuery?: () => Promise<void>, onAttempt?: () => void): Promise<SearchResult[]> {
    const model = this.searchModel();
    const collected: SearchResult[] = [];
    for (const query of queries) {
      const trimmed = query.trim();
      if (!trimmed) continue;
      // Authorization failures must remain distinct from network errors.
      await beforeQuery?.();
      try {
        const request: SearchRequest = {
          model,
          store: false,
          tools: [{ type: "web_search_preview" }],
          tool_choice: "required",
          max_tool_calls: 1,
          max_output_tokens: 2_000,
          input:
            `Search the public web for: ${trimmed}\n` +
            `Summarize the most relevant, recent PUBLIC context (industry benchmarks, ` +
            `competitor signals, best practices) and cite your sources. ` +
            "Use one complete, concise factual sentence per line followed by one inline URL citation. " +
            "Do not include any private or internal information."
        };
        const send = () => {
          onAttempt?.();
          return this.client.responses.create(request);
        };
        const response = await (beforeQuery ? withAiDispatch(beforeQuery, send) : send());
        const toolIndex = response.output.findIndex(item => item.type === "web_search_call");
        const call = response.output[toolIndex];
        if (call?.type !== "web_search_call" || call.status !== "completed" ||
            response.output.slice(0, toolIndex).some(item => item.type !== "reasoning") ||
            response.output.some(item => item.type === "message" &&
              (item.status !== "completed" || item.phase === "commentary"))) {
          throw new Error("Missing or incomplete web search");
        }
        // Validate the entire answer before accepting any individual citation.
        // Only the single expected tool call is exempt from text validation.
        completedOpenAiText({ ...response, output: response.output.filter((_, i) => i !== toolIndex) });
        collected.push(...extractResults(response));
      } catch (error) {
        // The SDK wraps a rejected fetch in a connection error.
        const cause = error instanceof Error && error.cause instanceof AppError ? error.cause : error;
        if (cause instanceof AppError && cause.code === "source_access_changed") throw cause;
        throw new AppError(503, "Public web search failed. Retry or choose internal sources.", "deep_research_web_failed");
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
