import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AppEnv } from "../src/config/env.js";
import { consumeDesktopStream, openAiResponseText } from "../src/desktop/ai-protocols.js";
import { withAiDispatch } from "../src/lib/ai/dispatch.js";
import { OpenAiGenerationProvider } from "../src/lib/ai/openai-generation.js";

const delta = { type: "response.output_text.delta", delta: "Answer " };
const message = (text: string) => ({
  type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }]
});
const response = (text: string) => ({
  id: "resp_synthetic", object: "response", status: "completed", error: null, incomplete_details: null,
  output: [{ type: "reasoning", summary: [] }, message(text)]
});
const itemEvent = (kind: "added" | "done", item: unknown, output_index = 1) => ({
  type: "response.output_item." + kind, output_index, item
});
const done = { type: "response.completed", response: response(delta.delta) };

// Exercise the installed SDK's SSE iterator and output_text aggregation without
// a network connection, including its normal return on a disconnected stream.
function provider(body: unknown) {
  const transport = vi.fn(async () => Array.isArray(body)
    ? new Response(body.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" }
      })
    : Response.json(body));
  vi.stubGlobal("fetch", transport);
  const sdk = new OpenAiGenerationProvider({ OPENAI_API_KEY: "synthetic-local-test" } as AppEnv);
  return { sdk, transport };
}

afterEach(() => vi.unstubAllGlobals());

