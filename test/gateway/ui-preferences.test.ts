import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";

const ADMIN = "adm-SYNTHETIC_FIXTURE-0001";
const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };

function fakeKv() {
  const entries = new Map<string, string>();
  const ops: { method: string; search: string }[] = [];
  let down = false;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    ops.push({ method, search: url.search });
    if (down) return new Response("busy", { status: 503 });
    if (method === "GET") {
      const hit = entries.get(url.pathname);
      return hit === undefined ? new Response("no", { status: 404 }) : new Response(hit);
    }
    if (method === "PUT") {
      entries.set(url.pathname, String(init?.body));
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 405 });
  }) as unknown as typeof fetch;
  const client = new HoardKvClient({ baseUrl: "http://kv.example.invalid", token: "kv-SYNTHETIC_FIXTURE", fetch: fetchImpl, log: () => {} });
  return { client, entries, ops, setDown: (v: boolean) => { down = v; } };
}

const app = (kv?: HoardKvClient) => createAdminApp({ store: new MemoryGatewayStore(), adminToken: ADMIN, now: () => new Date("2026-12-10T00:00:00Z"), ...(kv ? { uiPreferencesKv: kv } : {}) });
const patch = (a: ReturnType<typeof app>, body: unknown) => a.request("/ui-preferences", { method: "PATCH", headers: auth, body: JSON.stringify(body) });

describe("HoardKvClient durable put", () => {
  test("omits expiration_ttl when no ttl is given, sends it when one is", async () => {
    const kv = fakeKv();
    expect(await kv.client.putJson("durable", { a: 1 })).toBe(true);
    expect(await kv.client.putJson("short", { a: 1 }, 600)).toBe(true);
    expect(kv.ops[0]?.search).toBe("");
    expect(kv.ops[1]?.search).toBe("?expiration_ttl=600");
  });
});

describe("gateway GET and PATCH /ui-preferences", () => {
  test("need the admin token", async () => {
    const a = app();
    expect((await a.request("/ui-preferences")).status).toBe(401);
    expect((await a.request("/ui-preferences", { method: "PATCH", body: "{}" })).status).toBe(401);
  });

  test("answer empty pages when nothing is saved", async () => {
    const res = await app().request("/ui-preferences", { headers: auth });
    expect(await res.json()).toEqual({ pages: {} });
  });

  test("merge keys per page, store durably in the KV and read them back", async () => {
    const kv = fakeKv();
    const a = app(kv.client);
    expect((await patch(a, { page: "usage", filters: { g: "month", metric: "cost" } })).status).toBe(200);
    const res = await patch(a, { page: "usage", filters: { metric: "tokens", since: 30, used: true, gone: null } });
    expect(await res.json()).toEqual({ pages: { usage: { g: "month", metric: "tokens", since: 30, used: true, gone: null } } });
    expect(kv.ops.filter((o) => o.method === "PUT").every((o) => o.search === "")).toBe(true);
    // A second gateway on the same KV sees it.
    const other = app(kv.client);
    expect(await (await other.request("/ui-preferences", { headers: auth })).json()).toEqual({ pages: { usage: { g: "month", metric: "tokens", since: 30, used: true, gone: null } } });
  });

  test("fail open: a KV outage keeps the in-process copy and never errors", async () => {
    const kv = fakeKv();
    const a = app(kv.client);
    kv.setDown(true);
    expect((await patch(a, { page: "sessions", filters: { view: "all" } })).status).toBe(200);
    const res = await a.request("/ui-preferences", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pages: { sessions: { view: "all" } } });
  });

  test("a KV GET error never writes back: PUT is not called and saved pages are preserved", async () => {
    const kv = fakeKv();
    const a = app(kv.client);
    expect((await patch(a, { page: "usage", filters: { g: "month" } })).status).toBe(200);
    expect((await patch(a, { page: "logs", filters: { q: "x" } })).status).toBe(200);
    const stored = [...kv.entries.values()][0];
    kv.setDown(true);
    const before = kv.ops.filter((o) => o.method === "PUT").length;
    await patch(a, { page: "sessions", filters: { view: "all" } });
    expect(kv.ops.filter((o) => o.method === "PUT").length).toBe(before);
    kv.setDown(false);
    expect([...kv.entries.values()][0]).toBe(stored);
    expect(await (await a.request("/ui-preferences", { headers: auth })).json()).toEqual({ pages: { usage: { g: "month" }, logs: { q: "x" } } });
  });

  test("reject a bad page, bad keys, bad values, too many keys and a large body", async () => {
    const a = app();
    for (const body of [
      { page: "Usage", filters: {} },
      { page: "x".repeat(41), filters: {} },
      { page: "__proto__", filters: {} },
      { page: "usage", filters: { "bad key": "x" } },
      { page: "usage", filters: { k: { nested: 1 } } },
      { page: "usage", filters: { k: "x".repeat(2000) } },
      { page: "usage", filters: ["a"] },
      { page: "usage", filters: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"])) },
    ]) expect((await patch(a, body)).status).toBe(400);
    expect((await a.request("/ui-preferences", { method: "PATCH", headers: auth, body: "{nope" })).status).toBe(400);
    expect((await a.request("/ui-preferences", { method: "PATCH", headers: auth, body: JSON.stringify({ page: "usage", filters: { k: "x" }, pad: "y".repeat(70_000) }) })).status).toBe(400);
    expect(await (await a.request("/ui-preferences", { headers: auth })).json()).toEqual({ pages: {} });
  });
});
