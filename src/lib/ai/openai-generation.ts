import type OpenAI from "openai";
import type { z } from "zod";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { completedOpenAiText, consumeOpenAiStream } from "./openai-completion.js";
import { createOpenAiClient } from "./openai-client.js";
import type { GenerationInput, GenerationProvider, TextStreamInput } from "./provider.js";

const DEFAULT_OPENAI_GENERATION_MODEL = "gpt-5.4-mini";

// A revoked source cannot be used in an evidence-only fallback either. The
// SDK wraps fetch failures, including our local dispatch guard, in an Error.
function rethrowAccessChange(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof AppError ? error.cause : error;
  if (cause instanceof AppError && cause.code === "source_access_changed") throw cause;
}

export class OpenAiGenerationProvider implements GenerationProvider {
  private readonly client: OpenAI;

  constructor(private readonly env: AppEnv) {
    this.client = createOpenAiClient({ apiKey: env.OPENAI_API_KEY! });
  }

  async generateObject<TSchema extends z.ZodTypeAny>(input: GenerationInput<TSchema>) {
    const abortController = new AbortController();
    const timeout = input.timeoutMs
      ? setTimeout(() => abortController.abort(), input.timeoutMs)
      : null;
    try {
      const resolvedModel = this.resolveModel(input.model);
      const response = await this.client.responses.create(
        {
          model: resolvedModel,
          instructions: this.buildSystemPrompt(input.systemPrompt),
          input: `${input.prompt}\n\nReturn the result as valid JSON.`,
          max_output_tokens: input.maxOutputTokens ?? 4000,
          ...this.reasoningParam(resolvedModel, input.task),
          text: { format: { type: "json_object" } },
          store: false
        },
        { signal: abortController.signal }
      );
      abortController.signal.throwIfAborted();
      const text = completedOpenAiText(response);
      return input.schema.parse(this.parseJsonObject(text));
    } catch (error) {
      rethrowAccessChange(error);
      return input.schema.parse(input.fallback());
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async streamText(input: TextStreamInput) {
    input.signal?.throwIfAborted();
    const controller = new AbortController();
    const { signal } = controller;
    const abortFromCaller = () => controller.abort(input.signal?.reason);
    input.signal?.addEventListener("abort", abortFromCaller, { once: true });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const progress = () => {
      if (!input.timeoutMs) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(new Error("generation_inactivity_timeout")), input.timeoutMs);
    };
    progress();
    // The SDK can close its iterator quietly on abort. A stalled consumer
    // can also keep awaiting a delta after the caller has already cancelled.
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    try {
      return await Promise.race([this.readStream(input, signal, progress), cancelled]);
    } finally {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  private async readStream(input: TextStreamInput, signal: AbortSignal, progress: () => void) {
    let started = false;
    try {
      const resolvedModel = this.resolveModel(input.model);
      const stream = await this.client.responses.create(
        {
          model: resolvedModel,
          instructions: input.systemPrompt ?? "Answer the user directly.",
          input: input.prompt,
          max_output_tokens: input.maxOutputTokens ?? 4000,
          ...this.reasoningParam(resolvedModel, input.task),
          stream: true,
          store: false
        },
        { signal }
      );
      const text = await consumeOpenAiStream(stream, signal, delta => {
        started = true;
        return input.onDelta(delta);
      }, progress);
      return text.trim();
    } catch (error) {
      signal.throwIfAborted();
      rethrowAccessChange(error);
      // Never splice fallback text into a partially delivered answer.
      if (started) throw error;
      const fallback = input.fallback();
      signal.throwIfAborted();
      await input.onDelta(fallback);
      signal.throwIfAborted();
      return fallback;
    }
  }

  private resolveModel(model: string | undefined) {
    if (model && !model.toLowerCase().includes("claude")) {
      return model;
    }

    return this.env.SOCRATES_MODEL ?? this.env.OPENAI_GENERATION_MODEL ?? DEFAULT_OPENAI_GENERATION_MODEL;
  }

  private buildSystemPrompt(systemPrompt: string | undefined) {
    const jsonInstruction = "Return valid JSON only. Do not include markdown fences, commentary, or omitted fields.";
    if (!systemPrompt) {
      return jsonInstruction;
    }
    if (/\bjson\b/i.test(systemPrompt)) {
      return systemPrompt;
    }
    return `${systemPrompt}\n\n${jsonInstruction}`;
  }

  private reasoningParam(model: string, task?: string) {
    if (!/^(gpt-5|o[0-9])/.test(model)) return {};
    // Interactive v1 chat is already grounded and ranked before generation.
    // Minimal reasoning materially improves time-to-first-token while the
    // stricter evidence prompt and post-generation citations preserve safety.
    const interactiveV1 = task?.startsWith("socrates_v1_");
    // GPT-5.4 mini and nano reject the older `minimal` value. Use `none` for
    // the latency-sensitive v1 path; the evidence ranking and system policy
    // already provide the required grounding constraints.
    const effort: "none" | "low" = interactiveV1 && /^gpt-5\.4-(?:mini|nano)/i.test(model)
      ? "none"
      : "low";
    return { reasoning: { effort } };
  }

  private parseJsonObject(text: string) {
    try {
      return JSON.parse(text);
    } catch {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start >= 0 && end > start) {
        return JSON.parse(text.slice(start, end + 1));
      }
      throw new Error("openai_generation_invalid_json");
    }
  }
}
