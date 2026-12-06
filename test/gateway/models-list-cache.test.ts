import { describe, expect, test } from "bun:test";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { MODELS_CACHE_EXEMPT, ModelsListCache, CODEX_MODELS_FRESH_MS } from "../../src/gateway/models-cache.ts";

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
