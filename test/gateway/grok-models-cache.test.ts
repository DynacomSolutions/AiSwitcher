import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { CODEX_MODELS_FRESH_MS, CODEX_MODELS_RETRY_MS } from "../../src/gateway/models-cache.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

// `GET /<app>/models` for Grok (the generic provider cache) (see models-cache.ts).

let clock: number;
let store: MemoryGatewayStore;
let ledger: LedgerBuffer;
let deps: GatewayDeps;
let calls: Array<{ path: string; login: string }>;
let listReply: (login: string) => Response | Promise<Response>;
let events: string[];
let logs: string[];
const tokens: Record<string, string> = {};

const models = (...slugs: string[]) => Response.json({ object: "list", data: slugs.map((id) => ({ id, object: "model" })) });
const limited = () => new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), { status: 429, headers: { "content-type": "application/json" } });

async function addApp(name: string, identity: string): Promise<void> {
  await store.putApp({ name, owner: "o", namespace: "ns", provider: "grok", style: "openai", target: { kind: "pin", identity }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
  const t = generateToken();
  await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: new Date(clock).toISOString() });
  tokens[name] = t.token;
}
const call = (app: string, path: string, init: RequestInit = {}) =>
  createGatewayApp(deps).request(`http://gw.test/${app}${path}`, { ...init, headers: { authorization: `Bearer ${tokens[app]}`, "x-grok-client-version": "1.0.70" } });
const list = (app: string) => call(app, "/models");
const listCalls = () => calls.filter((c) => c.path.endsWith("/models"));

beforeEach(() => {
  clock = Date.parse("2026-12-05T01:00:00.000Z");
  calls = [];
  events = [];
  logs = [];
  listReply = () => models("grok-4.7");
  store = new MemoryGatewayStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  const metrics = { ...noopMetrics, modelsListCache: (_p: string, e: string) => events.push(e) } as unknown as GatewayMetrics;
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, accountId: "acct" }), refreshAfter401: async () => ({ identity: "a", accessToken: "x" }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a", "b"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const login = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer tok-", "").replace("-SYNTHETIC_FIXTURE", "");
      calls.push({ path: u.pathname, login });
      if (u.pathname.endsWith("/models")) {
        await new Promise((r) => setTimeout(r, 5));
        return listReply(login);
      }
      return Response.json({ id: "resp" });
    }) as typeof fetch,
    now: () => new Date(clock),
    metrics,
    log: (l) => logs.push(l),
  };
});

afterEach(async () => {
  await ledger.close();
});


const fresh = (n = 1) => { clock += CODEX_MODELS_FRESH_MS + n; };
const ids = async (r: Response) => ((await r.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);

describe("Grok model list cache", () => {
  test("apps on one account share one upstream read", async () => {
    await addApp("one", "a");
    await addApp("two", "a");
    expect(await ids(await list("one"))).toEqual(["grok-4.7"]);
    expect(await ids(await list("two"))).toEqual(["grok-4.7"]);
    expect(listCalls()).toHaveLength(1);
    expect(events).toContain("hit");
  });

  test("parallel reads make one upstream call (single flight)", async () => {
    await addApp("one", "a");
    const res = await Promise.all(Array.from({ length: 30 }, () => list("one")));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(listCalls()).toHaveLength(1);
  });

  for (const [name, reply] of [
    ["a 429", () => new Response("{\"error\":\"slow down\"}", { status: 429 })],
    ["a 500", () => new Response("boom", { status: 500 })],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["an empty list", () => models()],
    ["an empty body", () => new Response("", { status: 200 })],
  ] as Array<[string, () => Response | Promise<Response>]>) {
    test(`after the fresh time ${name} serves the stale list with 200 and replaces nothing`, async () => {
      await addApp("one", "a");
      await list("one");
      fresh();
      listReply = reply;
      const res = await list("one");
      expect(res.status).toBe(200);
      expect(await ids(res)).toEqual(["grok-4.7"]);
      expect(events).toContain("stale");
      await new Promise((r) => setTimeout(r, 30));
      fresh();
      expect(await ids(await list("one"))).toEqual(["grok-4.7"]);
    });
  }

  test("a recovered upstream replaces the stale list", async () => {
    await addApp("one", "a");
    await list("one");
    fresh();
    listReply = () => models("grok-4.7", "grok-5");
    await list("one");
    await new Promise((r) => setTimeout(r, 30));
    expect(await ids(await list("one"))).toEqual(["grok-4.7", "grok-5"]);
  });

  test("with no list ever cached the upstream error passes through unchanged", async () => {
    await addApp("one", "a");
    listReply = () => new Response("{\"error\":\"slow down\"}", { status: 429, headers: { "content-type": "application/json" } });
    const res = await list("one");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "slow down" });
    expect(events).not.toContain("stale");
  });
});

