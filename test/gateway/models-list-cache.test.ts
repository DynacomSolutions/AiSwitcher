import { describe, expect, test } from "bun:test";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { createHash } from "node:crypto";
import { MODELS_CACHE_EXEMPT, ModelsListCache, CODEX_MODELS_FRESH_MS, CODEX_MODELS_RETRY_MS, listKeyHeaders } from "../../src/gateway/models-cache.ts";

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

  test("many distinct failing urls keep the failure maps small, and they expire", async () => {
    const { c, t } = mk();
    for (let i = 0; i < 1000; i++) await c.read("a", `http://up/models?n=${i}`, async () => new Response("x".repeat(100), { status: 500 }));
    const priv = c as unknown as { failures: Map<string, unknown>; retryAt: Map<string, unknown> };
    expect(priv.failures.size).toBeLessThanOrEqual(256);
    expect(priv.retryAt.size).toBeLessThanOrEqual(256);
    t.v += CODEX_MODELS_RETRY_MS + 1;
    await c.read("a", "http://up/models?n=again", async () => new Response("x", { status: 500 }));
    expect(priv.failures.size).toBe(1);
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
});
