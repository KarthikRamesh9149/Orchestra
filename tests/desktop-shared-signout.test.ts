import { afterEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedConnectionStore } from "../apps/desktop/src/shared-store.js";
import { SharedHttp } from "../apps/desktop/src/shared-http.js";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const server = { id, serverId: id, origin: "https://team.invalid", name: "Synthetic team" };
const original = { accessToken: "private-access", refreshToken: "private-refresh" };
const rotated = { accessToken: "rotated-access", refreshToken: "rotated-refresh" };
const manifest = {
  product: "orchestra", protocol: 1, minClientProtocol: 1, maxClientProtocol: 1,
  serverId: id, mode: "self-hosted", capabilities: ["bearer-sessions-v1"],
  offlineCache: { enabled: true, readOnly: true, ttlSeconds: 60, maxBytes: 4096 }
};
const request = (path: string, method = "POST") => new Request("orchestra://app/v1/" + path, {
  method, ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {})
});
const documents = "projects/" + id + "/documents";
const logout = () => request("auth/logout");
const success = () => Response.json({ data: { ok: true }, error: null });
const refused = (status: number) => Response.json({ data: null, error: { code: "shared_session_expired", message: "Private upstream detail" } }, { status });
const roots: string[] = [];
const transports: SharedHttp[] = [];
afterEach(async () => {
  for (const http of transports.splice(0)) http.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// The actual encrypted registry and isolated transport run against a
// synthetic key and network. No operating system credentials are used.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orchestra-sign-out-"));
  roots.push(root);
  const key = randomBytes(32);
  const protection = {
    isEncryptionAvailable: () => true,
    encryptString(text: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decryptString(data: Buffer) {
      const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
    }
  };
  const reopen = () => new SharedConnectionStore(root, protection);
  const store = reopen();
  await store.add(server);
  await store.add({ ...server, id: other, serverId: other, origin: "https://other.invalid" });
  await store.grants(id).write(original);
  await store.grants(other).write(rotated);
  function open(network: (url: string, init: RequestInit) => Promise<Response>, registry = store) {
    const http = new SharedHttp(server, registry.grants(id), network, { onOffline: vi.fn(), invalidateView: vi.fn() });
    transports.push(http);
    return http;
  }
  return { root, store, reopen, open, protection };
}

async function expectLocked(http: SharedHttp) {
  for (const blocked of [
    request("auth/bootstrap"), request("auth/refresh"), request("auth/login"), request("me/profile", "GET"),
    request(documents, "GET"), request("me/workspaces/switch"), request("auth/password/change"),
    request("me/sessions/" + id, "DELETE")
  ]) {
    const response = await http.handle(blocked);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ data: null, error: { code: "shared_logout_pending" } });
  }
  await expect(http.transferSession()).rejects.toThrow();
}