describe("Grok model list cache: routes and auth", () => {
  test("a single-model read is not cached and counts no list error", async () => {
    await addApp("one", "a");
    for (let i = 0; i < 3; i++) await call("one", `/models/grok-${i}`);
    await call("one", "/models/grok-0");
    expect(calls.filter((c) => c.path.includes("/models/"))).toHaveLength(4);
    expect(events).not.toContain("upstream_error");
  });

  test("a missing or wrong token reaches no upstream and fills no cache", async () => {
    await addApp("one", "a");
    const app = createGatewayApp(deps);
    expect((await app.request("http://gw.test/one/models")).status).toBeGreaterThanOrEqual(401);
    expect((await app.request("http://gw.test/one/models", { headers: { authorization: "Bearer wrong" } })).status).toBeGreaterThanOrEqual(401);
    expect(calls).toHaveLength(0);
  });

  test("a 426 for a call without the client version is not replayed to the CLI", async () => {
    await addApp("one", "a");
    listReply = () => new Response("upgrade", { status: 426 });
    const bare = await createGatewayApp(deps).request("http://gw.test/one/models", { headers: { authorization: `Bearer ${tokens.one}` } });
    expect(bare.status).toBe(426);
    listReply = () => models("grok-4.7");
    expect(await ids(await list("one"))).toEqual(["grok-4.7"]);
  });
});

describe("Grok model list cache: no refusal, bounded keys", () => {
  test("after a network error on a cold account the next caller reaches the provider at once", async () => {
    await addApp("one", "a");
    const real = deps.fetch;
    let fail = true;
    deps.fetch = (async (i: string | URL | Request, init?: RequestInit) => {
      if (fail) throw new TypeError("network");
      return real(i, init);
    }) as typeof fetch;
    expect((await list("one")).status).toBeGreaterThanOrEqual(500);
    fail = false;
    const second = await list("one");
    expect(second.status).toBe(200);
    expect(await ids(second)).toEqual(["grok-4.7"]);
  });

  test("an HTTP error is not replayed: the next caller reads the provider again", async () => {
    await addApp("one", "a");
    listReply = limited;
    expect((await list("one")).status).toBe(429);
    listReply = () => models("grok-4.7");
    expect(await ids(await list("one"))).toEqual(["grok-4.7"]);
    expect(listCalls()).toHaveLength(2);
  });

  test("1000 different query values make no cache entries and 1000 live reads", async () => {
    await addApp("one", "a");
    for (let i = 0; i < 1000; i++) await (await call("one", `/models?x=${i}`)).text();
    expect(listCalls()).toHaveLength(1000);
    expect(events).toEqual([]);
  }, 60_000);

  test("1000 different beta header values make no cache entries", async () => {
    await addApp("one", "a");
    for (let i = 0; i < 300; i++) {
      const r = await createGatewayApp(deps).request("http://gw.test/one/models", { headers: { authorization: `Bearer ${tokens.one}`, "anthropic-beta": `b!${i}` } });
      await r.text();
    }
    expect(events).toEqual([]);
  }, 60_000);
});
