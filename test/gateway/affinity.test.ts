import { describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import {
  AFFINITY_DEFAULT_LOOKUP_MS,
  AFFINITY_DEFAULT_TTL_MINUTES,
  AFFINITY_KV_PREFIX,
  AFFINITY_L1_TRUST_MS,
  AFFINITY_MAX_ENTRIES,
  affinityConfigFromEnv,
  affinityFlagName,
  PoolAffinity,
  type AffinityConfig,
} from "../../src/gateway/affinity.ts";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, PrometheusMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { pickIdentity } from "../../src/gateway/select.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";

/**
 * Pool session affinity. Owner rule: a conversation stays on its own member until that member cannot serve it. Then it moves to the
 * least-used eligible member and stays there. There is no balancing move. A new session goes to the least-used member.
 */
const NOW = new Date("2026-12-05T08:00:00.000Z");
const KV_BASE = "http://kv.example.invalid";
const live = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: NOW.toISOString() });
const sid = (n: number | string): string => `SYNTHETIC_FIXTURE-session-${n}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Shared store double (the HoardDB KV HTTP API) and clock.

function fakeKv(mode: { value: "ok" | "throw" | "hang" } = { value: "ok" }) {
  const entries = new Map<string, { body: string; ttl: string | null }>();
  const ops: Array<{ method: string; key: string; ttl: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const key = decodeURIComponent(/\/values\/(.+)$/.exec(url.pathname)![1]!);
    ops.push({ method, key, ttl: url.searchParams.get("expiration_ttl") });
    if (mode.value === "throw") throw new TypeError("kv unreachable");
    if (mode.value === "hang") return new Promise<Response>(() => {});
    if (method === "GET") {
      const hit = entries.get(key);
      return hit ? new Response(hit.body, { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
    }
    if (method === "PUT") {
      entries.set(key, { body: typeof init?.body === "string" ? init.body : "", ttl: url.searchParams.get("expiration_ttl") });
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: entries.delete(key) ? 200 : 404 });
  }) as unknown as typeof fetch;
  const client = new HoardKvClient({ baseUrl: KV_BASE, fetch: fetchImpl, log: () => {}, timeoutMs: 5_000 });
  return { client, entries, ops, mode };
}

const settle = (ms = 15): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function config(providers: GatewayProvider[], over: Partial<AffinityConfig> = {}): AffinityConfig {
  return { providers: new Set(providers), ttlMs: AFFINITY_DEFAULT_TTL_MINUTES * 60_000, lookupBudgetMs: AFFINITY_DEFAULT_LOOKUP_MS, ...over };
}

// ---------------------------------------------------------------------------------------------------------------------------------

describe("affinity flags", () => {
  test("every provider flag is off by default", () => {
    const cfg = affinityConfigFromEnv({});
    expect(cfg.providers.size).toBe(0);
    for (const p of GATEWAY_PROVIDERS) expect(new PoolAffinity(cfg).enabled(p)).toBe(false);
    expect(cfg.ttlMs).toBe(6 * 3_600_000);
    expect(cfg.lookupBudgetMs).toBe(20);
  });

  test("each provider has its own flag that turns on that provider only", () => {
    for (const p of GATEWAY_PROVIDERS) {
      const cfg = affinityConfigFromEnv({ [affinityFlagName(p)]: "1" });
      expect([...cfg.providers]).toEqual([p]);
    }
    expect(affinityFlagName("gemini")).toBe("AIS_GATEWAY_AFFINITY_GEMINI");
  });

  test("only 1, true, on and yes turn a flag on; anything else is off", () => {
    for (const v of ["1", "true", "TRUE", "on", " yes "]) expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CLAUDE: v }).providers.has("claude")).toBe(true);
    for (const v of ["0", "false", "off", "", "maybe", "2"]) expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CLAUDE: v }).providers.has("claude")).toBe(false);
  });

  test("the time to live and the lookup budget are config values; a bad value falls back to the default", () => {
    expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_TTL_MINUTES: "30", AIS_GATEWAY_AFFINITY_LOOKUP_MS: "5" })).toMatchObject({ ttlMs: 30 * 60_000, lookupBudgetMs: 5 });
    expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_TTL_MINUTES: "abc", AIS_GATEWAY_AFFINITY_LOOKUP_MS: "-3" })).toMatchObject({ ttlMs: 360 * 60_000, lookupBudgetMs: 20 });
  });
});

describe("PoolAffinity store", () => {
  test("record then lookup answers from memory; the shared store holds a hashed key, the member and the TTL", async () => {
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    expect(a.record("claude", "pool-app", sid(1), "bob")).toBe(true);
    expect(await a.lookup("claude", "pool-app", sid(1))).toEqual({ member: "bob", failOpen: false });
    await settle();
    const [key, value] = [...kv.entries][0]!;
    expect(key.startsWith(`${AFFINITY_KV_PREFIX}claude:`)).toBe(true);
    expect(key).not.toContain(sid(1));
    expect(value.body).not.toContain(sid(1));
    expect(JSON.parse(value.body)).toMatchObject({ member: "bob" });
    expect(value.ttl).toBe(String(6 * 3600));
    expect(kv.ops.filter((o) => o.method === "GET")).toHaveLength(0);
  });

  test("the key depends on provider, app and session: another app or provider has its own pin", async () => {
    const a = new PoolAffinity(config(["claude", "codex"]), undefined, () => NOW.getTime());
    a.record("claude", "app-one", sid(1), "bob");
    expect((await a.lookup("claude", "app-one", sid(1))).member).toBe("bob");
    expect((await a.lookup("claude", "app-two", sid(1))).member).toBeUndefined();
    expect((await a.lookup("codex", "app-one", sid(1))).member).toBeUndefined();
    expect((await a.lookup("claude", "app-one", sid(2))).member).toBeUndefined();
  });

  test("a second replica reads the pin from the shared store", async () => {
    const kv = fakeKv();
    const one = new PoolAffinity(config(["gemini"]), kv.client, () => NOW.getTime());
    const two = new PoolAffinity(config(["gemini"]), kv.client, () => NOW.getTime());
    one.record("gemini", "pool-app", sid(1), "alice");
    await settle();
    expect(await two.lookup("gemini", "pool-app", sid(1))).toEqual({ member: "alice", failOpen: false });
    expect(two.size).toBe(1);
  });

  test("the pin ends after the time to live without a served request, and a served request moves the end (sliding)", async () => {
    let t = NOW.getTime();
    const a = new PoolAffinity(config(["claude"], { ttlMs: 60 * 60_000 }), undefined, () => t);
    a.record("claude", "p", sid(1), "bob");
    t += 40 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
    a.record("claude", "p", sid(1), "bob"); // served again: the end moves
    t += 40 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
    t += 21 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBeUndefined();
  });

  test("a pin that stays is written to the shared store at most once per quarter TTL; a moved pin is written at once", async () => {
    let t = NOW.getTime();
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"], { ttlMs: 60 * 60_000 }), kv.client, () => t);
    a.record("claude", "p", sid(1), "bob");
    for (let i = 0; i < 5; i++) {
      t += 60_000;
      a.record("claude", "p", sid(1), "bob");
    }
    await settle();
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(1);
    t += 15 * 60_000;
    a.record("claude", "p", sid(1), "bob");
    await settle();
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(2);
    a.record("claude", "p", sid(1), "alice");
    await settle();
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(3);
  });

  test("a pin that another replica moved is adopted after the trust time, read in the background", async () => {
    let t = NOW.getTime();
    const kv = fakeKv();
    const one = new PoolAffinity(config(["claude"]), kv.client, () => t);
    const two = new PoolAffinity(config(["claude"]), kv.client, () => t);
    one.record("claude", "p", sid(1), "bob");
    await settle();
    expect((await two.lookup("claude", "p", sid(1))).member).toBe("bob");
    two.record("claude", "p", sid(1), "alice"); // failover on replica two
    await settle();
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("bob"); // still trusted
    t += AFFINITY_L1_TRUST_MS;
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("bob"); // answers at once, refreshes behind
    await settle();
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("alice");
  });

  test("the store failing is fail-open: no pin from the store, memory still keeps the pin of this replica", async () => {
    const kv = fakeKv({ value: "throw" });
    const a = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: false });
    expect(a.record("claude", "p", sid(1), "bob")).toBe(true);
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ member: "bob", failOpen: false });
  });

  test("a store that hangs costs the request at most the lookup budget, then the request goes on without a pin", async () => {
    const kv = fakeKv({ value: "hang" });
    const a = new PoolAffinity(config(["claude"], { lookupBudgetMs: 15 }), kv.client, () => NOW.getTime());
    const t0 = performance.now();
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    expect(performance.now() - t0).toBeLessThan(250);
  });

  test("a store client that throws never reaches the caller", async () => {
    const broken = { getJson: async () => { throw new Error("boom"); }, putJson: () => { throw new Error("boom"); } } as unknown as HoardKvClient;
    const a = new PoolAffinity(config(["claude"]), broken, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    expect(a.record("claude", "p", sid(1), "bob")).toBe(true); // the write error is swallowed, memory has the pin
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
  });

  test("memory is bounded", () => {
    const a = new PoolAffinity(config(["claude"]), undefined, () => NOW.getTime());
    for (let i = 0; i < AFFINITY_MAX_ENTRIES + 25; i++) a.record("claude", "p", sid(i), "bob");
    expect(a.size).toBeLessThanOrEqual(AFFINITY_MAX_ENTRIES);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe("pickIdentity with a preferred member", () => {
  const pool = (over: Partial<GatewayApp> = {}): GatewayApp => ({
    name: "a", owner: "o", namespace: "n", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over,
  });
  const depsFor = (readings: Record<string, PoolUsage | undefined>, loggedOut: string[] = []) => ({
    usageFor: async (_p: string, id: string) => readings[id],
    poolMembers: async () => Object.keys(readings),
    creds: { loggedOut: async (_p: string, id: string) => loggedOut.includes(id) } as unknown as NonNullable<GatewayDeps["creds"]>,
  });

  test("the preferred member stays although another member has more headroom", async () => {
    const d = depsFor({ alice: live(10), bob: live(60) });
    expect(await pickIdentity(pool(), d)).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a preferred member at the reserve moves to the least-used member", async () => {
    const d = depsFor({ alice: live(40), bob: live(90) });
    expect(await pickIdentity(pool({ reservePercent: 90 }), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool({ reservePercent: 95 }), d, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a full preferred member stays only when the call allows a full member", async () => {
    const d = depsFor({ alice: live(40), bob: live(100) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("a held (excluded) preferred member moves; the list of the others decides", async () => {
    const d = depsFor({ alice: live(40), bob: live(5), carol: live(20) });
    expect(await pickIdentity(pool(), d, new Set(["bob"]), undefined, false, "bob")).toEqual({ identity: "carol" });
  });

  test("a logged-out preferred member moves", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) }, ["bob"]);
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("a preferred name that is no longer a pool member is ignored", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "dave")).toEqual({ identity: "bob" });
  });

  test("a preferred member with no usage figure stays (it may still serve); the provider's own answer decides", async () => {
    const d = depsFor({ alice: live(10), bob: undefined });
    expect(await pickIdentity(pool(), d)).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a full window of another model does not move the member; a full window of this model does", async () => {
    const withFable = (fable: number): PoolUsage => ({
      status: "live", maxUtilization: 20, capturedAt: NOW.toISOString(),
      windows: [{ label: "seven-day", utilization: 20 }, { label: "seven-day (Fable)", model: "Fable", utilization: fable }],
    });
    const d = depsFor({ alice: withFable(10), bob: withFable(100) });
    expect(await pickIdentity(pool(), d, undefined, "claude-opus-5-5", false, "bob")).toEqual({ identity: "bob" });
    expect(await pickIdentity(pool(), d, undefined, "claude-fable-5-2", false, "bob")).toEqual({ identity: "alice" });
  });

  test("a pinned app ignores the preference", async () => {
    const d = depsFor({ alice: live(10), bob: live(10) });
    expect(await pickIdentity(pool({ target: { kind: "pin", identity: "alice" } }), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("property: with a preference, the pick is either the preferred member (when it passes the normal test alone) or exactly the normal pick", async () => {
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const names = ["a", "b", "c", "d"];
    for (let i = 0; i < 300; i++) {
      const readings: Record<string, PoolUsage | undefined> = {};
      for (const n of names) readings[n] = rnd(5) === 0 ? undefined : live(rnd(101));
      const reserve = 50 + rnd(51);
      const app = pool({ reservePercent: reserve });
      const exclude = rnd(3) === 0 ? new Set([names[rnd(4)]!]) : undefined;
      const prefer = names[rnd(4)]!;
      const d = depsFor(readings);
      const plain = await pickIdentity(app, d, exclude);
      const withPref = await pickIdentity(app, d, exclude, undefined, false, prefer);
      const preferredOk = !exclude?.has(prefer) && (readings[prefer] === undefined || readings[prefer]!.maxUtilization! < Math.min(reserve, 99.999));
      if ("identity" in withPref && withPref.identity === prefer && preferredOk) continue;
      expect(withPref).toEqual(plain);
    }
  });

  test("no preference: the answer is the normal pick (flag-off path)", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, undefined)).toEqual(await pickIdentity(pool(), d));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The gateway app, one provider at a time.

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Spec {
  provider: GatewayProvider;
  style: ApiStyle;
  path: string;
  answer: string;
  /** How this client sends its session id (and nothing else when `id` is undefined). */
  request(id: string | undefined): { headers?: Record<string, string>; body: Record<string, unknown> };
}

const OPENAI_ANSWER = '{"model":"m-synthetic","usage":{"prompt_tokens":3,"completion_tokens":2}}';
const ANTHROPIC_ANSWER = '{"model":"m-synthetic","usage":{"input_tokens":3,"output_tokens":2}}';
const GEMINI_ANSWER = `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }, modelVersion: "m-synthetic" } })}\n\n`;
const geminiEnvelope = (request: Record<string, unknown>) => ({ project: "SYNTHETIC_FIXTURE-project-x", requestId: "r", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], ...request }, model: "models/m-synthetic", userAgent: "x", requestType: "agent" });
const header = (name: string) => (id: string | undefined) => ({ ...(id ? { headers: { [name]: id } } : {}), body: {} as Record<string, unknown> });

const SPECS: Spec[] = [
  { provider: "claude", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { model: "m-synthetic", max_tokens: 1 } }) },
  { provider: "codex", style: "openai", path: "/v1/responses", answer: OPENAI_ANSWER, request: (id) => ({ ...(id ? { headers: { "session-id": id } } : {}), body: { model: "m-synthetic", input: [] } }) },
  { provider: "opencode", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-opencode-session")(id), body: { model: "m-synthetic", messages: [] } }) },
  { provider: "grok", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-grok-conv-id")(id), body: { model: "m-synthetic", messages: [] } }) },
  { provider: "kimi", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ body: { model: "m-synthetic", messages: [], ...(id ? { prompt_cache_key: id } : {}) } }) },
  { provider: "zai", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { model: "m-synthetic", max_tokens: 1 } }) },
  { provider: "subq", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ body: { model: "m-synthetic", messages: [], ...(id ? { prompt_cache_key: id } : {}) } }) },
  { provider: "bedrock", style: "anthropic", path: "/model/m-synthetic/invoke", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { anthropic_version: "bedrock-2023-05-31", max_tokens: 1 } }) },
  { provider: "gemini", style: "gemini", path: "/v1internal:generateContent", answer: GEMINI_ANSWER, request: (id) => ({ body: geminiEnvelope(id ? { sessionId: id } : {}) }) },
];

const CLAUDE_QUOTA = (): Response => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"synthetic"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "3600", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": "1796461200" } });
const GEMINI_QUOTA = (): Response => new Response(JSON.stringify({ error: { code: 429, message: "m", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } }] } }), { status: 429, headers: { "content-type": "application/json" } });

interface HarnessOptions {
  /** Providers whose affinity flag is on. */
  flags?: GatewayProvider[];
  usage: Record<string, number>;
  members?: string[];
  kv?: HoardKvClient;
  reserve?: number;
  loggedOut?: string[];
  by?: (member: string) => Response;
  throwingAffinity?: boolean;
}

function harness(spec: Spec, opts: HarnessOptions) {
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const usage = { ...opts.usage };
  const outcomes: Array<{ app: string; provider: string; outcome: string }> = [];
  const metrics: GatewayMetrics = { ...noopMetrics, affinity: (app, provider, outcome) => void outcomes.push({ app, provider, outcome }) };
  const affinity = new PoolAffinity(config(opts.flags ?? []), opts.kv, () => NOW.getTime());
  const app: GatewayApp = { name: "pool-app", owner: "o", namespace: "ns", provider: spec.provider, style: spec.style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...(opts.reserve ? { reservePercent: opts.reserve } : {}) };
  const t = generateToken();
  let ready: Promise<void> | undefined;
  const setup = async () => {
    await store.putApp(app);
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  };
  const deps = {
    store,
    ledger,
    affinity: opts.throwingAffinity ? ({ enabled: () => true, lookup: async () => { throw new Error("boom"); }, record: () => { throw new Error("boom"); } } as unknown as PoolAffinity) : affinity,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-project-${identity}`, region: "eu-west-1" }),
      loggedOut: async (_p: string, identity: string) => (opts.loggedOut ?? []).includes(identity),
    } as unknown as GatewayDeps["creds"],
    usageFor: async (_p: string, id: string) => live(usage[id] ?? 50),
    poolMembers: async () => opts.members ?? ["alice", "bob"],
    fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
      const member = /tok-(\w+?)-SYNTHETIC/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1] ?? "";
      if (opts.by) return opts.by(member);
      return new Response(spec.answer, { headers: { "content-type": spec.provider === "gemini" ? "text/event-stream" : "application/json" } });
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics,
    log: () => {},
    sleep: async () => {},
  } as unknown as GatewayDeps;
  const gateway = createGatewayApp(deps);
  return {
    affinity,
    outcomes,
    rows: store.written,
    setUsage(next: Record<string, number>) {
      for (const k of Object.keys(usage)) delete usage[k];
      Object.assign(usage, next);
    },
    /** One request. Returns the member that the ledger names for it. */
    async send(id: string | undefined): Promise<string> {
      ready ??= setup();
      await ready;
      const r = spec.request(id);
      const before = store.written.length;
      const res = await gateway.request(`http://gw.test/${app.name}${spec.path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", ...r.headers },
        body: JSON.stringify(r.body),
      });
      await res.arrayBuffer();
      await ledger.flush();
      const last = store.written.at(-1);
      expect(store.written.length).toBeGreaterThan(before);
      return last!.identity;
    },
  };
}

describe("every provider: one account per conversation until it cannot serve", () => {
  test("the table covers every gateway provider", () => {
    expect(new Set(SPECS.map((s) => s.provider))).toEqual(new Set(GATEWAY_PROVIDERS));
  });

  for (const spec of SPECS) {
    test(`${spec.provider}: a new session takes the least-used member, stays when the other has more headroom, moves only when its member is full, and stays there`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 30, bob: 5 } });
      expect(await h.send(sid(1))).toBe("bob"); // new: the least-used member
      h.setUsage({ alice: 5, bob: 30 }); // the other member now has more headroom
      expect(await h.send(sid(1))).toBe("bob"); // stays: no balancing move
      expect(await h.send(sid(2))).toBe("alice"); // a new session goes to the least-used member
      expect(await h.send(sid(1))).toBe("bob"); // two sessions on two members, each unmoved
      h.setUsage({ alice: 100, bob: 30 }); // alice cannot serve
      expect(await h.send(sid(2))).toBe("bob"); // moves to the least-used eligible member
      h.setUsage({ alice: 1, bob: 40 }); // alice is empty again
      expect(await h.send(sid(2))).toBe("bob"); // stays after the move
      expect(h.rows.map((r) => r.identity)).toEqual(["bob", "bob", "alice", "bob", "bob", "bob"]);
      expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit", "new", "hit", "repin", "hit"]);
      expect(h.outcomes.every((o) => o.app === "pool-app" && o.provider === spec.provider)).toBe(true);
      // Two sessions on one member is allowed.
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(1))).member).toBe("bob");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(2))).member).toBe("bob");
    });

    test(`${spec.provider}: flag off gives exactly the old picks and no affinity metric`, async () => {
      const h = harness(spec, { flags: [], usage: { alice: 30, bob: 5 } });
      expect(await h.send(sid(1))).toBe("bob");
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(sid(1))).toBe("alice"); // the least-used member again, as before this feature
      h.setUsage({ alice: 30, bob: 5 });
      expect(await h.send(sid(1))).toBe("bob");
      expect(h.outcomes).toEqual([]);
      expect(h.affinity.size).toBe(0);
    });

    test(`${spec.provider}: the flag of another provider does not turn it on`, async () => {
      const other = GATEWAY_PROVIDERS.find((p) => p !== spec.provider)!;
      const h = harness(spec, { flags: [other], usage: { alice: 30, bob: 5 } });
      await h.send(sid(1));
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(sid(1))).toBe("alice");
      expect(h.outcomes).toEqual([]);
    });

    test(`${spec.provider}: a request with no session key takes the old pick and is never pinned`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 30, bob: 5 } });
      expect(await h.send(undefined)).toBe("bob");
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(undefined)).toBe("alice");
      expect(h.outcomes).toEqual([]);
      expect(h.affinity.size).toBe(0);
    });

    test(`${spec.provider}: the ledger identity is the pinned member`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 5, bob: 30 } });
      const served = await h.send(sid(7));
      expect(served).toBe("alice");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(7))).member).toBe(served);
      h.setUsage({ alice: 100, bob: 30 });
      const moved = await h.send(sid(7));
      expect(moved).toBe("bob");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(7))).member).toBe(moved);
      expect(h.rows.at(-1)).toMatchObject({ identity: moved, sessionKey: sid(7), status: "ok" });
    });
  }
});

describe("affinity rules in the gateway app", () => {
  const claude = SPECS.find((s) => s.provider === "claude")!;
  const gemini = SPECS.find((s) => s.provider === "gemini")!;

  test("the member answers a quota 429: the request fails over, the pin moves to the member that served, and it stays after the hold", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" ? CLAUDE_QUOTA() : new Response(ANTHROPIC_ANSWER, { headers: { "content-type": "application/json" } })) });
    expect(await h.send(sid(1))).toBe("alice"); // bob is least used, answers 429, alice serves
    expect(h.rows.at(-1)!.identity).toBe("alice");
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new"]);
    h.setUsage({ alice: 60, bob: 1 });
    expect(await h.send(sid(1))).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
  });

  test("a pinned member that answers a quota 429 mid-session moves the pin to the member that finally served", async () => {
    let bobBlocked = false;
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" && bobBlocked ? CLAUDE_QUOTA() : new Response(ANTHROPIC_ANSWER, { headers: { "content-type": "application/json" } })) });
    expect(await h.send(sid(1))).toBe("bob");
    bobBlocked = true;
    expect(await h.send(sid(1))).toBe("alice");
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "repin"]);
  });

  test("a logged-out pinned member moves the session, and it does not move back when the login returns", async () => {
    const loggedOut: string[] = [];
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, loggedOut });
    expect(await h.send(sid(1))).toBe("bob");
    loggedOut.push("bob");
    expect(await h.send(sid(1))).toBe("alice");
    loggedOut.length = 0;
    expect(await h.send(sid(1))).toBe("alice");
  });

  test("the reserve of the app moves a pinned member, as the normal pick does", async () => {
    const h = harness(gemini, { flags: ["gemini"], reserve: 90, usage: { alice: 40, bob: 10 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 40, bob: 91 });
    expect(await h.send(sid(1))).toBe("alice");
    h.setUsage({ alice: 80, bob: 10 });
    expect(await h.send(sid(1))).toBe("alice"); // no move back to the member with more headroom
    h.setUsage({ alice: 89, bob: 10 });
    expect(await h.send(sid(1))).toBe("alice"); // still under the reserve
  });

  test("Gemini: a member that Google refuses for quota is held, the session moves to the member that serves and stays there", async () => {
    const ok = () => new Response(GEMINI_ANSWER, { headers: { "content-type": "text/event-stream" } });
    let bobOut = false;
    const h = harness(gemini, { flags: ["gemini"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" && bobOut ? GEMINI_QUOTA() : ok()) });
    expect(await h.send(sid(1))).toBe("bob");
    bobOut = true;
    expect(await h.send(sid(1))).toBe("alice");
    bobOut = false; // the member answers again, but the session does not go back (no balancing move)
    h.setUsage({ alice: 60, bob: 1 });
    expect(await h.send(sid(1))).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "repin", "hit"]);
  });

  test("the store failing never fails or changes the request: the old pick, then the pin of this replica", async () => {
    const kv = fakeKv({ value: "throw" });
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
  });

  test("a store that hangs delays the first request of a session by the budget at most and counts one fail_open", async () => {
    const kv = fakeKv({ value: "hang" });
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
    const t0 = performance.now();
    expect(await h.send(sid(1))).toBe("bob");
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["fail_open"]);
    // The pin of this replica is in memory now: the next request does not wait for the store.
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["fail_open", "hit"]);
  });

  test("an affinity module that throws never fails the request", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, throwingAffinity: true });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("alice"); // the old pick
  });

  test("a second replica with the shared store keeps the session on its member", async () => {
    const kv = fakeKv();
    const one = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
    const two = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 30 }, kv: kv.client });
    expect(await one.send(sid(1))).toBe("bob");
    await settle();
    expect(await two.send(sid(1))).toBe("bob"); // replica two has more headroom on alice, but the session is pinned to bob
    expect(two.outcomes.map((o) => o.outcome)).toEqual(["hit"]);
  });

  test("a rejected request (no member has headroom) pins nothing", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 100, bob: 100 } });
    await h.send(sid(1));
    expect(h.rows.at(-1)).toMatchObject({ status: "rejected", identity: "-" });
    expect(h.affinity.size).toBe(0);
    expect(h.outcomes).toEqual([]);
  });

  test("two apps with the same session id are pinned apart", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 } });
    await h.send(sid(1));
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("bob");
    expect((await h.affinity.lookup("claude", "other-app", sid(1))).member).toBeUndefined();
  });
});

describe("affinity metric", () => {
  test("the counter is exported by app, provider and outcome", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.affinity("pool-app", "gemini", "hit");
    m.affinity("pool-app", "gemini", "hit");
    m.affinity("pool-app", "gemini", "repin");
    m.affinity("pool-app", "gemini", "new");
    m.affinity("pool-app", "gemini", "fail_open");
    const text = m.render();
    expect(text).toContain("# TYPE ais_gateway_pool_affinity_total counter");
    expect(text).toContain('ais_gateway_pool_affinity_total{app="pool-app",provider="gemini",outcome="hit"} 2');
    for (const o of ["repin", "new", "fail_open"]) expect(text).toContain(`ais_gateway_pool_affinity_total{app="pool-app",provider="gemini",outcome="${o}"} 1`);
  });
});
