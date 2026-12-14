import { verifyAiDispatch } from "../src/lib/ai/dispatch.js";
import { describe, expect, it, vi } from "vitest";
import { rerankWithProvider } from "../src/lib/retrieval/rerank-provider.js";
import type { GenerationProvider } from "../src/lib/ai/provider.js";
import type { RetrievalCandidate } from "../src/lib/retrieval/types.js";

function candidate(overrides: Partial<RetrievalCandidate>): RetrievalCandidate {
  return {
    id: overrides.id ?? "c1",
    sourceType: overrides.sourceType ?? "document_chunk",
    content: overrides.content ?? "content",
    label: overrides.label ?? "Evidence",
    finalScore: overrides.finalScore ?? 0.5,
    isClientSafe: overrides.isClientSafe ?? true,
    isInternalOnly: overrides.isInternalOnly ?? false,
    ...overrides
  };
}

const deterministicInput = {
  candidates: [candidate({ id: "a", finalScore: 0.7 }), candidate({ id: "b", finalScore: 0.6 })],
  pageContext: "brain_overview" as const,
  intent: "current_truth" as const,
  topK: 2,
  isClientContext: false
};

describe("rerank provider layer", () => {
  it("uses deterministic reranking by default", async () => {
    const result = await rerankWithProvider({
      deterministicInput,
      query: "What is current?",
      config: {
        provider: "deterministic",
        maxCandidates: 10,
        topK: 2,
        minScore: 0,
        llmMaxCandidates: 5,
        llmEnabledForIntents: ["comparison_or_diff"],
        failOpenToDeterministic: true
      }
    });

    expect(result.telemetry.providerUsed).toBe("deterministic");
    expect(result.candidates).toHaveLength(2);
  });

  it("uses OpenAI LLM reranker only for hard eligible queries and never sends client internal evidence", async () => {
    const generate = vi.fn((_: unknown) => ({ ranked: [{ id: "safe", score: 0.9, reason: "safe" }] }));
    const provider: GenerationProvider = { generateObject: async (input) => input.schema.parse(generate(input)) };
    const result = await rerankWithProvider({
      deterministicInput: {
        candidates: [
          candidate({ id: "internal", isInternalOnly: true, finalScore: 0.99 }),
          candidate({ id: "safe", isInternalOnly: false, finalScore: 0.4 })
        ],
        pageContext: "client_view",
        intent: "comparison_or_diff",
        topK: 2,
        isClientContext: true
      },
      query: "Compare these",
      config: {
        provider: "openai",
        maxCandidates: 10,
        topK: 2,
        minScore: 0,
        llmMaxCandidates: 5,
        llmModel: "gpt-5.4-nano",
        llmMaxOutputTokens: 222,
        timeoutMs: 1234,
        authorizedDispatch: async rows => {
          expect(rows.map(row => row.id)).toEqual(["safe"]);
          return async () => {};
        },
        llmEnabledForIntents: ["comparison_or_diff"],
        failOpenToDeterministic: true,
        generationProvider: provider
      }
    });

    expect(result.candidates.every((item) => !item.isInternalOnly)).toBe(true);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({
      task: "rerank",
      model: "gpt-5.4-nano",
      maxOutputTokens: 222,
      timeoutMs: 1234
    }));
  });

  it.each([false, true])("retains only attempted rerank units after deterministic recovery (admitted=%s)", async admitted => {
    const generateObject = vi.fn(async () => { throw new Error("provider unavailable"); });
    const authorize = vi.fn(async () => {
      if (!admitted) throw new Error("budget denied");
      return async () => {};
    });
    const result = await rerankWithProvider({
      deterministicInput: { ...deterministicInput, intent: "comparison_or_diff" }, query: "Compare",
      config: {
        provider: "llm", maxCandidates: 10, topK: 2, minScore: 0, llmMaxCandidates: 1, llmModel: "fixture",
        llmEnabledForIntents: ["comparison_or_diff"], failOpenToDeterministic: true, authorizedDispatch: authorize,
        generationProvider: { generateObject }
      }
    });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(generateObject).toHaveBeenCalledTimes(admitted ? 1 : 0);
    expect(result.telemetry).toMatchObject({ fallbackUsed: true, attemptedUnits: admitted ? 1 : 0 });
  });

  it("does not send client candidates to external rerankers unless explicitly client-safe", async () => {
    const generate = vi.fn((_: unknown) => ({ ranked: [{ id: "unsafe", score: 0.9, reason: "unsafe" }] }));
    const provider: GenerationProvider = { generateObject: async (input) => input.schema.parse(generate(input)) };

    const result = await rerankWithProvider({
      deterministicInput: {
        candidates: [
          candidate({ id: "unsafe", isInternalOnly: false, isClientSafe: false, finalScore: 0.9 })
        ],
        pageContext: "client_view",
        intent: "comparison_or_diff",
        topK: 2,
        isClientContext: true
      },
      query: "Compare these",
      config: {
        provider: "openai",
        maxCandidates: 10,
        topK: 2,
        minScore: 0,
        llmMaxCandidates: 5,
        llmEnabledForIntents: ["comparison_or_diff"],
        failOpenToDeterministic: true,
        generationProvider: provider
      }
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.telemetry.fallbackUsed).toBe(true);
    expect(result.telemetry.error).toBe("no_provider_safe_candidates");
  });

  it.each(["missing", "withdrawn"])("makes no external request for %s reranking authority", async state => {
    const wire = vi.fn();
    const generateObject: GenerationProvider["generateObject"] = async input => {
      await verifyAiDispatch();
      wire();
      return input.schema.parse({ ranked: [] });
    };
    const check = vi.fn(async () => { throw new Error("private reason"); });
    const result = await rerankWithProvider({
      deterministicInput: { ...deterministicInput, intent: "comparison_or_diff" }, query: "Compare these",
      config: {
        provider: "llm", maxCandidates: 10, topK: 2, minScore: 0, llmMaxCandidates: 5,
        llmEnabledForIntents: ["comparison_or_diff"], failOpenToDeterministic: true,
        generationProvider: { generateObject },
        authorizedDispatch: state === "withdrawn" ? async () => check : undefined,
      }
    });
    expect(check).toHaveBeenCalledTimes(state === "missing" ? 0 : 1);
    expect(wire).not.toHaveBeenCalled();
    expect(result.telemetry.fallbackUsed).toBe(true);
    expect(result.telemetry.error).not.toContain("private reason");
  });
});
