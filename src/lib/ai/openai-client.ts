import { verifyAiDispatch } from "./dispatch.js";
import OpenAI, { type ClientOptions } from "openai";

/**
 * Construct an OpenAI client that uses the runtime's native `fetch` (undici on
 * Node 18+) instead of the SDK's bundled node-fetch.
 *
 * The bundled node-fetch shim hits `FetchError: ... Premature close` on some
 * container↔OpenAI network paths (observed consistently on Railway → OpenAI,
 * where native fetch to the same endpoint succeeds). Forcing native fetch makes
 * embeddings, generation, transcription, and web search reliable in production.
 */
export function createOpenAiClient(options: Omit<ClientOptions, "maxRetries">): OpenAI {
  // Each application call has one reservation. A retry or a redirect could
  // disclose data again and incur a second charge without a new reservation.
  const transport = globalThis.fetch;
  const guarded = async (input: Parameters<typeof transport>[0], init?: RequestInit) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    await verifyAiDispatch();
    signal?.throwIfAborted();
    return transport(input, { ...init, redirect: "error" });
  };
  return new OpenAI({
    ...options,
    maxRetries: 0,
    fetch: guarded as unknown as ClientOptions["fetch"]
  });
}
