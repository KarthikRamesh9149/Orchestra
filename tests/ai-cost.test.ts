import { describe, expect, it } from "vitest";
import { aiCostForReservation, estimateAiCost, estimateTokens, pricingFromEnv } from "../src/lib/ai-ops/ai-cost.js";

describe("AI ops cost estimation", () => {
  it("estimates tokens from actual text length", () => {
    expect(estimateTokens("one two three four")).toBeGreaterThanOrEqual(4);
    expect(estimateTokens("")).toBe(0);
  });

  it("computes model, embedding, and rerank estimated cost", () => {
    const pricing = pricingFromEnv({
      SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: 1,
      SOCRATES_MODEL_FAST_OUTPUT_COST_PER_1M: 2,
      SOCRATES_EMBEDDING_COST_PER_1M: 0.5,
      SOCRATES_RERANK_COST_PER_1K: 0.25
    });

    const cost = estimateAiCost({
      pricing,
      modelTier: "fast",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      embeddingTokens: 1_000_000,
      rerankUnits: 2_000
    });

    expect(cost.inputCostUsd).toBe(1);
    expect(cost.outputCostUsd).toBe(1);
    expect(cost.embeddingCostUsd).toBe(0.5);
    expect(cost.rerankCostUsd).toBe(0.5);
    expect(cost.totalCostUsd).toBe(3);
  });
});

describe("AI pricing coverage", () => {
  const base = { modelTier: "fast" as const, inputTokens: 1000, outputTokens: 0 };

  it.each([undefined, "", "bad", -1, 0, Infinity])("does not count missing or invalid prices (%s) as free", rate => {
    const pricing = pricingFromEnv({ SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: rate });
    const cost = estimateAiCost({ ...base, pricing });
    expect(cost).toEqual({ inputCostUsd: null, outputCostUsd: 0, embeddingCostUsd: 0, rerankCostUsd: 0, totalCostUsd: null });
    expect(() => aiCostForReservation(cost, { RUNTIME_PROFILE: "managed", OPENAI_API_KEY: "fixture" }))
      .toThrow(expect.objectContaining({ code: "ai_pricing_unconfigured" }));
  });

  it("keeps known components reserved for request-limited desktop and rejects partially priced hosted requests", () => {
    const pricing = pricingFromEnv({ SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: 2 });
    const cost = estimateAiCost({ ...base, pricing, embeddingTokens: 24, outputTokens: 20, rerankUnits: 5 });
    expect(cost).toEqual({ inputCostUsd: 0.002, outputCostUsd: null, embeddingCostUsd: null, rerankCostUsd: null, totalCostUsd: null });
    expect(aiCostForReservation(cost, { RUNTIME_PROFILE: "desktop-local" })).toBe(0.002);
    expect(() => aiCostForReservation(cost, { RUNTIME_PROFILE: "self-hosted", OPENAI_API_KEY: "fixture" })).toThrow();
  });

  it("distinguishes no usage from unknown cost and retains sub-cent estimates", () => {
    const pricing = pricingFromEnv({ SOCRATES_MODEL_FAST_INPUT_COST_PER_1M: 0.001 });
    expect(estimateAiCost({ ...base, pricing, inputTokens: 0 }).totalCostUsd).toBe(0);
    const estimate = estimateAiCost({ ...base, pricing, inputTokens: 1 });
    expect(estimate.totalCostUsd).toBeGreaterThan(0);
    expect(aiCostForReservation(estimate, { RUNTIME_PROFILE: "managed" })).toBe(estimate.totalCostUsd);
  });
});
