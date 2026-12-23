import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { ultraAllowanceReset } from "../../src/gateway/gemini-allowance.ts";
import { GEMINI_INTERACTIONS_URL } from "../../src/gateway/gemini-interactions.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { classifyGeminiError, geminiAllowanceExhausted } from "../../src/gateway/gemini-wire.ts";
import { geminiFreshUsage } from "../../src/gateway/gemini-fresh.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const NOW = new Date("2026-12-20T06:40:00.000Z");
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
/** Synthetic body: Google's allowance sentence, no ErrorInfo and no RetryInfo (the shape the `gemini_refusal` log line implies). */
const ALLOWANCE = { error: { code: 429, message: "You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key or wait for it to reset.", status: "RESOURCE_EXHAUSTED" } };
const BURST = { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } };

describe("allowance text classification", () => {
  test("the allowance sentence is quota exhaustion, in every body shape", () => {
    for (const body of [ALLOWANCE, [ALLOWANCE], { error: { message: ALLOWANCE.error.message } }, { message: ALLOWANCE.error.message }, ALLOWANCE.error.message]) {
      expect(geminiAllowanceExhausted(bytes(body))).toBe(true);
      expect(classifyGeminiError(429, bytes(body), NOW.getTime()).kind).toBe("quota");
    }
  });
  test("a burst 429 and a per-minute text stay a rate refusal", () => {
    expect(classifyGeminiError(429, bytes(BURST), NOW.getTime()).kind).toBe("rate");
    expect(geminiAllowanceExhausted(bytes({ error: { message: "Rate limit reached for requests per minute. Allowance is being recalculated." } }))).toBe(false);
    expect(geminiAllowanceExhausted(bytes(""))).toBe(false);
  });
  test("a reset in the body is used when Google gives one", () => {
    const at = new Date(NOW.getTime() + 3_600_000).toISOString();
    const body = { error: { ...ALLOWANCE.error, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetTimeStamp: at } }] } };
    const limit = classifyGeminiError(429, bytes(body), NOW.getTime());
    expect(limit.kind === "quota" && limit.resetAtSec).toBe(Math.ceil(Date.parse(at) / 1000));
  });
});

const ultra = (resetAt?: number): PoolUsage => ({
  status: "live", windows: [], capturedAt: NOW.toISOString(),
  geminiUltra: { capturedAt: NOW.getTime(), remainingPercent: 0, ...(resetAt !== undefined ? { resetAt } : {}) },
});

describe("ultraAllowanceReset", () => {
  const input = (readings: Record<string, PoolUsage | undefined>, refreshed: Record<string, PoolUsage | undefined> = {}) => {
    const live = { ...readings };
    const refreshes: string[] = [];
    return {
      refreshes,
      args: {
        app: "gem", members: Object.keys(readings), state: new GeminiState(), now: () => NOW.getTime(), readMs: 50,
        source: {
          usageFor: async (_p: "gemini", id: string) => live[id],
          refreshUsage: async (_p: "gemini", id: string): Promise<void> => { refreshes.push(id); live[id] = refreshed[id]; },
        },
      },
    };
  };
  const t1 = NOW.getTime() + 3_600_000;
  const t2 = NOW.getTime() + 7_200_000;
  test("the earliest reset of the members, when every member has one", async () => {
    const r = input({ a: ultra(t2), b: ultra(t1) });
    expect(await ultraAllowanceReset(r.args)).toBe(t1);
    expect(r.refreshes).toEqual([]);
  });
  test("a member with no reading is refreshed once, and its new reading counts", async () => {
    const r = input({ a: ultra(t2), b: undefined }, { b: ultra(t1) });
    expect(await ultraAllowanceReset(r.args)).toBe(t1);
    expect(r.refreshes).toEqual(["b"]);
  });
  test("one member with no reset means no time is named", async () => {
    expect(await ultraAllowanceReset(input({ a: ultra(t1), b: ultra(undefined) }, { b: ultra(undefined) }).args)).toBeUndefined();
    expect(await ultraAllowanceReset(input({ a: ultra(t1), b: ultra(NOW.getTime() - 1) }).args)).toBeUndefined();
  });
  test("a reset that was read is remembered for the next refusal", async () => {
    const r = input({ a: ultra(t1) });
    await ultraAllowanceReset(r.args);
    r.args.source.usageFor = async () => undefined;
    expect(await ultraAllowanceReset(r.args)).toBe(t1);
  });
  test("a refresh that never ends is cut at readMs", async () => {
    const r = input({ a: undefined });
    r.args.source.refreshUsage = () => new Promise<void>(() => undefined);
    expect(await ultraAllowanceReset(r.args)).toBeUndefined();
  });
});

describe("geminiFreshUsage and an Ultra login", () => {
  test("a cached Ultra reading is not waited for: no refresh wait, no degraded log, the refresh runs in the background", async () => {
    let refreshed = 0;
    const logs: string[] = [];
    const fresh = geminiFreshUsage({
      now: () => NOW,
      usageFor: async () => ({ status: "unavailable", windows: [], quotaUnknown: true, error: "x", capturedAt: NOW.toISOString() }),
      refreshUsage: () => { refreshed++; return new Promise<void>(() => undefined); },
    }, (l) => logs.push(l), "gem");
    const started = performance.now();
    expect(await fresh("gemini", "ultra-1")).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
    expect(refreshed).toBe(1);
    expect(logs).toEqual([]);
  });
});

