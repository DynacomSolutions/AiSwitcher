import { describe, expect, test } from "bun:test";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { createHash } from "node:crypto";
import { MODELS_CACHE_EXEMPT, ModelsListCache, CODEX_MODELS_FRESH_MS, CODEX_MODELS_RETRY_MS, listKeyHeaders, listCacheRequest } from "../../src/gateway/models-cache.ts";

// The provider list cache on its own: replicas share through the KV layer, and providers never share keys.

function fakeKv(): { kv: HoardKvClient; store: Map<string, string> } {
  const store = new Map<string, string>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const key = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
    if (init?.method === "PUT") {
      store.set(key, String(init.body));
      return new Response("{}", { status: 200 });
    }
    const v = store.get(key);
    return v === undefined ? new Response("", { status: 404 }) : new Response(v, { status: 200 });
  }) as typeof fetch;
  return { kv: new HoardKvClient({ baseUrl: "http://kv.test", fetch: fetchImpl, log: () => {} }), store };
}
const list = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ id })) });
const flush = () => new Promise((r) => setTimeout(r, 20));

describe("ModelsListCache", () => {
  test("a second replica with an empty memory reads the list from the KV layer", async () => {
    const { kv } = fakeKv();
    let t = 1_000_000;
    const mk = () => new ModelsListCache("grok", kv, () => {}, () => {}, () => t);
    await mk().read("a", "http://up/models", async () => list("grok-4.7"));
    await flush();
    let calls = 0;
    const res = await mk().read("a", "http://up/models", async () => {
      calls++;
      return list("other");
    });
    expect(await res?.json()).toEqual({ data: [{ id: "grok-4.7" }] });
    expect(calls).toBe(0);
    // Stale on that replica: an upstream failure still serves the shared list.
    t += CODEX_MODELS_FRESH_MS + 1;
    const stale = await mk().read("a", "http://up/models", async () => new Response("no", { status: 503 }));
    expect(stale?.status).toBe(200);
    expect(await stale?.json()).toEqual({ data: [{ id: "grok-4.7" }] });
  });

  test("two providers with the same account name and URL keep their own lists", async () => {
    const { kv } = fakeKv();
    const now = () => 1_000_000;
    await new ModelsListCache("grok", kv, () => {}, () => {}, now).read("a", "http://up/models", async () => list("g"));
    const kimi = await new ModelsListCache("kimi", kv, () => {}, () => {}, now).read("a", "http://up/models", async () => list("k"));
    expect(await kimi?.json()).toEqual({ data: [{ id: "k" }] });
  });

  test("only Gemini is exempt", () => {
    expect(MODELS_CACHE_EXEMPT).toEqual(["gemini"]);
  });

  test("caches non-empty items lists (grokbuild) and never replaces them with an empty items list", async () => {
    const { kv } = fakeKv();
    let t = 1_000_000;
    const cache = new ModelsListCache("grokbuild", kv, () => {}, () => {}, () => t);
    const first = await cache.read("a", "http://up/v1/models", async () => Response.json({ items: [{ id: "grok-code-fast-1" }] }));
    expect(first?.status).toBe(200);
    expect(await first?.json()).toEqual({ items: [{ id: "grok-code-fast-1" }] });
    t += CODEX_MODELS_FRESH_MS + 1;
    const stale = await cache.read("a", "http://up/v1/models", async () => Response.json({ items: [] }));
    expect(stale?.status).toBe(200);
    expect(await stale?.json()).toEqual({ items: [{ id: "grok-code-fast-1" }] });
  });
});

