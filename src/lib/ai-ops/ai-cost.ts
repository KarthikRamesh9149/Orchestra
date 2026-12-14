import { AppError } from "../../app/errors.js";
import type { GenerationConfiguration } from "../ai/configuration.js";
import type { AiCostEstimate, AiModelTier } from "./ai-ops-schemas.js";

export interface AiPricing {
  fastInputPer1M: number;
  fastOutputPer1M: number;
  highQualityInputPer1M: number;
  highQualityOutputPer1M: number;
  fallbackInputPer1M: number;
  fallbackOutputPer1M: number;
  embeddingPer1M: number;
  rerankPer1K: number;
}

type PricingEnv = Partial<Record<
  | "SOCRATES_MODEL_FAST_INPUT_COST_PER_1M"
  | "SOCRATES_MODEL_FAST_OUTPUT_COST_PER_1M"
  | "SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M"
  | "SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M"
  | "SOCRATES_MODEL_FALLBACK_INPUT_COST_PER_1M"
  | "SOCRATES_MODEL_FALLBACK_OUTPUT_COST_PER_1M"
  | "SOCRATES_EMBEDDING_COST_PER_1M"
  | "SOCRATES_RERANK_COST_PER_1K",
  string | number | undefined
>>;

function numeric(value: string | number | undefined, fallback: number) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function estimateTokens(input: string | null | undefined) {
  if (!input) return 0;
  const words = input.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(words, Math.ceil(input.length / 4));
}

export function pricingFromEnv(env: PricingEnv): AiPricing {
  return {
    fastInputPer1M: numeric(env.SOCRATES_MODEL_FAST_INPUT_COST_PER_1M, 0),
    fastOutputPer1M: numeric(env.SOCRATES_MODEL_FAST_OUTPUT_COST_PER_1M, 0),
    highQualityInputPer1M: numeric(env.SOCRATES_MODEL_HIGH_QUALITY_INPUT_COST_PER_1M, 0),
    highQualityOutputPer1M: numeric(env.SOCRATES_MODEL_HIGH_QUALITY_OUTPUT_COST_PER_1M, 0),
    fallbackInputPer1M: numeric(env.SOCRATES_MODEL_FALLBACK_INPUT_COST_PER_1M, 0),
    fallbackOutputPer1M: numeric(env.SOCRATES_MODEL_FALLBACK_OUTPUT_COST_PER_1M, 0),
    embeddingPer1M: numeric(env.SOCRATES_EMBEDDING_COST_PER_1M, 0),
    rerankPer1K: numeric(env.SOCRATES_RERANK_COST_PER_1K, 0)
  };
}

function tierPricing(pricing: AiPricing, tier: AiModelTier) {
  if (tier === "high_quality") {
    return { input: pricing.highQualityInputPer1M, output: pricing.highQualityOutputPer1M };
  }
  if (tier === "fallback" || tier === "deterministic_fallback") {
    return { input: pricing.fallbackInputPer1M, output: pricing.fallbackOutputPer1M };
  }
  return { input: pricing.fastInputPer1M, output: pricing.fastOutputPer1M };
}

export function estimateAiCost(input: {
  pricing: AiPricing;
  modelTier: AiModelTier;
  inputTokens: number;
  outputTokens: number;
  embeddingTokens?: number;
  rerankUnits?: number;
}): AiCostEstimate {
  const selected = tierPricing(input.pricing, input.modelTier);
  const inputCostUsd = componentCost(input.inputTokens, selected.input, 1_000_000);
  const outputCostUsd = componentCost(input.outputTokens, selected.output, 1_000_000);
  const embeddingCostUsd = componentCost(input.embeddingTokens ?? 0, input.pricing.embeddingPer1M, 1_000_000);
  const rerankCostUsd = componentCost(input.rerankUnits ?? 0, input.pricing.rerankPer1K, 1_000);
  // Remove binary addition noise without rounding small reservations down to zero.
  const totalCostUsd = inputCostUsd === null || outputCostUsd === null || embeddingCostUsd === null || rerankCostUsd === null
    ? null : Number((inputCostUsd + outputCostUsd + embeddingCostUsd + rerankCostUsd).toPrecision(15));
  return { inputCostUsd, outputCostUsd, embeddingCostUsd, rerankCostUsd, totalCostUsd };
}

function componentCost(units: number, rate: number, per: number): number | null {
  if (units === 0) return 0;
  const cost = (units / per) * rate;
  return units > 0 && Number.isFinite(cost) && cost > 0 ? cost : null;
}

/** Hosted calls require priced usage. Desktop BYOK has a separate durable
 * request ceiling. Reserve any known components there without reporting
 * their subtotal as the price of the request. */
export function aiCostForReservation(cost: AiCostEstimate, env: GenerationConfiguration): number {
  if (cost.totalCostUsd !== null) return cost.totalCostUsd;
  if (env.RUNTIME_PROFILE !== "desktop-local" && env.OPENAI_API_KEY) {
    throw new AppError(503, "AI pricing is incomplete for this request.", "ai_pricing_unconfigured");
  }
  return (cost.inputCostUsd ?? 0) + (cost.outputCostUsd ?? 0) +
    (cost.embeddingCostUsd ?? 0) + (cost.rerankCostUsd ?? 0);
}