async function rig(members: string[], readings: Record<string, PoolUsage | undefined>, refreshed: Record<string, PoolUsage | undefined> = {}, answer: () => Response = () => new Response(JSON.stringify(ALLOWANCE), { status: 429, headers: { "content-type": "application/json" } })) {
  const store = new MemoryGatewayStore();
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool", route: "google-ai-plan" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-12-01T00:00:00.000Z" });
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const logs: string[] = [];
  let upstream = 0;
  const live = { ...readings };
  const deps: GatewayDeps = {
    store, ledger,
    creds: {
      get: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
      refreshAfter401: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
      geminiRouteOf: async () => "google-ai-plan",
    },
    usageFor: async (_p, id) => live[id],
    refreshUsage: async (_p, id) => { if (id in refreshed) live[id] = refreshed[id]; },
    poolMembers: async () => members,
    fetch: (async (url: string | URL | Request) => {
      if (String(url) !== GEMINI_INTERACTIONS_URL) return new Response("unexpected", { status: 500 });
      upstream++;
      return answer();
    }) as unknown as typeof fetch,
    now: () => NOW, metrics: noopMetrics, log: (line) => logs.push(line),
  };
  const hono = createGatewayApp(deps);
  const body = JSON.stringify({ model: "gemini-4-neon", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }], stream: true, store: false });
  const call = () => hono.request("/gem/v1beta/interactions", { method: "POST", headers: { "x-goog-api-key": t.token, "content-type": "application/json", "user-agent": "opencode/2.5.1" }, body });
  return { call, logs, upstream: () => upstream };
}

describe("a pool out of allowance answers a usage limit", () => {
  const reset = NOW.getTime() + 5 * 24 * 3_600_000;
  test("every member refused and the reader names the reset: the native limit shape with the resume time", async () => {
    const r = await rig(["a", "b", "c"], { a: ultra(reset), b: ultra(reset + 1000), c: ultra(reset + 2000) });
    const res = await r.call();
    expect(res.status).toBe(429);
    expect(r.upstream()).toBe(3);
    const body = (await res.json()) as { error: { message: string; status: string } };
    expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(body.error.message).toMatch(/^You've hit your usage limit .*Resets at \d{4}-\d\d-\d\dT[\d:]+Z\.$/);
    expect(body.error.message).toContain(new Date(Math.ceil(reset / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(body.error.message).not.toContain("Switch to a Gemini API key");
    expect(res.headers.get("retry-after")).toBe(String(Math.ceil(reset / 1000) - Math.floor(NOW.getTime() / 1000)));
    expect(r.logs.some((l) => l.includes("gemini_allowance_refusal") && l.includes('"reset"'))).toBe(true);
    expect(r.logs.some((l) => l.includes("gemini_refusal") && l.includes('"allowance":true'))).toBe(true);
  });
  test("the current refusal takes precedence over a different cached reset", async () => {
    const at = new Date(NOW.getTime() + 3_600_000).toISOString();
    const error = { ...ALLOWANCE.error, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetTimeStamp: at } }] };
    const r = await rig(["a", "b"], { a: ultra(reset), b: ultra(reset) }, {}, () => Response.json({ error }, { status: 429 }));
    const res = await r.call();
    expect(res.headers.get("retry-after")).toBe(String((Date.parse(at) - NOW.getTime()) / 1000));
  });
  test("no reader can name a reset: the same limit, with reset time unavailable and no guessed time", async () => {
    const r = await rig(["a", "b"], { a: undefined, b: undefined });
    const res = await r.call();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeNull();
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("You've hit your usage limit (Google AI Ultra plan allowance for gemini-4-neon, every pool member). Reset time is unavailable.");
    expect(r.logs.some((l) => l.includes('"reset_known":false'))).toBe(true);
  });
  test("a refresh gives the reset that the cache lacked", async () => {
    const r = await rig(["a", "b"], { a: undefined, b: undefined }, { a: ultra(reset), b: ultra(reset) });
    const body = (await (await r.call()).json()) as { error: { message: string } };
    expect(body.error.message).toContain("Resets at ");
    expect(body.error.message).not.toContain("unavailable");
  });
  test("a burst 429 is not turned into an allowance limit", async () => {
    const r = await rig(["a", "b"], { a: ultra(reset), b: ultra(reset) }, {}, () => new Response(JSON.stringify(BURST), { status: 429, headers: { "content-type": "application/json" } }));
    const res = await r.call();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(BURST.error.message);
  });
  test("no member is held for the next request: each request still asks Google", async () => {
    const r = await rig(["a", "b"], { a: ultra(reset), b: ultra(reset) });
    await (await r.call()).text();
    await (await r.call()).text();
    expect(r.upstream()).toBe(4);
  });
});