describe("ModelsListCache edge cases", () => {
  const mk = (provider = "grok", kv?: HoardKvClient, t = { v: 1_000_000 }) => ({ c: new ModelsListCache(provider, kv, () => {}, () => {}, () => t.v), t });

  test("two accounts of one provider keep their own lists", async () => {
    const { c } = mk();
    await c.read("a", "http://up/models", async () => list("only-a"));
    const b = await c.read("b", "http://up/models", async () => list("only-b"));
    expect(await b?.json()).toEqual({ data: [{ id: "only-b" }] });
  });

  for (const [name, body, type] of [["{}", "{}", "application/json"], ["HTML", "<html>blocked</html>", "text/html"]] as const) {
    test(`a stale list survives a 200 with ${name}`, async () => {
      const { c, t } = mk();
      await c.read("a", "http://up/models", async () => list("good"));
      t.v += CODEX_MODELS_FRESH_MS + 1;
      const res = await c.read("a", "http://up/models", async () => new Response(body, { status: 200, headers: { "content-type": type } }));
      expect(await res?.json()).toEqual({ data: [{ id: "good" }] });
      await flush();
      t.v += CODEX_MODELS_FRESH_MS + 1;
      const again = await c.read("a", "http://up/models", async () => new Response(body, { status: 200 }));
      expect(await again?.json()).toEqual({ data: [{ id: "good" }] });
    });
  }

  test("many stale keys that fail keep the backoff map small, and it expires", async () => {
    const { c, t } = mk();
    for (let i = 0; i < 600; i++) await c.read("a", `http://up/models?limit=${i}`, async () => list("good"));
    t.v += CODEX_MODELS_FRESH_MS + 1;
    for (let i = 0; i < 600; i++) await c.read("a", `http://up/models?limit=${i}`, async () => new Response("x", { status: 500 }));
    await flush();
    const priv = c as unknown as { retryAt: Map<string, unknown> };
    expect(priv.retryAt.size).toBeLessThanOrEqual(256);
    t.v += CODEX_MODELS_RETRY_MS + 1;
    await c.read("a", "http://up/models?limit=again", async () => list("good"));
    t.v += CODEX_MODELS_FRESH_MS + 1;
    await c.read("a", "http://up/models?limit=again", async () => new Response("x", { status: 500 }));
    await flush();
    expect(priv.retryAt.size).toBe(1);
  });

  test("an account with no list is never refused after a network error: it calls the provider again", async () => {
    const { c } = mk();
    let calls = 0;
    expect(await c.read("a", "http://up/models", async () => (calls++, Promise.reject(new TypeError("network"))))).toBeUndefined();
    const second = await c.read("a", "http://up/models", async () => (calls++, list("m")));
    expect(second?.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("a stored HTTP error is never replayed to a later caller", async () => {
    const { c } = mk();
    const first = await c.read("a", "http://up/models", async () => new Response("slow down", { status: 429 }));
    expect(first?.status).toBe(429);
    let calls = 0;
    const second = await c.read("a", "http://up/models", async () => (calls++, list("m")));
    expect(second?.status).toBe(200);
    expect(calls).toBe(1);
    const third = await mk().c.read("b", "http://up/models", async () => new Response("no", { status: 403 }));
    expect(third?.status).toBe(403);
  });

  test("parallel cold callers share ONE read, and all get its error whole", async () => {
    const { c } = mk();
    let calls = 0;
    const slow = async () => (calls++, await flush(), new Response("slow down", { status: 429, headers: { "retry-after": "7" } }));
    const all = await Promise.all([c.read("a", "http://up/models", slow), c.read("a", "http://up/models", slow), c.read("a", "http://up/models", slow)]);
    expect(calls).toBe(1);
    for (const r of all) {
      expect(r?.status).toBe(429);
      expect(r?.headers.get("retry-after")).toBe("7");
      expect(await r?.text()).toBe("slow down");
    }
  });

  test("a stale list in backoff is served without a second provider read", async () => {
    const { c, t } = mk();
    await c.read("a", "http://up/models", async () => list("good"));
    t.v += CODEX_MODELS_FRESH_MS + 1;
    let calls = 0;
    const fail = async () => (calls++, new Response("x", { status: 500 }));
    expect((await c.read("a", "http://up/models", fail))?.status).toBe(200);
    await flush();
    expect((await c.read("a", "http://up/models", fail))?.status).toBe(200);
    await flush();
    expect(calls).toBe(1);
    t.v += CODEX_MODELS_RETRY_MS + 1;
    await c.read("a", "http://up/models", fail);
    await flush();
    expect(calls).toBe(2);
  });

  test("callers with different list headers never share an error", async () => {
    const { c } = mk();
    const url = "http://up/models";
    const bare = await c.read("a", url, async () => new Response("upgrade", { status: 426 }), { headerKey: listKeyHeaders(new Headers()) });
    expect(bare?.status).toBe(426);
    let calls = 0;
    const cli = await c.read("a", url, async () => (calls++, list("grok-4.7")), { headerKey: listKeyHeaders(new Headers({ "x-grok-client-version": "1.0.70" })) });
    expect(cli?.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("the Codex KV key stays sha256(identity, url) with the codex prefix", async () => {
    const { kv, store } = fakeKv();
    const { c } = mk("codex", kv);
    await c.read("a", "http://up/models?client_version=1", async () => list("m"), { headerKey: "ignored" });
    await flush();
    const hash = createHash("sha256").update("a\u0000http://up/models?client_version=1").digest("hex").slice(0, 40);
    expect([...store.keys()].some((k) => k.endsWith(`codex-models%3A${hash}`) || k.endsWith(`codex-models:${hash}`))).toBe(true);
  });

  test("a cold error passes through with every header and the whole body", async () => {
    const { c } = mk();
    const big = "y".repeat(200 * 1024);
    const res = await c.read("a", "http://up/models", async () => new Response(big, { status: 429, headers: { "retry-after": "7", "x-ratelimit-reset-requests": "9s", "content-type": "text/plain" } }));
    expect(res?.status).toBe(429);
    expect(res?.headers.get("x-ratelimit-reset-requests")).toBe("9s");
    expect(res?.headers.get("retry-after")).toBe("7");
    expect((await res?.text())?.length).toBe(big.length);
  });

  test("a cold network error answers undefined", async () => {
    const { c } = mk();
    expect(await c.read("a", "http://up/models", async () => Promise.reject(new TypeError("network")))).toBeUndefined();
  });

  test("a KV outage falls back to memory with one upstream read", async () => {
    const down = new HoardKvClient({ baseUrl: "http://kv.test", fetch: (async () => { throw new Error("down"); }) as unknown as typeof fetch, log: () => {} });
    const { c } = mk("grok", down);
    let calls = 0;
    const read = () => c.read("a", "http://up/models", async () => (calls++, list("m")));
    expect((await read())?.status).toBe(200);
    expect((await read())?.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("a client that leaves stops waiting; the shared read goes on", async () => {
    const { c } = mk();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow = async () => { calls++; await gate; return list("m"); };
    const ctl = new AbortController();
    const first = c.read("a", "http://up/models", slow, { signal: ctl.signal });
    const other = c.read("a", "http://up/models", slow);
    ctl.abort();
    await expect(first).rejects.toThrow();
    release();
    expect((await other)?.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("the hit counter counts a fresh list read from the KV layer", async () => {
    const { kv } = fakeKv();
    const t = { v: 1_000_000 };
    await new ModelsListCache("grok", kv, () => {}, () => {}, () => t.v).read("a", "http://up/models", async () => list("m"));
    await flush();
    const events: string[] = [];
    await new ModelsListCache("grok", kv, (e) => events.push(e), () => {}, () => t.v).read("a", "http://up/models", async () => list("n"));
    expect(events).toEqual(["hit"]);
  });

  test("a cold load counts upstream only, not hit", async () => {
    const events: string[] = [];
    const c = new ModelsListCache("grok", undefined, (e) => events.push(e), () => {}, () => 1_000_000);
    await c.read("a", "http://up/models", async () => list("m"));
    expect(events).toEqual(["upstream"]);
  });

  test("header values are sorted and deduplicated into one key part", () => {
    const a = listKeyHeaders(new Headers({ "anthropic-beta": "b-2, a-1, b-2" }));
    const b = listKeyHeaders(new Headers({ "anthropic-beta": "a-1,b-2" }));
    expect(a).toBe(b);
    expect(listKeyHeaders(new Headers({ "anthropic-beta": "a b c!" }))).toBeUndefined();
    expect(listKeyHeaders(new Headers({ "anthropic-beta": Array.from({ length: 40 }, (_, i) => `t${i}`).join(",") }))).toBeUndefined();
  });

  test("a query outside the whitelist is not cacheable; a whitelisted one is sorted", () => {
    expect(listCacheRequest("http://up/models?x=1", new Headers())).toBeUndefined();
    expect(listCacheRequest("http://up/models?client_version=1&client_version=2", new Headers())).toBeUndefined();
    expect(listCacheRequest("http://up/models?limit=5&client_version=1.2", new Headers())?.url).toBe(listCacheRequest("http://up/models?client_version=1.2&limit=5", new Headers())?.url);
    expect(listCacheRequest("http://up/models", new Headers())?.url).toBe("http://up/models");
  });

  test("replay drops connection, keep-alive, connection-listed headers and content-encoding", async () => {
    const { c } = mk();
    const upstream = () => new Response("no", { status: 429, headers: { connection: "x-hop", "x-hop": "1", "keep-alive": "timeout=5", "content-encoding": "gzip", "retry-after": "3" } });
    const res = await c.read("a", "http://up/models", async () => upstream());
    for (const h of ["connection", "x-hop", "keep-alive", "content-encoding"]) expect(res?.headers.has(h)).toBe(false);
    expect(res?.headers.get("retry-after")).toBe("3");
  });
});
