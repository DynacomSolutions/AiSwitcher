import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { CODEX_MODELS_FRESH_MS, CODEX_MODELS_RETRY_MS } from "../../src/gateway/models-cache.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

// `GET /<app>/models` for Codex: one shared list per upstream account (see models-cache.ts).

let clock: number;
let store: MemoryGatewayStore;
let ledger: LedgerBuffer;
let deps: GatewayDeps;
let calls: Array<{ path: string; search: string; login: string }>;
let listReply: (login: string) => Response | Promise<Response>;
let events: string[];
let logs: string[];
const tokens: Record<string, string> = {};

const models = (...slugs: string[]) => Response.json({ models: slugs.map((slug, i) => ({ slug, priority: i })) });
const limited = () => new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), { status: 429, headers: { "content-type": "application/json" } });

async function addApp(name: string, identity: string): Promise<void> {
  await store.putApp({ name, owner: "o", namespace: "agents", provider: "codex", style: "openai", target: { kind: "pin", identity }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
  const t = generateToken();
  await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: new Date(clock).toISOString() });
  tokens[name] = t.token;
}
const call = (app: string, path: string, init: RequestInit = {}) =>
  createGatewayApp(deps).request(`http://gw.test/${app}${path}`, { ...init, headers: { authorization: `Bearer ${tokens[app]}`, "user-agent": "codex_cli_rs/0.167.0" } });
const list = (app: string) => call(app, "/models?client_version=0.1.0");
const listCalls = () => calls.filter((c) => c.path.endsWith("/models"));

beforeEach(() => {
  clock = Date.parse("2026-12-05T01:00:00.000Z");
  calls = [];
  events = [];
  logs = [];
  listReply = () => models("gpt-6.2-sol");
  store = new MemoryGatewayStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  const metrics = { ...noopMetrics, codexModelsCache: (e: string) => events.push(e) } as unknown as GatewayMetrics;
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
      calls.push({ path: u.pathname, search: u.search, login });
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

describe("Codex model list cache", () => {
  test("apps on one account share one upstream read; another account reads its own", async () => {
    await addApp("one", "a");
    await addApp("two", "a");
    await addApp("three", "b");
    expect((await list("one")).status).toBe(200);
    expect((await list("two")).status).toBe(200);
    expect(await (await list("one")).json()).toMatchObject({ models: [{ slug: "gpt-6.2-sol" }] });
    expect(listCalls()).toHaveLength(1);
    await list("three");
    expect(listCalls().map((c) => c.login).sort()).toEqual(["a", "b"]);
    expect(events.filter((e) => e === "upstream")).toHaveLength(2);
    expect(events).toContain("hit");
  });

  test("clients sending different client_version values share one upstream read with client_version=99.0.0", async () => {
    await addApp("one", "a");
    await addApp("two", "a");
    expect((await call("one", "/backend-api/codex/models?client_version=0.174.0")).status).toBe(200);
    expect((await call("two", "/backend-api/codex/models?client_version=0.180.0")).status).toBe(200);
    expect((await call("one", "/models")).status).toBe(200);
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0]!.search).toBe("?client_version=99.0.0");
  });

  test("45 parallel reads make one upstream call (single flight)", async () => {
    await addApp("one", "a");
    await addApp("two", "a");
    const res = await Promise.all(Array.from({ length: 45 }, (_, i) => list(i % 2 ? "one" : "two")));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(listCalls()).toHaveLength(1);
  });

  test("after the fresh time a 429 serves the stale list with 200, logs it and caches no error", async () => {
    await addApp("one", "a");
    await list("one");
    clock += CODEX_MODELS_FRESH_MS + 1;
    listReply = limited;
    const res = await list("one");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ models: [{ slug: "gpt-6.2-sol" }] });
    expect(events).toContain("stale");
    expect(logs.some((l) => l.includes("codex_models_stale_served"))).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    // The failed revalidation backs off: more reads inside the backoff make no upstream call.
    const before = listCalls().length;
    expect((await list("one")).status).toBe(200);
    expect(listCalls()).toHaveLength(before);
    expect(events).toContain("upstream_error");
    // Upstream recovers: after the backoff the list refreshes in the background and the new list is served.
    clock += CODEX_MODELS_RETRY_MS + 1;
    listReply = () => models("gpt-6.2-sol", "gpt-6.3");
    await list("one");
    await new Promise((r) => setTimeout(r, 30));
    expect(await (await list("one")).json()).toMatchObject({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.3" }] });
  });

  test("with no list ever cached the upstream 429 passes through, never an empty list", async () => {
    await addApp("one", "a");
    listReply = limited;
    const res = await list("one");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: { message: "Rate limit exceeded" } });
    expect(events).not.toContain("stale");
    listReply = () => models("gpt-6.2-sol");
    clock += CODEX_MODELS_RETRY_MS + 1;
    expect((await list("one")).status).toBe(200);
  });

  test("a 429 on /models puts no hold on the account: the next /responses still goes upstream", async () => {
    await addApp("one", "a");
    listReply = limited;
    expect((await list("one")).status).toBe(429);
    const res = await call("one", "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }) });
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.path.endsWith("/responses") && c.login === "a")).toBe(true);
  });
});
