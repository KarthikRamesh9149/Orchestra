// The SDK flattens output_text and omits refusals. Inspect the original
// Responses payload even when the flattened text looks like valid JSON.
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("openai_generation_invalid");
  return value as Record<string, unknown>;
}

type Output = { type: "message" | "reasoning"; id?: string; parts: string[] };

function checkStatus(item: Record<string, unknown>, added: boolean) {
  if (item.error != null || item.refusal != null || item.incomplete_details != null ||
      (item.status !== undefined && item.status !== "completed" && !(added && item.status === "in_progress"))) {
    throw new Error("openai_generation_incomplete");
  }
}

function outputItem(value: unknown, added = false): Output {
  const item = record(value);
  checkStatus(item, added);
  const { type, id } = item;
  if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("openai_generation_invalid");
  if ((type !== "message" && type !== "reasoning") || (item.role !== undefined && item.role !== "assistant")) {
    throw new Error("openai_generation_unsupported");
  }
  const content = item.content === undefined && (added || type === "reasoning") ? [] : item.content;
  if (!Array.isArray(content)) throw new Error("openai_generation_invalid");
  const parts: string[] = [];
  for (const entry of content) {
    const part = record(entry);
    checkStatus(part, added);
    if (typeof part.text !== "string" || part.type !== (type === "message" ? "output_text" : "reasoning_text")) {
      throw new Error("openai_generation_refused_or_unsupported");
    }
    if (type === "message") parts.push(part.text);
  }
  return { type, id, parts };
}

function completedResponse(value: unknown) {
  const result = record(value);
  checkStatus(result, false);
  if (result.status !== "completed") throw new Error("openai_generation_incomplete");
  let output: Output[];
  if (result.output === undefined && typeof result.output_text === "string") {
    // Injected SDK clients may expose only the aggregate and status.
    output = [{ type: "message", parts: [result.output_text] }];
  } else {
    if (!Array.isArray(result.output)) throw new Error("openai_generation_invalid");
    output = result.output.map(entry => outputItem(entry));
  }
  const text = output.flatMap(item => item.parts).join("");
  if (result.output_text !== undefined && result.output_text !== text) throw new Error("openai_generation_mismatch");
  if (!text.trim()) throw new Error("openai_generation_empty");
  return { text, output };
}

export function completedOpenAiText(value: unknown): string {
  return completedResponse(value).text;
}

// Check item and part markers independently. Comparing only the concatenated
// answer could hide a different item, or a refusal subsequently overwritten.
type StreamItem = {
  type: Output["type"];
  id?: string;
  parts: Map<number, { deltas?: string; done?: string }>;
  done?: string[];
};

function streamItem(items: Map<number | string, StreamItem>, event: Record<string, unknown>,
                    type: Output["type"], id = event.item_id): StreamItem {
  const index = event.output_index;
  if (index !== undefined && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)) {
    throw new Error("openai_generation_invalid");
  }
  if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("openai_generation_invalid");
  const key = index ?? id ?? type;
  const item: StreamItem = items.get(key) ?? { type, id, parts: new Map() };
  if (item.done || item.type !== type || (id !== undefined && item.id !== undefined && item.id !== id)) {
    throw new Error("openai_generation_mismatch");
  }
  item.id ??= id;
  items.set(key, item);
  return item;
}

function verifyItems(items: Map<number | string, StreamItem>, output: Output[]) {
  for (const [key, seen] of items) {
    const matches = typeof key === "number" ? [output[key]] :
      output.filter(item => item.type === seen.type && (seen.id === undefined || seen.id === item.id));
    const item = matches[0];
    if (matches.length !== 1 || !item || seen.type !== item.type || (seen.id !== undefined && seen.id !== item.id) ||
        (seen.done && (seen.done.length !== item.parts.length || seen.done.some((part, i) => part !== item.parts[i])))) {
      throw new Error("openai_generation_mismatch");
    }
    for (const [i, part] of seen.parts) {
      if (i >= item.parts.length || (part.deltas !== undefined && part.deltas !== item.parts[i]) ||
          (part.done !== undefined && part.done !== item.parts[i])) throw new Error("openai_generation_mismatch");
    }
  }
}