describe("OpenAI response completion", () => {
  const json = JSON.stringify({ answer: "verified" });
  const request = {
    prompt: "Synthetic question", schema: z.object({ answer: z.string() }),
    fallback: () => ({ answer: "evidence only" })
  };

  it("accepts completed text and excludes reasoning in both runtimes", async () => {
    const result = response(json);
    expect(openAiResponseText(result)).toBe(json);
    await expect(provider(result).sdk.generateObject(request)).resolves.toEqual({ answer: "verified" });
  });

  it.each([
    ["absent", { status: undefined }],
    ["incomplete", { status: "incomplete" }],
    ["cancelled", { status: "cancelled" }],
    ["failed", { status: "failed" }],
    ["error", { error: { code: "server_error" } }],
    ["truncated", { incomplete_details: { reason: "max_output_tokens" } }],
    ["unfinished message", { output: [{ ...message(json), status: "incomplete" }] }],
    ["refused", { output: [message(json), { ...message(""), content: [{ type: "refusal", refusal: "No" }] }] }],
    ["tool request", { output: [message(json), { type: "function_call" }] }],
  ] as const)("does not accept valid JSON with %s completion", async (_name, overrides) => {
    const result = { ...response(json), ...overrides };
    await expect(provider(result).sdk.generateObject(request)).resolves.toEqual(request.fallback());
    expect(() => openAiResponseText(result)).toThrow();
  });

  it("rejects a contradictory SDK text aggregate", () => {
    expect(() => openAiResponseText({ ...response(json), output_text: "different" })).toThrow();
  });

  it("requires exact agreement before trimming the returned answer", async () => {
    const onDelta = vi.fn();
    await expect(provider([delta, done]).sdk.streamText({ prompt: "Question", onDelta, fallback: () => "" }))
      .resolves.toBe("Answer");
    expect(onDelta).toHaveBeenCalledExactlyOnceWith(delta.delta);
  });

  it("supports in-progress reasoning and multi-part messages with each matching text marker", async () => {
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
    const parts = ["Answer", " here"].map(text => ({ type: "output_text", text }));
    const item = { ...message(""), content: parts, id: "msg_1" };
    const events = [
      itemEvent("added", { ...reasoning, status: "in_progress" }, 0),
      itemEvent("done", reasoning, 0),
      itemEvent("added", { ...item, status: "in_progress", content: [] }),
      ...parts.flatMap((part, content_index) => {
        const ref = { output_index: 1, item_id: item.id, content_index };
        return [
          { type: "response.content_part.added", ...ref, part: { type: "output_text", text: "" } },
          { ...delta, ...ref, delta: part.text },
          { type: "response.output_text.done", ...ref, text: part.text },
          { type: "response.content_part.done", ...ref, part }
        ];
      }),
      itemEvent("done", item),
      { ...done, response: { ...done.response, output: [reasoning, item] } }
    ];
    await expect(provider(events).sdk.streamText({ prompt: "Question", onDelta: vi.fn(), fallback: () => "" }))
      .resolves.toBe("Answer here");
    await expect(consumeDesktopStream("openai", (async function* () { yield* events; })(),
      new AbortController().signal, vi.fn(), () => undefined)).resolves.toBe("Answer here");
  });

  it.each([
    ["dropped connection", []],
    ...(["added", "done"] as const).flatMap(kind => [
      ["incomplete item " + kind, [itemEvent(kind, { ...message(""), status: "incomplete" }), done]],
      ["failed item " + kind, [itemEvent(kind, { ...message(""), status: "failed" }), done]],
      ["failed content " + kind, [itemEvent(kind, { ...message(""), content: [
        { type: "output_text", text: delta.delta, status: "failed" }
      ] }), done]],
      ["refused item " + kind, [itemEvent(kind, { ...message(""), content: [{ type: "refusal" }] }), done]],
      ["unsupported item " + kind, [itemEvent(kind, { type: "function_call" }), done]],
      ["invalid reasoning " + kind, [itemEvent(kind, { type: "reasoning", status: "incomplete" }, 0), done]],
    ] as const),
    ["unfinished done item", [itemEvent("done", { ...message(delta.delta), status: "in_progress" }), done]],
    ["different done item", [itemEvent("done", message("Other")), done]],
    ["wrong item index", [itemEvent("done", message(delta.delta), 0), done]],
    ["wrong item ID", [itemEvent("done", { ...message(delta.delta), id: "msg_other" }), done]],
    ["different text marker", [{ type: "response.output_text.done", text: "Answer" }, done]],
    ["different content marker", [{ type: "response.content_part.done", part: { type: "output_text", text: "Answer" } }, done]],
    ["incorrect text item", [{ type: "response.output_text.done", output_index: 0, text: delta.delta }, done]],
    ["incorrect text part", [{ type: "response.output_text.done", content_index: 1, text: delta.delta }, done]],
    ["different response ID", [
      { type: "response.in_progress", response: { id: "resp_other", status: "in_progress" } }, done
    ]],
    ["lost response ID", [
      { type: "response.in_progress", response: { id: "resp_synthetic", status: "in_progress" } },
      { ...done, response: { ...done.response, id: undefined } }
    ]],
    ["failed", [{ type: "response.failed" }, done]],
    ["interrupted response", [{ type: "response.in_progress", response: { status: "failed" } }, done]],
    ["refused content", [{ type: "response.content_part.done", part: { type: "refusal" } }, done]],
    ["cancelled", [{ type: "response.cancelled" }, done]],
    ["provider error", [{ type: "error", code: "server_error" }, done]],
    ["refusal", [{ type: "response.refusal.delta", delta: "No" }, done]],
    ["missing final response", [{ type: "response.completed" }]],
    ["different final text", [{ ...done, response: response("Answer") }]],
    ["malformed delta", [{ type: "response.output_text.delta", delta: 42 }, done]],
    ["failed final response", [{ ...done, response: { ...done.response, status: "failed" } }]],
    ["duplicate completion", [done, done]],
    ["late output", [done, delta]],
  ] as const)("rejects %s after a delta in both runtimes", async (_name, tail) => {
    const events = [delta, ...tail];
    const onDelta = vi.fn(), fallback = vi.fn(() => "evidence only");
    await expect(provider(events).sdk.streamText({ prompt: "Question", onDelta, fallback })).rejects.toThrow();
    expect(onDelta).toHaveBeenCalledExactlyOnceWith(delta.delta);
    expect(fallback).not.toHaveBeenCalled();
    onDelta.mockClear();
    await expect(consumeDesktopStream("openai", (async function* () { yield* events; })(),
      new AbortController().signal, onDelta, () => undefined)).rejects.toThrow();
    expect(onDelta).toHaveBeenCalledExactlyOnceWith(delta.delta);
  });

  it("keeps the evidence-only fallback when no output has been delivered", async () => {
    const onDelta = vi.fn();
    await expect(provider([]).sdk.streamText({ prompt: "Question", onDelta, fallback: () => "evidence only" }))
      .resolves.toBe("evidence only");
    expect(onDelta).toHaveBeenCalledExactlyOnceWith("evidence only");
  });

  it.each(["structured", "stream"])("withholds the %s fallback after lost authorization", async kind => {
    const { sdk, transport } = provider(response(json));
    const fallback = vi.fn(request.fallback), onDelta = vi.fn();
    const result = withAiDispatch(async () => { throw new Error("private diagnostic"); }, async () =>
      kind === "structured" ? sdk.generateObject({ ...request, fallback }) :
        sdk.streamText({ prompt: "Question", onDelta, fallback: () => fallback().answer }));
    await expect(result).rejects.toMatchObject({ code: "source_access_changed" });
    expect(transport).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(onDelta).not.toHaveBeenCalled();
  });

  it("does not turn a quiet stream timeout into success or fallback", async () => {
    const { sdk, transport } = provider([]);
    const fallback = vi.fn(() => "evidence only"), onDelta = vi.fn();
    let close!: () => void;
    transport.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        close = () => controller.close();
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta)}\n\n`));
      }
    }), { headers: { "content-type": "text/event-stream" } }));
    try {
      await expect(sdk.streamText({ prompt: "Question", timeoutMs: 50, onDelta, fallback }))
        .rejects.toThrow("generation_inactivity_timeout");
    } finally {
      close();
    }
    expect(onDelta).toHaveBeenCalledExactlyOnceWith(delta.delta);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("rejects promptly if a consumer stalls during cancellation", async () => {
    const controller = new AbortController();
    const { sdk } = provider([delta, done]);
    const result = sdk.streamText({
      prompt: "Question", signal: controller.signal, fallback: () => "evidence only",
      onDelta: () => { controller.abort(); return new Promise<void>(() => undefined); }
    });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  }, 1000);

  it.each(["before dispatch", "during authorization", "on the last delta", "on fallback"])(
    "honours cancellation %s", async when => {
      const controller = new AbortController();
      const { sdk, transport } = provider(when === "on fallback" ? [] : [delta, done]);
      const onDelta = vi.fn(() => controller.abort());
      const fallback = vi.fn(() => "evidence only");
      if (when === "before dispatch") controller.abort();
      const result = withAiDispatch(async () => {
        if (when === "during authorization") controller.abort();
      }, () => sdk.streamText({ prompt: "Question", onDelta, fallback, signal: controller.signal }));
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      if (when === "before dispatch" || when === "during authorization") {
        expect(transport).not.toHaveBeenCalled();
        expect(onDelta).not.toHaveBeenCalled();
      }
      expect(fallback).toHaveBeenCalledTimes(when === "on fallback" ? 1 : 0);
    }
  );
});
