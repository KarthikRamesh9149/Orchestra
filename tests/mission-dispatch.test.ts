import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyAiDispatch, withAiDispatch } from "../src/lib/ai/dispatch.js";
import { createOpenAiClient } from "../src/lib/ai/openai-client.js";

afterEach(() => vi.unstubAllGlobals());

describe("live authority at the provider transport", () => {
  it.each([408, 409, 429, 503, "connection"] as const)("sends once per reservation on %s", async status => {
    const send = vi.fn(async (_url: unknown, _init: RequestInit) => {
      if (status === "connection") throw new TypeError("connection failed");
      return new Response("{}", { status, headers: { "retry-after-ms": "1" } });
    });
    vi.stubGlobal("fetch", send);
    const sdk = createOpenAiClient({ baseURL: "https://fixture.invalid/v1", apiKey: "fixture" });
    const verify = vi.fn(async () => undefined);
    await expect(withAiDispatch(verify, () =>
      sdk.embeddings.create({ model: "fixture", input: "synthetic" }).then(r => r)
    )).rejects.toBeInstanceOf(Error);
    expect(send).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].redirect).toBe("error");
  });

  it("rechecks on SDK retry and withholds both the request and database exception after withdrawal", async () => {
    let active = true;
    const seen: unknown[] = [];
    const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      seen.push(init.body);
      active = false;
      return new Response("{}", { status: 503, headers: { "retry-after-ms": "2" } });
    });
    vi.stubGlobal("fetch", fetch);
    // Exercise the transport safeguard even if a future caller explicitly enables SDK retries.
    const sdk = createOpenAiClient({ baseURL: "https://fixture.invalid/v1", apiKey: "fixture" })
      .withOptions({ maxRetries: 1 });
    const check = vi.fn(async () => { if (!active) throw new Error("private authority diagnostic"); });
    const outcome = await withAiDispatch(check, () =>
      sdk.embeddings.create({ model: "fixture", input: "synthetic query" }).then(() => "unexpected", e => e));
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome.cause).toMatchObject({ code: "source_access_changed" });
    expect(String(outcome.cause)).not.toContain("private authority");
    expect(check).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(seen)).not.toContain("authority");
  });

  it("isolates concurrent principals and composes nested checks even after asynchronous queueing", async () => {
    const calls: string[] = [];
    const results = await Promise.allSettled(["allow", "deny"].map(id =>
      withAiDispatch(async () => {
        calls.push(id);
        if (id === "deny") throw new Error("private diagnostic");
      }, () => withAiDispatch(async () => { calls.push("nested-" + id); }, async () => {
        await new Promise(resolve => setImmediate(resolve));
        await verifyAiDispatch();
        return id;
      }))));
    expect(results[0]).toEqual({ status: "fulfilled", value: "allow" });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "source_access_changed" } });
    expect(calls.sort()).toEqual(["allow", "deny", "nested-allow"]);
    await verifyAiDispatch();
    expect(calls).toHaveLength(3);
  });
});