/** A stream ending (including an SDK abort) is not a success marker. Check
 * the terminal payload against every emitted character before trimming. */
export async function consumeOpenAiStream(
  events: AsyncIterable<unknown>,
  signal: AbortSignal,
  onDelta: (delta: string, text: string) => void | Promise<void>,
  onProgress?: () => void
): Promise<string> {
  let text = "";
  let completed = false;
  let id: string | undefined;
  const items = new Map<number | string, StreamItem>();
  signal.throwIfAborted();
  for await (const value of events) {
    signal.throwIfAborted();
    onProgress?.();
    const event = record(value);
    if (completed || typeof event.type !== "string" || event.error != null || event.type === "error" ||
        event.type === "response.failed" || event.type === "response.cancelled" || event.type.startsWith("response.refusal.")) {
      throw new Error("openai_generation_invalid_stream");
    }
    const response = event.response === undefined ? undefined : record(event.response);
    if (response?.id !== undefined || (event.type === "response.completed" && id !== undefined)) {
      if (typeof response?.id !== "string" || !response.id || (id !== undefined && response.id !== id)) {
        throw new Error("openai_generation_mismatch");
      }
      id = response.id;
    }
    if (event.type === "response.incomplete") {
      const reason = response?.incomplete_details && record(response.incomplete_details).reason;
      const detail = reason === "max_output_tokens" || reason === "content_filter" ? reason : "unknown";
      throw new Error(`openai_generation_incomplete:${detail}`);
    }
    if (response?.error != null || response?.incomplete_details != null || response?.status === "failed" ||
        response?.status === "cancelled" || response?.status === "incomplete") {
      throw new Error("openai_generation_incomplete");
    }
    if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
      const added = event.type === "response.output_item.added";
      const item = outputItem(event.item, added);
      const seen = streamItem(items, event, item.type, item.id);
      if (!added) seen.done = item.parts;
    } else if (event.type === "response.output_text.delta" || event.type === "response.output_text.done" ||
               event.type === "response.content_part.added" || event.type === "response.content_part.done") {
      const part = event.type.startsWith("response.content_part.") ? record(event.part) : undefined;
      if (part) checkStatus(part, event.type === "response.content_part.added");
      if (part?.type === "reasoning_text") {
        streamItem(items, event, "reasoning");
        continue;
      }
      if (part && part.type !== "output_text") throw new Error("openai_generation_unsupported");
      const item = streamItem(items, event, "message");
      const index = event.content_index === undefined ? 0 : event.content_index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw new Error("openai_generation_invalid");
      const seen = item.parts.get(index) ?? {};
      item.parts.set(index, seen);
      if (event.type === "response.output_text.delta") {
        if (typeof event.delta !== "string" || seen.done !== undefined) throw new Error("openai_generation_invalid_delta");
        if (!event.delta) continue;
        seen.deltas = (seen.deltas ?? "") + event.delta;
        text += event.delta;
        await onDelta(event.delta, text);
        signal.throwIfAborted();
      } else if (event.type !== "response.content_part.added") {
        const marker = part ? part.text : event.text;
        if (typeof marker !== "string" || (seen.done !== undefined && seen.done !== marker) ||
            (seen.deltas !== undefined && seen.deltas !== marker)) throw new Error("openai_generation_mismatch");
        seen.done = marker;
      }
    } else if (event.type === "response.completed") {
      const result = completedResponse(response);
      if (result.text !== text) throw new Error("openai_generation_mismatch");
      verifyItems(items, result.output);
      completed = true;
    }
  }
  signal.throwIfAborted();
  if (!completed) throw new Error("openai_generation_incomplete");
  return text;
}