describe("Shared sign-out intent", () => {
  it.each(["lost", "rejected", "invalid", "missing", "conflicting", "handshake"] as const)(
    "does not unlock after a %s acknowledgement, including after reopening", async mode => {
      const { store, root, open, reopen } = await fixture();
      const network = vi.fn(async (url: string) => {
        if (url.endsWith("/manifest") && mode !== "handshake") return Response.json({ data: manifest });
        if (mode === "lost" || mode === "handshake") throw new Error("offline");
        if (mode === "rejected") return refused(403);
        if (mode === "invalid") return new Response("invalid");
        if (mode === "missing") return Response.json({ data: {} });
        return Response.json({ data: { ok: true }, error: { message: "unconfirmed" } });
      });
      const http = open(network);
      const pin = await http.transferSession();
      const response = await http.handle(logout());
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toMatch(/private|shared_session_expired/i);
      expect(pin.signal.aborted).toBe(true);
      expect(await store.grants(id).read()).toEqual({ ...original, logoutPending: true });
      await expectLocked(http);
      expect(network).toHaveBeenCalledTimes(mode === "handshake" ? 1 : 2);
      http.close();

      const again = reopen();
      expect((await readFile(join(root, "connections.enc"))).includes(Buffer.from("logoutPending"))).toBe(false);
      expect(await again.grants(other).read()).toEqual(rotated);
      expect((await again.list())[0]).toEqual(server);
      const retry = vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/manifest")) return Response.json({ data: manifest });
        expect(url).toBe(server.origin + "/v1/auth/logout");
        expect(JSON.parse(String(init.body))).toEqual({ refreshToken: original.refreshToken });
        return success();
      });
      const next = open(retry, again);
      await expectLocked(next);
      expect(retry).not.toHaveBeenCalled();
      expect(await (await next.handle(logout())).json()).toEqual({ data: { ok: true }, error: null, meta: null });
      expect(await again.grants(id).read()).toBeNull();
      expect((await next.handle(request("auth/bootstrap"))).status).toBe(401);
      expect(retry).toHaveBeenCalledTimes(2);
    }
  );

  it("persists intent before network dispatch and invalidates a second transport's preview and stale registry writer", async () => {
    const { open, store, reopen } = await fixture();
    const stale = open(vi.fn());
    const pin = await stale.transferSession();
    let started!: () => void, release!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const http = open(async () => {
      started();
      await wait;
      return Response.json({ data: manifest });
    });
    const attempt = http.handle(logout());
    try {
      await pending;
      expect(await reopen().grants(id).read()).toEqual({ ...original, logoutPending: true });
      await expect(pin.verify()).rejects.toThrow();
      await expectLocked(stale);
      await expect(store.grants(id).replace(original, rotated, () => true)).rejects.toThrow("saved session changed");
      http.close();
    } finally { release(); }
    expect((await attempt).status).toBe(409);
    expect(await reopen().grants(id).read()).toEqual({ ...original, logoutPending: true });
  });

  it.each(["lost", "expired"] as const)("preserves intent through token rotation on an explicit rejection (%s)", async outcome => {
    const { open, store, reopen } = await fixture();
    let attempts = 0;
    const network = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/manifest")) return Response.json({ data: manifest });
      if (url.endsWith("/refresh")) return outcome === "expired" ? refused(401) : Response.json({ data: rotated });
      if (++attempts === 1) return refused(401);
      expect(JSON.parse(String(init.body))).toEqual({ refreshToken: rotated.refreshToken });
      throw new Error("reply lost");
    });
    const http = open(network);
    const result = await http.handle(logout());
    if (outcome === "expired") {
      expect(result.status).toBe(401);
      expect(await result.json()).toMatchObject({ error: { code: "shared_session_expired" } });
      expect(await store.grants(id).read()).toBeNull();
      expect(attempts).toBe(1);
    } else {
      expect(result.status).toBe(503);
      expect(await reopen().grants(id).read()).toEqual({ ...rotated, logoutPending: true });
      await expectLocked(open(vi.fn(), reopen()));
      expect(attempts).toBe(2);
    }
  });

  it("withdraws a previously cached document and permits only logout after going offline", async () => {
    const { open, store } = await fixture();
    let offline = false;
    const network = vi.fn(async (url: string) => {
      if (offline) throw new Error("offline");
      if (url.endsWith("/manifest")) return Response.json({ data: manifest });
      if (url.endsWith("/logout")) return success();
      const body = JSON.stringify({ data: [{ title: "Private agreement" }] });
      return new Response(body, { headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } });
    });
    const http = open(network);
    expect((await http.handle(request(documents, "GET"))).ok).toBe(true);
    offline = true;
    expect((await http.handle(request(documents, "GET"))).headers.get("x-orchestra-offline")).toBe("read-only");
    expect((await http.handle(logout())).status).toBe(503);
    await expectLocked(http);
    offline = false;
    expect((await http.handle(logout())).ok).toBe(true);
    expect(await store.grants(id).read()).toBeNull();
  });

  it.each(["cache", "response", "stream"] as const)(
    "does not release a delayed %s from another transport after sign-out starts", async mode => {
      const { open } = await fixture();
      let started!: () => void, release!: () => void;
      const pending = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let first = true;
      const old = open(async url => {
        if (url.endsWith("/manifest")) return Response.json({ data: manifest });
        const body = JSON.stringify({ data: [{ title: "Sensitive document" }] });
        const headers = { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
        if (first) { first = false; return new Response(body, { headers }); }
        if (mode === "cache") { started(); await gate; throw new Error("lost"); }
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            started();
            await gate;
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          }
        }, { highWaterMark: 0 }), { headers });
      });
      expect((await old.handle(request(documents, "GET"))).ok).toBe(true);
      const inFlight = old.handle(request(mode === "stream" ? "me/profile" : documents, "GET"))
        .then(async result => ({ ok: result.ok, offline: result.headers.get("x-orchestra-offline"), text: await result.text() }))
        .catch(() => null);
      try {
        await pending;
        const otherWindow = open(async url => url.endsWith("/manifest") ? Response.json({ data: manifest }) : refused(403));
        expect((await otherWindow.handle(logout())).status).toBe(403);
      } finally { release(); }
      const result = await inFlight;
      if (mode === "stream") expect(result).toBeNull();
      else {
        expect(result).toMatchObject({ ok: false, offline: null });
        expect(result?.text).not.toContain("Sensitive document");
      }
      await expectLocked(old);
    }
  );

  it.each(["existing", "reopened"] as const)("never signs out a replacement actor from the %s retry view", async mode => {
    const { open, store } = await fixture();
    const network = vi.fn(async (url: string) => url.endsWith("/manifest") ? Response.json({ data: manifest }) : refused(403));
    const initial = open(network);
    expect((await initial.handle(logout())).status).toBe(403);
    const locked = mode === "existing" ? initial : open(network);
    expect((await locked.handle(request("auth/bootstrap"))).status).toBe(409);
    await store.grants(id).write(rotated);
    network.mockClear();
    await expectLocked(locked);
    const response = await locked.handle(logout());
    expect(response.status).toBe(409);
    expect(network).not.toHaveBeenCalled();
    expect(await store.grants(id).read()).toEqual(rotated);
  });

  it("does not send an authorized request if the protected intent cannot be saved", async () => {
    const { open, store, protection } = await fixture();
    const network = vi.fn(async () => success());
    const http = open(network);
    const encrypted = protection.encryptString;
    protection.encryptString = () => { throw new Error("Registry unavailable"); };
    expect((await http.handle(logout())).status).toBe(503);
    expect(network).not.toHaveBeenCalled();
    await expectLocked(http);
    expect(await store.grants(id).read()).toEqual(original);
    protection.encryptString = encrypted;
  });
});
