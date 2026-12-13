import OpenAI from "openai";
import { AppError } from "../../app/errors.js";
import type { AppEnv } from "../../config/env.js";
import { createOpenAiClient } from "./openai-client.js";
import type { EmbeddingProvider } from "./provider.js";

export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  private readonly client: OpenAI;

  constructor(private readonly env: AppEnv) {
    this.client = createOpenAiClient({ apiKey: env.OPENAI_API_KEY });
  }

  async embedText(input: string) {
    try {
      const response = await this.client.embeddings.create({
        model: this.env.OPENAI_EMBEDDING_MODEL,
        input
      });

      return response.data[0]?.embedding ?? [];
    } catch {
      // SDK exceptions may include input content, headers or local network paths.
      throw new AppError(503, "OpenAI embedding request failed", "embedding_provider_failed", { provider: "openai" });
    }
  }
}
