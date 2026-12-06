import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../../src/identities/gemini-oauth.ts";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { fetchGeminiUsage, withGeminiUsage } from "../../src/gateway/gemini-quota.ts";
import { geminiCreditTypes, parseCreditTypes, resetGeminiSettingsCache } from "../../src/gateway/gemini-settings.ts";
import { GeminiState, creditExtraUsage } from "../../src/gateway/gemini-state.ts";
import {
  classifyGeminiError,
  creditsOfEnvelope,
  geminiFamilyOf,
  geminiScopeApplies,
  geminiValidationRequired,
  googleErrorDetail,
  jsonShape,
  observeCredits,
  parseQuotaSummary,
  parseRemainingCredits,
  quotaRefusalDetails,
} from "../../src/gateway/gemini-wire.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { MemoryHoldShare } from "../../src/gateway/hold-share.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { pickIdentity, scopedModelMatches, usageForModel, utilisationOf } from "../../src/gateway/select.ts";
import { MemoryUsageReadings } from "../../src/gateway/usage-readings.ts";
import { createUsageSource } from "../../src/gateway/usage-source.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { fetchGeminiLimits } from "../../src/cli/limits/gemini-limits.ts";
import { collectLimitTargets, geminiLimitTarget } from "../../src/cli/limits/collect.ts";
import { formatLimitsReport } from "../../src/cli/limits/report.ts";
import { mapGatewayLimitRow } from "../../src/identities/gateway-limits-reader.ts";
import { geminiPoolRow } from "../../src/identities/pool/gemini-pool.ts";
import { mergeGatewayLimits } from "../../src/server/gateway-limits.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";

/** Route is the owner's choice against Google's terms (29 Nov). Every credential-shaped value below is synthetic. */
const T0 = Date.parse("2026-11-29T08:00:00.000Z");
const PROJECT = "SYNTHETIC_FIXTURE-gemini-project-0001";
const enc = new TextEncoder();
const dec = new TextDecoder();
const ADMIN = "adm-SYNTHETIC_FIXTURE-0123456789abcdef";

const bucket = (bucketId: string, window: string, remainingFraction: number, resetTime: string, extra: Record<string, unknown> = {}) => ({ bucketId, window, remainingFraction, resetTime, ...extra });
const SUMMARY = {
  groups: [
    { buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z"), bucket("gemini-weekly", "weekly", 0.5, "2026-12-03T00:00:00Z")] },
    { buckets: [bucket("3p-5h", "5h", 0.2, "2026-11-29T11:00:00Z"), bucket("3p-weekly", "weekly", 0, "2026-12-02T00:00:00Z"), bucket("gemini-argon-wtu-weekly", "weekly", 0.9, "2026-12-04T00:00:00Z")] },
  ],
};

/** The Gemini group alone (an account that Google gives Gemini windows). */
const SUMMARY_GEMINI = { groups: [SUMMARY.groups[0]!] };
/** The real shape of the summary for one account (29 Nov 2026): ONE group, "Claude and GPT models", and no Gemini buckets. Synthetic values. */
const SUMMARY_3P = { groups: [{ buckets: [bucket("3p-5h", "5h", 0.6, "2026-11-29T11:00:00Z"), bucket("3p-weekly", "weekly", 0.9, "2026-12-02T00:00:00Z")] }] };

const errBody = (code: number, status: string, details: unknown[], message = "m") => JSON.stringify({ error: { code, status, message, details } });
const RETRY = (delay: string) => ({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay });
const INFO = (reason: string, metadata?: Record<string, string>) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, ...(metadata ? { metadata } : {}) });

describe("gemini limits: wire reading of Google's answers", () => {
  test("the quota summary gives one real window per bucket with its share and reset", () => {
    const buckets = parseQuotaSummary(SUMMARY, T0)!;
    expect(buckets.map((b) => [b.id, b.window, b.scope, b.remaining, b.resetsAt])).toEqual([
      ["gemini-5h", "5h", "Gemini", 0.75, "2026-11-29T12:00:00.000Z"],
      ["gemini-weekly", "weekly", "Gemini", 0.5, "2026-12-03T00:00:00.000Z"],
      ["3p-5h", "5h", "Third-party", 0.2, "2026-11-29T11:00:00.000Z"],
      ["3p-weekly", "weekly", "Third-party", 0, "2026-12-02T00:00:00.000Z"],
      ["gemini-argon-wtu-weekly", "weekly", "Argon", 0.9, "2026-12-04T00:00:00.000Z"],
    ]);
  });

  test("a bucket with no number or a disabled bucket is left out, never read as zero; a fraction is clamped", () => {
    const out = parseQuotaSummary({ groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h" }, bucket("gemini-weekly", "weekly", 0.4, "2026-12-03T00:00:00Z", { disabled: true }), bucket("3p-5h", "5h", 1.7, "bad time")] }] }, T0)!;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "3p-5h", remaining: 1 });
    expect(out[0]!.resetsAt).toBeUndefined();
    expect(parseQuotaSummary({})).toBeUndefined();
    expect(parseQuotaSummary("x")).toBeUndefined();
  });

  test("model families decide which windows limit a request", () => {
    expect(geminiFamilyOf("gemini-4-neon")).toBe("Gemini");
    expect(geminiFamilyOf("gemini-argon-1")).toBe("Argon");
    expect(geminiFamilyOf("claude-sonnet-5-5")).toBe("Third-party");
    expect(geminiFamilyOf("gpt-oss-120b")).toBe("Third-party");
    expect(geminiScopeApplies("Gemini", "gemini-argon-1")).toBe(true);
    expect(geminiScopeApplies("Argon", "gemini-4-neon")).toBe(false);
    expect(geminiScopeApplies("Third-party", "gemini-4-neon")).toBe(false);
    expect(geminiScopeApplies("Third-party", undefined)).toBe(false);
  });

  test("a full third-party window never blocks a Gemini request, and a full Gemini window never blocks a Claude request", () => {
    const usage: PoolUsage = {
      status: "live",
      capturedAt: "",
      windows: [
        { label: "five-hour", utilization: 100, model: "Third-party" },
        { label: "five-hour", utilization: 10, model: "Gemini" },
      ],
    };
    expect(utilisationOf(usageForModel(usage, "gemini-4-neon"))).toBe(10);
    expect(utilisationOf(usageForModel(usage, "claude-sonnet-5-5"))).toBe(100);
    expect(utilisationOf(usageForModel(usage, undefined))).toBeUndefined();
  });

  test("429 and 503 are classified: RetryInfo is short, QUOTA_EXHAUSTED is long, MODEL_CAPACITY_EXHAUSTED is the model's", () => {
    const now = 1_000_000;
    const body = (s: string) => enc.encode(s);
    expect(classifyGeminiError(429, body(errBody(429, "RESOURCE_EXHAUSTED", [RETRY("7s")])), now)).toEqual({ kind: "rate", retryAfterSec: 7 });
    expect(classifyGeminiError(429, body(errBody(429, "RESOURCE_EXHAUSTED", [])), now)).toEqual({ kind: "rate" });
    expect(classifyGeminiError(429, body(errBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "1h" })])), now)).toEqual({ kind: "quota", resetAtSec: 1000 + 3600, resetSource: "quota_delay" });
    expect(classifyGeminiError(503, body(errBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("20s")])), now)).toEqual({ kind: "capacity", retryAfterSec: 20 });
    expect(classifyGeminiError(503, body(errBody(503, "UNAVAILABLE", [])), now)).toEqual({ kind: "other" });
    expect(classifyGeminiError(403, body(errBody(403, "PERMISSION_DENIED", [INFO("TOS_VIOLATION")])), now)).toEqual({ kind: "suspended" });
    expect(classifyGeminiError(412, body('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"Google has suspended Antigravity access"}}'), now)).toEqual({ kind: "suspended" });
    expect(classifyGeminiError(500, body("<html>"), now)).toEqual({ kind: "other" });
  });
});

describe("gemini limits: the credits owner setting", () => {
  let dir: string;
  const saved = process.env.AIS_GATEWAY_GEMINI_SETTINGS;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ais-gemini-settings-"));
    resetGeminiSettingsCache();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_SETTINGS;
    else process.env.AIS_GATEWAY_GEMINI_SETTINGS = saved;
    resetGeminiSettingsCache();
    rmSync(dir, { recursive: true, force: true });
  });

  test("only known credit types pass; anything else allows none", () => {
    expect(parseCreditTypes({ enabledCreditTypes: ["GOOGLE_ONE_AI", "GOOGLE_ONE_AI", "OTHER", 3] })).toEqual(["GOOGLE_ONE_AI"]);
    expect(parseCreditTypes({ enabledCreditTypes: "GOOGLE_ONE_AI" })).toEqual([]);
    expect(parseCreditTypes(null)).toEqual([]);
    expect(parseCreditTypes({})).toEqual([]);
  });

  test("it is off with no file and with a bad file, and on only when the file lists the type", () => {
    const path = join(dir, "gateway-gemini.json");
    const env = { AIS_GATEWAY_GEMINI_SETTINGS: path };
    expect(geminiCreditTypes(env, 0)).toEqual([]);
    resetGeminiSettingsCache();
    writeFileSync(path, "not json");
    expect(geminiCreditTypes(env, 0)).toEqual([]);
    resetGeminiSettingsCache();
    writeFileSync(path, JSON.stringify({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }));
    expect(geminiCreditTypes(env, 0)).toEqual(["GOOGLE_ONE_AI"]);
    // The file is read again after a few seconds.
    writeFileSync(path, JSON.stringify({ enabledCreditTypes: [] }));
    expect(geminiCreditTypes(env, 1000)).toEqual(["GOOGLE_ONE_AI"]);
    expect(geminiCreditTypes(env, 6000)).toEqual([]);
  });

  test("the owner setting adds nothing to a client call: the setting is read by the pool pick only", () => {
    // The gateway is a pass-through: the client builds the envelope, so `enabledCreditTypes` reaches Google only when the client sends it.
    expect(geminiCreditTypes({ AIS_GATEWAY_GEMINI_SETTINGS: join(dir, "none.json") }, 0)).toEqual([]);
  });

  test("remaining credits are read from the answer and stay in the client's bytes", async () => {
    expect(parseRemainingCredits([{ creditType: "GOOGLE_ONE_AI", creditAmount: "150" }, { creditType: "", creditAmount: 1 }, { creditType: "X", creditAmount: -2 }])).toEqual([{ creditType: "GOOGLE_ONE_AI", amount: 150 }]);
    expect(creditsOfEnvelope('{"response":{},"remainingCredits":[{"creditType":"GOOGLE_ONE_AI","creditAmount":9}]}')).toEqual([{ creditType: "GOOGLE_ONE_AI", amount: 9 }]);
    const seen: unknown[] = [];
    const balance = [{ creditType: "GOOGLE_ONE_AI", amount: 42 }];
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ response: { b: 2 }, remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 42 }] })}\n\n`)); c.close(); } });
    const text = await new Response(observeCredits(stream, (c) => seen.push(c))).text();
    expect(text).toBe('data: {"response":{"b":2},"remainingCredits":[{"creditType":"GOOGLE_ONE_AI","creditAmount":42}]}\n\n');
    expect(seen).toEqual([balance]);
  });

  test("the view shows the balance; with the setting off it says Google does not draw it", () => {
    const reading = { balances: [{ creditType: "GOOGLE_ONE_AI", amount: 1250 }], at: "2026-11-29T08:00:00.000Z" };
    expect(creditExtraUsage(reading, true)).toMatchObject({ enabled: true, available: true, label: "Google One AI credits: 1250 left" });
    const off = creditExtraUsage(reading, false)!;
    expect(off).toMatchObject({ enabled: false, available: false });
    expect(off.label).toContain("not drawn");
    expect(creditExtraUsage({ ...reading, balances: [{ creditType: "GOOGLE_ONE_AI", amount: 0 }] }, true)).toMatchObject({ available: false });
    expect(creditExtraUsage(undefined, true)).toBeUndefined();
  });
});

describe("gemini limits: Google's refusal detail", () => {
  test("the quota error keeps reviewed codes", () => {
    expect(googleErrorDetail(errBody(403, "PERMISSION_DENIED", [INFO("SYNTHETIC_FIXTURE_ACCOUNT"), INFO("SERVICE_DISABLED")], "Private provider text"))).toEqual({ status: "PERMISSION_DENIED", reason: "SERVICE_DISABLED" });
    expect(googleErrorDetail(errBody(403, "SYNTHETIC_FIXTURE_ACCOUNT", [INFO("SYNTHETIC_FIXTURE_ACCOUNT")], ""))).toBeUndefined();
    expect(googleErrorDetail("<html>no</html>")).toBeUndefined();
  });

  test("a missing scope is detected from its reason or message", () => {
    expect(googleErrorDetail(errBody(403, "PERMISSION_DENIED", [INFO("ACCESS_TOKEN_SCOPE_INSUFFICIENT")]))?.missingScope).toBe(true);
    expect(googleErrorDetail(errBody(403, "PERMISSION_DENIED", [], "Request had insufficient authentication scopes."))?.missingScope).toBe(true);
    expect(googleErrorDetail(errBody(403, "PERMISSION_DENIED", [INFO("SERVICE_DISABLED")]))?.missingScope).toBeUndefined();
  });
});

describe("gemini limits: reading the quota from Google", () => {
  const cred = { identity: "a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: PROJECT };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const isSummary = (input: string | URL | Request): boolean => String(input).endsWith(":retrieveUserQuotaSummary");
  /** A fake where the summary call answers `summary`. Any other method answers 404 (the CLI call is never made). */
  const route = (summary: () => Response): typeof fetch => (async (input: string | URL | Request) => (isSummary(input) ? summary() : json({}, 404))) as unknown as typeof fetch;
  const refusal = (reason = "VALIDATION_REQUIRED", message = "Verify your account to continue.", details: unknown[] = [INFO(reason)]) => JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message, details } });
  const FIVE = { label: "five-hour", utilization: 25, resetsAt: "2026-11-29T12:00:00.000Z", model: "Gemini" };
  const WEEK = { label: "seven-day", utilization: 50, resetsAt: "2026-12-03T00:00:00.000Z", model: "Gemini" };

  let savedUa: string | undefined;
  beforeEach(() => {
    savedUa = process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
  });
  afterEach(() => {
    if (savedUa === undefined) delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    else process.env.AIS_GATEWAY_GEMINI_USER_AGENT = savedUa;
  });

  test("only the summary call is made, to the daily host; only the Gemini 5-hour and weekly buckets are windows", async () => {
    const calls: Array<{ url: string; body: string; auth: string | null }> = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body), auth: new Headers(init?.headers).get("authorization") });
      return json(SUMMARY_GEMINI);
    }) as unknown as typeof fetch;
    const usage = await fetchGeminiUsage(cred, fake, () => T0);
    expect(calls.map((c) => c.url)).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"]);
    expect(calls[0]).toMatchObject({ body: JSON.stringify({ project: PROJECT }), auth: "Bearer tok-a-SYNTHETIC_FIXTURE" });
    expect(usage.status).toBe("live");
    expect(usage.capturedAt).toBe("2026-11-29T08:00:00.000Z");
    // The web usage page shows two limits: the 5-hour and the weekly one. Third-party, Argon and per-model windows are not shown.
    expect(usage.windows).toEqual([FIVE, WEEK]);
    expect(usage.note).toBeUndefined();
    expect(usage.maxUtilization).toBeUndefined();
  });

  test("a monthly bucket is never a window: only the 5-hour and weekly windows show, and the console uses the web page words", async () => {
    const monthly = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z"), bucket("gemini-monthly", "monthly", 0.4, "2026-12-01T00:00:00Z"), bucket("gemini-weekly", "weekly", 0.5, "2026-12-03T00:00:00Z")] }] };
    const usage = await fetchGeminiUsage(cred, route(() => json(monthly)), () => T0);
    expect(usage.windows).toEqual([FIVE, WEEK]);
    expect(usage.note).toBeUndefined();
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage })!;
    expect(row.windows.map((w) => [w.label, w.category])).toEqual([["Antigravity usage (5 hours)", "session"], ["Antigravity weekly limit", "week"]]);
  });

  test("the gateway and console preserve Gemini usage below one percent", async () => {
    const summary = { buckets: [
      { bucketId: "gemini-5h", remainingFraction: 0.99013 },
      { bucketId: "gemini-weekly", remainingFraction: 0.99763 },
      { bucketId: "3p-5h", remainingFraction: 0 },
    ] };
    const usage = await fetchGeminiUsage(cred, route(() => json(summary)), () => T0);
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage })!;
    expect(row.windows[0]?.usedPercent).toBeCloseTo(0.987, 9);
    expect(row.windows[1]?.usedPercent).toBeCloseTo(0.237, 9);
    expect(utilisationOf(usageForModel(usage, "gemini-example"))).toBeCloseTo(0.987, 9);
    expect(utilisationOf(usageForModel(usage, "gpt-example"))).toBe(100);
  });

  test("with no weekly bucket the note says Google gave no weekly limit, and never a monthly one", async () => {
    const fiveOnly = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z")] }] };
    const usage = await fetchGeminiUsage(cred, route(() => json(fiveOnly)), () => T0);
    expect(usage.windows).toEqual([FIVE]);
    expect(usage.note).toBe("Google gave no weekly limit (its answer names: 5-hour); only the 5-hour limit is shown");
    expect(usage.note).not.toContain("monthly");
  });

  test("the daily host sends the reset times: each window carries its resetsAt", async () => {
    const usage = await fetchGeminiUsage(cred, (async () => json(SUMMARY_GEMINI)) as unknown as typeof fetch, () => T0);
    expect(usage.windows!.map((w) => [w.label, w.resetsAt])).toEqual([["five-hour", "2026-11-29T12:00:00.000Z"], ["seven-day", "2026-12-03T00:00:00.000Z"]]);
  });

  describe("the quota summary is read from the daily host only (30 Nov 2026)", () => {
    const DAILY = "daily-cloudcode-pa.googleapis.com";
    const hostOf = (input: string | URL | Request): string => new URL(String(input)).host;
    const DAILY_SUMMARY = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.9911, "2026-11-29T12:00:00Z"), bucket("gemini-weekly", "weekly", 0.9977, "2026-12-03T00:00:00Z")] }] };

    test("(a) the daily host returns both windows with the client string in one call", async () => {
      const calls: string[] = [];
      const fake = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(`${hostOf(input)} ${new Headers(init?.headers).get("user-agent") === ANTIGRAVITY_CLIENT_USER_AGENT ? "client" : "other"}`);
        return json(DAILY_SUMMARY);
      }) as unknown as typeof fetch;
      const usage = await fetchGeminiUsage(cred, fake, () => T0);
      expect(calls).toEqual([`${DAILY} client`]);
      expect(usage.windows!.map((w) => [w.label, w.resetsAt])).toEqual([["five-hour", "2026-11-29T12:00:00.000Z"], ["seven-day", "2026-12-03T00:00:00.000Z"]]);
      expect(usage.windows![0]!.utilization).toBeCloseTo(0.89, 9);
      expect(usage.windows![1]!.utilization).toBeCloseTo(0.23, 9);
    });

    test.each([[503], [500], [404]])("(b) the daily host answers HTTP %i: unavailable, and the production host is never asked", async (code) => {
      const hosts: string[] = [];
      const fake = (async (input: string | URL | Request) => {
        hosts.push(hostOf(input));
        return json({}, code);
      }) as unknown as typeof fetch;
      const usage = await fetchGeminiUsage(cred, fake, () => T0);
      expect(hosts).toEqual([DAILY]);
      expect(usage.status).toBe("unavailable");
      expect(usage.windows).toEqual([]);
      expect(usage.error).toContain(String(code));
    });

    test("(b) a network error on the daily host: unavailable, and the production host is never asked", async () => {
      const hosts: string[] = [];
      const fake = (async (input: string | URL | Request) => {
        hosts.push(hostOf(input));
        throw new Error("connect failed");
      }) as unknown as typeof fetch;
      const usage = await fetchGeminiUsage(cred, fake, () => T0);
      expect(hosts).toEqual([DAILY]);
      expect(usage.status).toBe("unavailable");
      expect(usage.error).toBe("retrieveUserQuotaSummary could not be read (network error)");
    });
  });

  test("the summary call sends the Antigravity headers to the daily host and makes no second call", async () => {
    const seen: Array<{ url: string; body: string; headers: Headers }> = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers) });
      return json(SUMMARY_GEMINI);
    }) as unknown as typeof fetch;
    await fetchGeminiUsage(cred, fake, () => T0);
    expect(seen).toHaveLength(1);
    const summary = seen[0]!;
    expect(seen.some((c) => c.url.endsWith(":retrieveUserQuota"))).toBe(false);
    expect(summary.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    expect(JSON.parse(summary.body)).toEqual({ project: PROJECT });
    expect(summary.headers.get("user-agent")).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
    expect(summary.headers.get("accept-encoding")).toBe("gzip");
    expect(summary.headers.has("accept")).toBe(false);
    expect([...summary.headers.keys()].sort()).toEqual(["accept-encoding", "authorization", "content-type", "user-agent"]);
  });

  test("the real summary of one account: one group, Claude and GPT models, with 5-hour and weekly windows labelled by that group", async () => {
    const usage = await fetchGeminiUsage(cred, route(() => json(SUMMARY_3P)), () => T0);
    expect(usage.status).toBe("live");
    expect(usage.windows).toEqual([
      { label: "five-hour", utilization: 40, resetsAt: "2026-11-29T11:00:00.000Z", model: "Third-party" },
      { label: "seven-day", utilization: 10, resetsAt: "2026-12-02T00:00:00.000Z", model: "Third-party" },
    ]);
    expect(usage.note).toBeUndefined();
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage })!;
    expect(row.windows.map((w) => [w.label, w.category, w.usedPercent])).toEqual([
      ["Antigravity usage (5 hours), Claude and GPT models", "session", 40],
      ["Antigravity weekly limit, Claude and GPT models", "week", 10],
    ]);
  });

  test("when Google sends a Gemini group and a third-party group, both show their 5-hour and weekly windows; Argon stays out", async () => {
    const usage = await fetchGeminiUsage(cred, route(() => json(SUMMARY)), () => T0);
    expect(usage.windows!.map((w) => [w.model, w.label, w.utilization])).toEqual([
      ["Gemini", "five-hour", 25],
      ["Gemini", "seven-day", 50],
      ["Third-party", "five-hour", 80],
      ["Third-party", "seven-day", 100],
    ]);
    // A full third-party window does not turn the whole login into a rate-limited one: the status follows the Gemini windows.
    expect(usage.status).toBe("live");
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage })!;
    expect(row.windows.map((w) => w.label)).toEqual(["Antigravity usage (5 hours)", "Antigravity weekly limit", "Antigravity usage (5 hours), Claude and GPT models", "Antigravity weekly limit, Claude and GPT models"]);
  });

  test("a third-party weekly bucket keeps its scope when the 5-hour bucket is missing", async () => {
    const weeklyOnly = { groups: [{ buckets: [bucket("3p-weekly", "weekly", 0.9, "2026-12-02T00:00:00Z")] }] };
    const usage = await fetchGeminiUsage(cred, route(() => json(weeklyOnly)), () => T0);
    expect(usage.status).toBe("live");
    expect(usage.windows).toEqual([{ label: "seven-day", utilization: 10, resetsAt: "2026-12-02T00:00:00.000Z", model: "Third-party" }]);
    expect(usage.note).toBe("Google gave no 5-hour limit figure");
    expect(utilisationOf(usageForModel(usage, "gemini-example"))).toBeUndefined();
  });

  test("a label that appears twice keeps one window, the one with the highest use", async () => {
    const twice = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z"), bucket("gemini-5h-b", "5h", 0.4, "2026-11-29T13:00:00Z"), bucket("gemini-weekly", "weekly", 0.5, "2026-12-03T00:00:00Z")] }] };
    const usage = await fetchGeminiUsage(cred, route(() => json(twice)), () => T0);
    expect(usage.windows).toEqual([{ label: "five-hour", utilization: 60, resetsAt: "2026-11-29T13:00:00.000Z", model: "Gemini" }, WEEK]);
  });

  test("account validation refusal gives one daily quota request and no windows", async () => {
    const calls: Array<{ url: string; ua: string | null }> = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const ua = new Headers(init?.headers).get("user-agent");
      calls.push({ url: String(input), ua });
      return ua === ANTIGRAVITY_USER_AGENT ? json(SUMMARY_3P) : new Response(refusal(), { status: 403 });
    }) as unknown as typeof fetch;
    const usage = await fetchGeminiUsage(cred, fake, () => T0);
    expect(calls).toEqual([{
      url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      ua: ANTIGRAVITY_CLIENT_USER_AGENT,
    }]);
    expect(usage).toEqual({
      status: "unavailable",
      windows: [],
      error: "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)",
      capturedAt: new Date(T0).toISOString(),
    });
  });

  test("a quota suspension gives one daily quota request and no windows", async () => {
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(refusal("TOS_VIOLATION", "Suspended."), { status: 403 });
    }) as unknown as typeof fetch;
    const usage = await fetchGeminiUsage(cred, fake, () => T0);
    expect(calls).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"]);
    expect(usage).toMatchObject({ status: "unavailable", windows: [], error: expect.stringContaining("TOS_VIOLATION") });
  });

  test("a quota refusal uses the configured User-Agent in its only request", async () => {
    process.env.AIS_GATEWAY_GEMINI_USER_AGENT = "SYNTHETIC_FIXTURE-client/9";
    const agents: Array<string | null> = [];
    const fake = (async (_input: string | URL | Request, init?: RequestInit) => {
      agents.push(new Headers(init?.headers).get("user-agent"));
      return new Response(refusal(), { status: 403 });
    }) as unknown as typeof fetch;
    expect(await fetchGeminiUsage(cred, fake, () => T0)).toMatchObject({ status: "unavailable", windows: [] });
    expect(agents).toEqual(["SYNTHETIC_FIXTURE-client/9"]);
  });

  test("validation logs and the quota error contain only reviewed fields", async () => {
    const accountId = "acct-73";
    const verification = "Verify your account to continue";
    const link = "https://accounts.example.test/signin?token=ya29.SYNTHETIC_FIXTURE-token";
    const refusalDetails = [
      INFO("VALIDATION_REQUIRED", { accountId, hint: verification, validation_url: link, quotaResetDelay: "2.5s" }),
      { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: verification, url: link }] },
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", accountId: 73, violations: [{ subject: accountId, description: verification }] },
      INFO("SYNTHETIC_FIXTURE_ACCOUNT"),
      RETRY("1.5s"),
    ];
    const lines: string[] = [];
    const usage = await fetchGeminiUsage(cred, route(() => new Response(refusal("VALIDATION_REQUIRED", `${verification} ${accountId}`, refusalDetails), { status: 403 })), () => T0, undefined, (l) => lines.push(l), "a");
    expect(usage).toMatchObject({ status: "unavailable", windows: [], error: "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)" });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { event: "gemini-quota-summary-refused", identity: "a", http: 403, status: "PERMISSION_DENIED", reason: "VALIDATION_REQUIRED", validationRequired: true },
      {
        event: "gemini-quota-refused-details", identity: "a", http: 403, method: "retrieveUserQuotaSummary",
        details: [{ reason: "VALIDATION_REQUIRED", quotaResetDelaySecs: 2.5 }, { retryDelaySecs: 1.5 }],
      },
    ]);
    const publicRow = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage });
    expect(publicRow?.error).toBe(usage.error);
    for (const output of [...lines, JSON.stringify(publicRow)]) {
      for (const bad of [accountId, "accountId", verification, "accounts.example.test", "ya29", "SYNTHETIC_FIXTURE_ACCOUNT"]) expect(output).not.toContain(bad);
    }
  });

  test("a refusal with no details logs an empty list", async () => {
    const lines: string[] = [];
    await fetchGeminiUsage(cred, route(() => new Response("<html>denied</html>", { status: 403 })), () => T0, undefined, (l) => lines.push(l));
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((l) => [l.event, l.method ?? null])).toEqual([["gemini-quota-summary-refused", null], ["gemini-quota-refused-details", "retrieveUserQuotaSummary"]]);
    expect(parsed[0]).toEqual({ event: "gemini-quota-summary-refused", http: 403 });
    expect(parsed[1]).toMatchObject({ http: 403, details: [] });
  });

  test("quota details ignore unknown fields and process at most 20 entries", () => {
    expect(quotaRefusalDetails("<html>no</html>")).toEqual([]);
    expect(quotaRefusalDetails(JSON.stringify({ error: { details: [{ quotaInfo: 1, metadata: { next: "2s" } }] } }))).toEqual([]);
    const big = JSON.stringify({ error: { details: Array.from({ length: 30 }, () => RETRY("3s")) } });
    expect(quotaRefusalDetails(big)).toEqual(Array.from({ length: 20 }, () => ({ retryDelaySecs: 3 })));
  });

  test("a refusal for a missing scope says the login needs a new sign-in", async () => {
    const lines: string[] = [];
    const usage = await fetchGeminiUsage(cred, route(() => new Response(refusal("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "Request had insufficient authentication scopes."), { status: 403 })), () => T0, undefined, (l) => lines.push(l));
    expect(usage.error).toContain("HTTP 403 PERMISSION_DENIED: ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    expect(usage.error).toContain("the login lacks a Google scope, sign in again on the console Auth page");
    expect(JSON.parse(lines[0]!)).toMatchObject({ action: "sign-in-again" });
  });

  test("the usage fetcher gives only the 5-hour and weekly windows and never calls fetchAvailableModels, also when the model list has a quotaInfo", async () => {
    const summaryOk = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.5, "2026-11-29T10:00:00Z"), bucket("gemini-weekly", "weekly", 0.25, "2026-12-03T00:00:00Z")] }] };
    const list = { models: { "model-zero": { displayName: "Model Zero", quotaInfo: { remainingFraction: 0, resetTime: "2026-11-30T03:00:00Z" } }, "model-half": { displayName: "Model Half", quotaInfo: { remainingFraction: 0.5 } } } };
    const urls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input).endsWith(":fetchAvailableModels") ? json(list) : json(summaryOk);
    }) as unknown as typeof fetch;
    const fetcher = withGeminiUsage({ get: async () => cred }, new GeminiState(), (async () => undefined) as never, fake, () => T0, () => undefined);
    const usage = (await fetcher("gemini", "a"))!;
    expect(usage.status).toBe("live");
    expect(usage.windows?.map((w) => w.label)).toEqual(["five-hour", "seven-day"]);
    expect(urls.some((u) => u.endsWith(":fetchAvailableModels"))).toBe(false);
    expect(urls).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"]);
  });

  test("the limits reader shows only the 5-hour and weekly rows for gemini, also when a stored reading carries per-model windows", () => {
    const row = mapGatewayLimitRow({
      provider: "gemini",
      identity: "a",
      status: "live",
      windows: [
        { label: "five-hour", utilization: 50, resetsAt: "2026-11-29T10:00:00Z", model: "Gemini" },
        { label: "seven-day", utilization: 25, resetsAt: "2026-12-03T00:00:00Z", model: "Gemini" },
        { label: "Model Zero", utilization: 100, resetsAt: "2026-11-30T03:00:00Z", model: "model-zero" },
        { label: "Model Half", utilization: 50, model: "model-half" },
        { label: "monthly", utilization: 10 },
      ],
    })!;
    expect(row.windows.map((w) => [w.label, w.category])).toEqual([["Antigravity usage (5 hours)", "session"], ["Antigravity weekly limit", "week"]]);
  });

  test("the usage fetcher logs a repeated refusal once for each identity, however many polls", async () => {
    const fake = route(() => new Response(refusal(), { status: 403 }));
    const logged: string[] = [];
    const fetcher = withGeminiUsage({ get: async (_p, identity) => ({ ...cred, identity }) }, new GeminiState(), (async () => undefined) as never, fake, () => T0, (l) => logged.push(l));
    for (let i = 0; i < 5; i++) await fetcher("gemini", "a");
    expect(logged.map((l) => (JSON.parse(l) as { identity: string }).identity)).toEqual(["a", "a"]); // the refusal line and the details line, once
    await fetcher("gemini", "b");
    expect(logged.map((l) => (JSON.parse(l) as { identity: string }).identity)).toEqual(["a", "a", "b", "b"]);
  });

  test("a good read clears the once-only log of that login, and a full log says so once", async () => {
    const summaryOk = { quotaSummary: { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5, resetTime: "2026-11-29T10:00:00Z" }] } };
    let refuse = true;
    const fake = route(() => (refuse ? new Response(refusal(), { status: 403 }) : json(summaryOk)));
    const logged: string[] = [];
    const fetcher = withGeminiUsage({ get: async () => cred }, new GeminiState(), (async () => undefined) as never, fake, () => T0, (l) => logged.push(l));
    await fetcher("gemini", "a");
    await fetcher("gemini", "a");
    expect(logged).toHaveLength(2); // the summary line and the details line, once
    refuse = false;
    await fetcher("gemini", "a");
    await fetcher("gemini", "a");
    expect(logged).toHaveLength(2); // a good read logs nothing
    refuse = true;
    await fetcher("gemini", "a");
    expect(logged).toHaveLength(4);
    // Past 64 lines, one "cap reached" line is logged and no more.
    const many: string[] = [];
    const capped = withGeminiUsage({ get: async (_p, identity) => ({ ...cred, identity }) }, new GeminiState(), (async () => undefined) as never, fake, () => T0, (l) => many.push(l));
    for (let i = 0; i < 70; i++) await capped("gemini", `id-${i}`);
    for (let i = 0; i < 70; i++) await capped("gemini", `id-${i}`);
    expect(many).toHaveLength(65);
    expect(many.filter((l) => l.includes("gemini-quota-log-cap-reached"))).toHaveLength(1);
  });

  test("a summary that holds no usable bucket logs its key paths once, never a value, and the reading is an error", async () => {
    const odd = { quotaSummary: { SYNTHETIC_FIXTURE_secret: "tok-SYNTHETIC_FIXTURE", items: [{ name: "x", level: 3 }] } };
    const lines: string[] = [];
    const fake = route(() => json(odd));
    const usage = await fetchGeminiUsage(cred, fake, () => T0, undefined, (l) => lines.push(l));
    expect(usage.status).toBe("unavailable");
    expect(usage.error).toContain("answered an unknown shape");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "gemini-quota-summary-shape", outcome: "unknown-shape", keys: ["quotaSummary.SYNTHETIC_FIXTURE_secret:string", "quotaSummary.items[].level:number", "quotaSummary.items[].name:string"] });
    expect(lines[0]).not.toContain("tok-SYNTHETIC_FIXTURE");
    // The usage fetcher logs the shape once for each fetcher (each gateway instance), not on every poll.
    const logged: string[] = [];
    const fetcher = withGeminiUsage({ get: async () => cred }, new GeminiState(), (async () => undefined) as never, fake, () => T0, (l) => logged.push(l));
    await fetcher("gemini", "a");
    await fetcher("gemini", "a");
    expect(logged).toHaveLength(1);
  });

  test("the summary is read wherever Google nests it, with other window names, snake case and epoch or {seconds} resets", () => {
    const out = parseQuotaSummary({
      quotaSummary: {
        groups: [
          { buckets: [{ bucket_id: "gemini-5h", window: "WINDOW_5H", remaining_fraction: "0.5", reset_time: { seconds: "1795972986", nanos: 0 } }] },
          { buckets: [{ bucketId: "3p-weekly", window: "WEEKLY", usedFraction: 0.25, resetTime: 1795972986 }, { bucketId: "gemini-weekly", resetTime: "2026-12-03T00:00:00Z" }] },
        ],
      },
    }, T0)!;
    expect(out.map((b) => [b.id, b.window, b.scope, b.remaining, b.resetsAt])).toEqual([
      ["gemini-5h", "5h", "Gemini", 0.5, "2026-11-29T17:23:06.000Z"],
      ["3p-weekly", "weekly", "Third-party", 0.75, "2026-11-29T17:23:06.000Z"],
      // proto3 JSON omits a zero: a bucket with a later reset and no figure is used up, here because other buckets prove `remainingFraction`.
      ["gemini-weekly", "weekly", "Gemini", 0, "2026-12-03T00:00:00.000Z"],
    ]);
    expect(parseQuotaSummary({ groups: [{ buckets: [] }] }, T0)).toEqual([]);
    expect(parseQuotaSummary({ groups: [] })).toBeUndefined();
    expect(parseQuotaSummary({ buckets: [{ bucketId: "gemini-monthly", remainingFraction: 0.5 }, { bucketId: "gemini-x", window: "MONTHLY", remainingFraction: 0.5 }, { bucketId: "gemini-x30d", window: "30d", remainingFraction: 0.5 }] }, T0)!.map((b) => b.window)).toEqual(["monthly", "monthly", "monthly"]);
  });

  test("the reading shows as the two web page windows on the console row, and a missing weekly limit gets a note", async () => {
    const usage = await fetchGeminiUsage(cred, route(() => json(SUMMARY_GEMINI)), () => T0);
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usage })!;
    expect(row.windows.map((w) => [w.label, w.category])).toEqual([["Antigravity usage (5 hours)", "session"], ["Antigravity weekly limit", "week"]]);
    expect(row.windows.every((w) => w.resetsAtMs !== undefined)).toBe(true);
    expect(row.note).toBeUndefined();
    const fiveOnly = await fetchGeminiUsage(cred, route(() => json({ groups: [{ buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z")] }] })), () => T0);
    const partial = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...fiveOnly })!;
    expect(partial.windows.map((w) => [w.label, w.category])).toEqual([["Antigravity usage (5 hours)", "session"]]);
    expect(partial.note).toContain("Google gave no weekly limit");
    const text = formatLimitsReport([partial], new Date(T0)).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("Google gave no weekly limit");
    expect(text).toContain("Antigravity usage (5 hours)");
  });

  test("a failed read is an honest error reading: no windows, no zero, no token in the text", async () => {
    const down = (async () => json({}, 503)) as unknown as typeof fetch;
    const failed = await fetchGeminiUsage(cred, down, () => T0);
    expect(failed.status).toBe("unavailable");
    expect(failed.windows).toEqual([]);
    expect(failed.maxUtilization).toBeUndefined();
    expect(failed.error).toBe("retrieveUserQuotaSummary answered HTTP 503");
    const leaky = (async () => { throw new Error("connect failed for tok-a-SYNTHETIC_FIXTURE"); }) as unknown as typeof fetch;
    const network = await fetchGeminiUsage(cred, leaky, () => T0);
    expect(network.status).toBe("unavailable");
    expect(network.error).not.toContain("SYNTHETIC_FIXTURE");
    const empty = await fetchGeminiUsage(cred, (async () => json({ groups: [] })) as unknown as typeof fetch, () => T0);
    expect(empty.status).toBe("unavailable");
    expect(empty.windows).toEqual([]);
    const noProject = await fetchGeminiUsage({ identity: "a", accessToken: "x" }, down, () => T0);
    expect(noProject.status).toBe("unavailable");
    expect(noProject.error).toContain("no Cloud Code project");
  });

  test("the usage fetcher reads the member's own login, adds the credits seen in answers, and names a blocked or dead login", async () => {
    const state = new GeminiState();
    state.noteCredits("a", [{ creditType: "GOOGLE_ONE_AI", amount: 77 }], new Date(T0));
    const base = (async () => undefined) as unknown as Parameters<typeof withGeminiUsage>[2];
    const fake = route(() => json(SUMMARY_GEMINI));
    const ok = withGeminiUsage({ get: async () => cred }, state, base, fake, () => T0);
    const usage = (await ok("gemini", "a"))!;
    expect(usage.windows).toHaveLength(2);
    expect(usage.extraUsage?.label).toContain("77");
    expect(await ok("claude", "a")).toBeUndefined(); // other providers go to the base fetcher
    const blocked = withGeminiUsage({ get: async () => { throw new GatewayCredentialError("login-blocked", "gemini", "a"); } }, state, base, fake, () => T0);
    expect(await blocked("gemini", "a")).toMatchObject({ status: "unavailable", windows: [], error: expect.stringContaining("Google blocked this login") });
    const dead = withGeminiUsage({ get: async () => { throw new GatewayCredentialError("login-dead", "gemini", "a"); } }, state, base, fake, () => T0);
    expect(await dead("gemini", "a")).toMatchObject({ status: "unavailable", error: expect.stringContaining("sign in again") });
  });
});

describe("gemini limits: the read-out (gateway admin, ais limits, console)", () => {
  const usageRow: PoolUsage = {
    status: "live",
    windows: [
      { label: "five-hour", utilization: 25, resetsAt: "2026-11-29T12:00:00.000Z", model: "Gemini" },
      { label: "seven-day", utilization: 100, resetsAt: "2026-12-02T00:00:00.000Z", model: "Third-party" },
    ],
    extraUsage: { enabled: true, available: true, label: "Google One AI credits: 12 left" },
    capturedAt: "2026-11-29T08:00:00.000Z",
  };
  let store: CachedGatewayStore;
  beforeEach(async () => {
    store = new CachedGatewayStore(new MemoryGatewayStore());
    await store.warm();
  });
  afterEach(() => store.stop());

  const admin = (over: Partial<Parameters<typeof createAdminApp>[0]> = {}) =>
    createAdminApp({
      store,
      adminToken: ADMIN,
      now: () => new Date(T0),
      poolMembers: async (p) => (p === "gemini" ? ["a", "b"] : []),
      usageFor: async (_p, identity) => (identity === "a" ? usageRow : { status: "unavailable", windows: [], error: "retrieveUserQuotaSummary answered HTTP 503", capturedAt: "2026-11-29T08:00:00.000Z" }),
      ...over,
    });
  const limits = async (app: ReturnType<typeof createAdminApp>) => ((await (await app.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as { limits: Array<Record<string, unknown>> }).limits;

  test("GET /limits lists every Gemini member provider-first with real windows, an honest error row, holds and the dead-login flag", async () => {
    const state = new GeminiState();
    state.setHold("a", { kind: "rate", until: T0 + 7000, reason: "RESOURCE_EXHAUSTED" });
    state.setModelBackoff("gemini-x", T0 + 30_000, "MODEL_CAPACITY_EXHAUSTED");
    const rows = await limits(admin({
      holdsFor: async (provider, identity) => state.holdsOf(identity, T0).map((h) => ({ kind: h.kind, until: new Date(h.until).toISOString(), reason: h.reason, ...(h.model ? { model: h.model } : {}) })),
      usageFailureFor: async (_p, identity) => (identity === "b" ? { error: "retrieveUserQuotaSummary answered HTTP 503", at: "2026-11-29T08:00:00.000Z" } : undefined),
      loginRevokedFor: async (_p, identity) => identity === "b",
    }));
    expect(rows.map((r) => [r.provider, r.identity])).toEqual([["gemini", "a"], ["gemini", "b"]]);
    const a = rows[0]!;
    expect((a.windows as unknown[]).length).toBe(2);
    expect(a.holds).toEqual([
      { kind: "rate", until: "2026-11-29T08:00:07.000Z", reason: "RESOURCE_EXHAUSTED" },
      { kind: "model_capacity", until: "2026-11-29T08:00:30.000Z", reason: "MODEL_CAPACITY_EXHAUSTED", model: "gemini-x" },
    ]);
    const b = rows[1]!;
    expect(b.status).toBe("unavailable");
    expect(b.windows).toEqual([]);
    expect(b.error).toContain("HTTP 503");
    expect(b.loginRevoked).toBe(true);
  });

  test("a dead Gemini login retains the flag and keeps windows only when it has history", async () => {
    const error = "the Google login is dead: sign in again on the console Auth page";
    const rows = await limits(admin({
      usageFor: async (_provider, identity) => identity === "a" ? { ...usageRow, stale: true } : undefined,
      usageFailureFor: async () => ({ error, at: new Date(T0 + 16_000).toISOString() }),
      loginRevokedFor: async () => true,
    }));
    const [cached, unavailable] = rows.map((row) => mapGatewayLimitRow(row)!);
    expect(cached).toMatchObject({ status: "cached", error, loginRevoked: true, capturedAt: usageRow.capturedAt });
    expect(cached!.windows).toHaveLength(2);
    expect(unavailable).toMatchObject({ status: "unavailable", error, loginRevoked: true, windows: [] });
  });

  test.each([
    ["live 20% and the default reserve", 20, undefined, "b"],
    ["live 100% and the default reserve", 100, undefined, "a"],
    ["live 20% at the configured reserve", 20, 20, "a"],
  ] as const)(
    "the Gemini pool display and router agree with stale 5% and %s",
    async (_scenario, utilization, reservePercent, active) => {
      const reading = (utilization: number, stale: boolean): PoolUsage => ({
        status: "live", capturedAt: usageRow.capturedAt, stale,
        windows: [{ label: "five-hour", utilization, model: "Gemini" }],
      });
      const usages = { a: reading(5, true), b: reading(utilization, false) };
      const rows = Object.entries(usages).map(([identity, usage]) =>
        mapGatewayLimitRow({ provider: "gemini", identity, poolMember: true, ...usage })!);
      const pool = geminiPoolRow(rows, undefined, T0, reservePercent);
      const app: GatewayApp = {
        name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini",
        target: { kind: "pool" }, state: "active", createdAt: usageRow.capturedAt, reservePercent,
      };
      const picked = await pickIdentity(app, {
        usageFor: async (_provider, identity) => usages[identity as keyof typeof usages],
        poolMembers: async () => ["a", "b"],
      }, undefined, "gemini-example");
      expect(picked).toEqual({ identity: active });
      expect(rows[0]).toMatchObject({ status: "cached", windows: [{ usedPercent: 5 }] });
      expect(pool?.identity.swapPool).toEqual({ accounts: ["a", "b"], active });
    },
  );

  test("the console maps a gateway row: windows with their scope, holds and credits, and a gateway-only row is added to the host scan", async () => {
    const mapped = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...usageRow, holds: [{ kind: "quota", until: "2026-11-29T09:00:00.000Z", reason: "QUOTA_EXHAUSTED" }, { kind: "bad" }] })!;
    expect(mapped.toolName).toBe("gemini");
    expect(mapped.provider).toBe("google");
    expect(mapped.windows.map((w) => [w.label, w.category, w.usedPercent, w.model])).toEqual([
      ["Antigravity usage (5 hours)", "session", 25, "Gemini"],
      ["Antigravity weekly limit, Claude and GPT models", "week", 100, "Third-party"],
    ]);
    expect(mapped.windows[0]!.resetsAtMs).toBe(Date.parse("2026-11-29T12:00:00.000Z"));
    expect(mapped.holds).toEqual([{ kind: "quota", until: "2026-11-29T09:00:00.000Z", reason: "QUOTA_EXHAUSTED" }]);
    expect(mapped.extraUsage?.label).toContain("12 left");
    expect(mapped.overage).toBeUndefined();
    const failed = mapGatewayLimitRow({ provider: "gemini", identity: "b", status: "unavailable", windows: [], error: "retrieveUserQuotaSummary answered HTTP 503", loginRevoked: true })!;
    expect(failed).toMatchObject({ status: "unavailable", windows: [], error: "retrieveUserQuotaSummary answered HTTP 503", loginRevoked: true });
    const merged = (await mergeGatewayLimits({ results: [] }, { configured: true, rows: [mapped, failed] }, {}, async () => [])) as { results: Array<{ identity: { name: string } }> };
    expect(merged.results.map((r) => r.identity.name)).toEqual(["a", "b"]);
  });

  test("ais limits reads Google One AI from the gateway and prints the windows, the holds and the credits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-gemini-limits-"));
    try {
      const secrets = join(dir, "secrets");
      writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=tok-SYNTHETIC_FIXTURE\n");
      const asked: string[] = [];
      const fake = (async (input: string | URL | Request) => {
        asked.push(String(input));
        return new Response(JSON.stringify({ limits: [{ provider: "gemini", identity: "a", poolMember: true, ...usageRow, holds: [{ kind: "rate", until: "2026-11-29T08:00:07.000Z", reason: "RESOURCE_EXHAUSTED" }] }, { provider: "gemini", identity: "b", poolMember: true, status: "unavailable", windows: [], error: "Google blocked this login (terms of service): sign in again after checking the Google account" }] }), { status: 200 });
      }) as unknown as typeof fetch;
      const rows = await fetchGeminiLimits(undefined, false, { fetch: fake, secretsPath: secrets });
      expect(asked).toEqual(["http://admin.test/limits?provider=gemini"]);
      expect(rows.map((r) => [r.identity.name, r.status])).toEqual([["a", "live"], ["b", "unavailable"], ["agent-pool", "unavailable"]]);
      const text = formatLimitsReport(rows, new Date(T0)).replace(/\x1b\[[0-9;]*m/g, "");
      expect(text).toContain("Google One AI");
      expect(text).toContain("Antigravity usage (5 hours)");
      expect(text).toContain("Antigravity weekly limit, Claude and GPT models");
      expect(text).toContain("resets");
      expect(text).toContain("held: Google rate limit (RESOURCE_EXHAUSTED), serves again");
      expect(text).toContain("Google One AI credits: 12 left");
      expect(text).toContain("Google blocked this login");
      // The derived agent-pool lists every member and names the one the gateway tries first.
      expect(text).toContain("agent-pool");
      expect(text).toContain("→ members: *a (active), b");
      const one = await fetchGeminiLimits("a", true, { fetch: fake, secretsPath: secrets });
      expect(asked.at(-1)).toBe("http://admin.test/limits?provider=gemini&identity=a");
      expect(one).toHaveLength(2);
      expect(one.map((r) => r.identity.name)).toEqual(["a", "b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ais limits: no gateway config is no row unless asked; a failed or empty read is an honest row, never a zero", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-gemini-limits-"));
    const saved = { url: process.env.AIS_GATEWAY_ADMIN_URL, token: process.env.AIS_GATEWAY_ADMIN_TOKEN };
    delete process.env.AIS_GATEWAY_ADMIN_URL;
    delete process.env.AIS_GATEWAY_ADMIN_TOKEN;
    try {
      const empty = join(dir, "empty");
      writeFileSync(empty, "");
      expect(await fetchGeminiLimits(undefined, false, { secretsPath: empty })).toEqual([]);
      const asked = await fetchGeminiLimits(undefined, true, { secretsPath: empty });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ toolName: "gemini", provider: "google", status: "unavailable", windows: [] });
      expect(asked[0]!.error).toContain("not configured");
      const secrets = join(dir, "secrets");
      writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=tok-SYNTHETIC_FIXTURE\n");
      const down = (async () => new Response("no", { status: 502 })) as unknown as typeof fetch;
      const failed = await fetchGeminiLimits(undefined, false, { fetch: down, secretsPath: secrets });
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ status: "unavailable", windows: [] });
      expect(failed[0]!.error).toContain("admin answered 502");
      const none = (async () => new Response(JSON.stringify({ limits: [] }), { status: 200 })) as unknown as typeof fetch;
      expect(await fetchGeminiLimits(undefined, false, { fetch: none, secretsPath: secrets })).toEqual([]);
      const named = await fetchGeminiLimits("zz", true, { fetch: none, secretsPath: secrets });
      expect(named[0]!.error).toContain('no Google One AI login named "zz"');
    } finally {
      if (saved.url !== undefined) process.env.AIS_GATEWAY_ADMIN_URL = saved.url;
      if (saved.token !== undefined) process.env.AIS_GATEWAY_ADMIN_TOKEN = saved.token;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the limits scan adds Google One AI as one gateway target, alone for --tool=gemini and never for another tool or a named identity", async () => {
    expect(geminiLimitTarget(undefined, {})?.toolName).toBe("gemini");
    expect(geminiLimitTarget(undefined, { tool: "gemini" })?.toolName).toBe("gemini");
    expect(geminiLimitTarget("a", { tool: "gemini" })?.identity.name).toBe("a");
    expect(geminiLimitTarget(undefined, { tool: "claude" })).toBeUndefined();
    expect(geminiLimitTarget("a", {})).toBeUndefined();
    expect(geminiLimitTarget(undefined, {}, false)).toBeUndefined();
    expect((await collectLimitTargets(undefined, { tool: "gemini" })).map((t) => t.toolName)).toEqual(["gemini"]);
    expect(await collectLimitTargets(undefined, {}, [])).toEqual([]);
  });

});

/* ------------------------------ the proxy: holds, backoff, credits, errors ------------------------------ */

interface Call {
  url: string;
  headers: Headers;
  body: string;
}

/** The envelope of a Code Assist call as the Antigravity CLI sends it. The project is the one the client keeps from its latest loadCodeAssist answer: any member's. */
const CACHED = "SYNTHETIC_FIXTURE-cached-project-0002";
const envelope = (model: string, body: string): string =>
  JSON.stringify({ project: CACHED, requestId: "agent/SYNTHETIC_FIXTURE-uuid-1/1764403200000/SYNTHETIC_FIXTURE-uuid-2/1", request: JSON.parse(body), model: `models/${model}`, userAgent: ANTIGRAVITY_CLIENT_USER_AGENT, requestType: "agent" });
const projectOf = (member: string): string => `SYNTHETIC_FIXTURE-project-${member}`;

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

/** A state whose live model list holds every model: the model bound is tested in gemini.test.ts. */
class OpenModelsState extends GeminiState {
  override async liveModels(): Promise<Set<string> | undefined> {
    return { has: () => true } as unknown as Set<string>;
  }
}

class Rig {
  clock = T0;
  calls: Call[] = [];
  logs: Array<Record<string, unknown>> = [];
  state: GeminiState = new OpenModelsState();
  blocked: string[] = [];
  token = "";
  gw!: ReturnType<typeof createGatewayApp>;
  ledger!: LedgerBuffer;
  store!: CapturingStore;
  readings = new Map<string, PoolUsage>();
  refreshed: string[] = [];

  async call(model = "gemini-synthetic-1", body = '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}', method = "generateContent", signal?: AbortSignal): Promise<Response> {
    const query = method === "streamGenerateContent" ? "?alt=sse" : "";
    const res = await this.gw.request(`http://gw.test/gem/v1internal:${method}${query}`, { method: "POST", body: envelope(model, body), signal, headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT } });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
  }
  who(): string[] {
    return this.calls.map((c) => /tok-(\w+)-/.exec(c.headers.get("authorization") ?? "")?.[1] ?? "?");
  }
  /** The ledger rows written so far. */
  async rows(): Promise<UsageRow[]> {
    await this.ledger.flush();
    return this.store.written;
  }
  /** The admin `GET /limits` rows for the members, read from the state of this rig. */
  async limits(): Promise<Array<Record<string, unknown>>> {
    const admin = createAdminApp({
      store: this.store,
      adminToken: ADMIN,
      now: () => new Date(this.clock),
      poolMembers: async (p) => (p === "gemini" ? ["a", "b"] : []),
      usageFor: async (_p, identity) => this.readings.get(identity),
      holdsFor: async (_p, identity) => this.state.holdRowsOf(identity, this.clock),
    });
    const res = await admin.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } });
    return ((await res.json()) as { limits: Array<Record<string, unknown>> }).limits;
  }
}

async function rig(answer: (call: Call, who: string) => Response | Promise<Response>, over: { members?: string[]; creds?: GatewayDeps["creds"]; readingFor?: (identity: string) => PoolUsage | undefined | Promise<PoolUsage | undefined>; rejections?: string[]; app?: Partial<GatewayApp>; sleep?: (r: Rig, ms: number, signal: AbortSignal) => Promise<void>; drainSignal?: AbortSignal; usageSource?: ReturnType<typeof createUsageSource>; holdShare?: GatewayDeps["holdShare"] } = {}): Promise<Rig> {
  const r = new Rig();
  const store = new CapturingStore();
  r.store = store;
  r.ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over.app };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: new Date(T0).toISOString() });
  r.token = t.token;
  const deps: GatewayDeps = {
    store,
    ledger: r.ledger,
    creds:
      over.creds ??
      ({
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) }),
        refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
        markBlocked: async (_p: string, identity: string) => { r.blocked.push(identity); },
        loggedOut: async (_p: string, identity: string) => r.blocked.includes(identity),
      } as unknown as GatewayDeps["creds"]),
    usageFor: over.usageSource?.get ?? (async (_p, identity) => r.readings.get(identity)),
    refreshUsage: async (_p, identity) => {
      r.refreshed.push(identity);
      if (over.usageSource) return over.usageSource.refreshNow("gemini", identity);
      const reading = await over.readingFor?.(identity);
      if (reading) r.readings.set(identity, reading);
    },
    poolMembers: async () => over.members ?? ["a", "b"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? init.body : init?.body ? dec.decode(init.body as Uint8Array) : "";
      const c: Call = { url, headers: new Headers(init?.headers), body };
      r.calls.push(c);
      return answer(c, /tok-(\w+)-/.exec(c.headers.get("authorization") ?? "")?.[1] ?? "?");
    }) as unknown as typeof fetch,
    now: () => new Date(r.clock),
    metrics: over.rejections ? { ...noopMetrics, rejection: (_app: string, reason: string) => { over.rejections!.push(reason); } } : noopMetrics,
    log: (line) => { try { r.logs.push(JSON.parse(line) as Record<string, unknown>); } catch { /* not a JSON line */ } },
    sleep: (ms, signal) => over.sleep?.(r, ms, signal) ?? Promise.resolve(),
    drainSignal: over.drainSignal,
    geminiState: r.state,
    ...(over.holdShare ? { holdShare: over.holdShare } : {}),
  };
  r.gw = createGatewayApp(deps);
  return r;
}
const ok = (text: string, extra: Record<string, unknown> = {}) => Response.json({ response: { candidates: [{ content: { role: "model", parts: [{ text }] } }], modelVersion: "gemini-synthetic-1" }, ...extra });
const answerBody = async (res: Response): Promise<string> => ((await res.json()) as { response: { candidates: Array<{ content: { parts: Array<{ text: string }> } }> } }).response.candidates[0]!.content.parts[0]!.text;
const projectSent = (c: Call): string => (JSON.parse(c.body) as { project: string }).project;
const limitBody = (code: number, status: string, details: unknown[]) => new Response(errBody(code, status, details), { status: code, headers: { "content-type": "application/json" } });
const requestLog = (r: Rig) => r.logs.filter((l) => l.event === "request");

describe("gemini limits: usage limits act like the other providers", () => {
  test("429 with RetryInfo is a short hold on that member: the pool rotates, then the member serves again", async () => {
    const r = await rig((_c, who) => (who === "a" ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("7s")]) : ok("from b")));
    const first = await r.call();
    expect(first.status).toBe(200);
    expect(await answerBody(first)).toBe("from b");
    expect(r.who()).toEqual(["a", "b"]);
    const hold = r.state.holdsOf("a", r.clock);
    expect(hold).toEqual([{ kind: "rate", until: T0 + 7000, reason: "RESOURCE_EXHAUSTED" }]);
    // During the hold a is not asked.
    expect(await answerBody(await r.call())).toBe("from b");
    expect(r.who()).toEqual(["a", "b", "b"]);
    // After the hold a is the first pick again.
    r.clock = T0 + 8000;
    await r.call();
    expect(r.who().slice(3)).toEqual(["a", "b"]);
  });

  test("429 without RetryInfo (a plain \"Resource has been exhausted\") is a short hold too, never a long one", async () => {
    const r = await rig((_c, who) => (who === "a" ? limitBody(429, "RESOURCE_EXHAUSTED", []) : ok("from b")));
    await r.call();
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "rate", until: T0 + 30_000, reason: "RESOURCE_EXHAUSTED" }]);
    r.clock = T0 + 29_000;
    await r.call();
    expect(r.who()).toEqual(["a", "b", "b"]);
    r.clock = T0 + 31_000;
    await r.call();
    expect(r.who().slice(3)).toEqual(["a", "b"]);
  });

  test("a long RetryInfo is cut to a minute", async () => {
    const r = await rig((_c, who) => (who === "a" ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("900s")]) : ok("from b")));
    await r.call();
    expect(r.state.holdsOf("a", r.clock)[0]!.until).toBe(T0 + 60_000);
  });

  test("Google's absolute quota reset takes precedence over its relative delay", () => {
    const reset = (metadata: Record<string, string>) => classifyGeminiError(429, new TextEncoder().encode(errBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", metadata)])), T0);
    expect(reset({ quotaResetTimeStamp: new Date(T0 + 90_000).toISOString(), quotaResetDelay: "2h" }))
      .toEqual({ kind: "quota", resetAtSec: T0 / 1000 + 90, resetSource: "quota_timestamp" });
    expect(reset({ quotaResetTimeStamp: "2027-02-30T00:00:00Z", quotaResetDelay: "10s" }))
      .toEqual({ kind: "quota", resetAtSec: T0 / 1000 + 10, resetSource: "quota_delay" });
    expect(reset({ quotaResetTimeStamp: new Date(T0 - 1000).toISOString() })).toEqual({ kind: "quota" });
  });

  test("the first eligible reset uses the latest applicable hold for each member", async () => {
    const timed = (delay: number) => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", {
      quotaResetTimeStamp: new Date(T0 + delay * 1000).toISOString(), quotaResetDelay: "2h",
    })]);
    let bRefuses = false;
    const r = await rig((c, who) => {
      if (who === "a") return timed(c.url.endsWith(":loadCodeAssist") ? 90 : 20);
      return bRefuses ? timed(50) : ok("b");
    });
    expect((await r.call()).status).toBe(200);
    expect((await r.gw.request("http://gw.test/gem/v1internal:loadCodeAssist", {
      method: "POST", body: "{}", headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT },
    })).status).toBe(200);
    bRefuses = true;
    const res = await r.call();
    expect(res.headers.get("retry-after")).toBe("50");
    expect(await res.text()).toContain(new Date(T0 + 50_000).toISOString());
    expect(r.who()).toEqual(["a", "b", "a", "b", "b"]);
    expect(r.state.holdRowsOf("b", r.clock)).toMatchObject([{
      family: "Gemini", providerReset: { at: new Date(T0 + 50_000).toISOString(), source: "quota_timestamp" },
    }]);
    r.clock += 51_000;
    bRefuses = false;
    expect(await answerBody(await r.call())).toBe("b");
    expect(r.who().at(-1)).toBe("b");
  });

  test("the earlier burst wins even when its member has higher utilisation", async () => {
    const r = await rig((_c, who) => {
      const refusal = limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("45s")]);
      if (who === "b") refusal.headers.set("retry-after", "5");
      return refusal;
    });
    for (const [name, utilization] of [["a", 3], ["b", 10]] as const) {
      r.readings.set(name, { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{
        label: "five-hour", utilization, model: "Gemini", resetsAt: new Date(T0 + 3600_000).toISOString(),
      }] });
    }
    const res = await r.call();
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.text()).toContain("Resets at");
    expect(r.who()).toEqual(["a", "b"]);
    expect(r.state.holdRowsOf("a", r.clock)).toMatchObject([{ providerRetry: { at: new Date(T0 + 45_000).toISOString(), source: "retry_info" } }]);
    expect(r.state.holdRowsOf("b", r.clock)).toMatchObject([{ providerRetry: { at: new Date(T0 + 5000).toISOString(), source: "retry_after" } }]);
  });

  // Owner rule, 2 Dec 2026: no custom "members held" error. The answer after a refusal in this request and the answer of a later
  // request both carry the standard text; a request that finds every member held answers with the standard rate limit text and the real end of the hold.
  test("every member burst-held: the standard rate limit answer with the hold's reset, never a custom held message", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("45s")]));
    const first = await r.call();
    expect(first.status).toBe(429);
    expect(r.who()).toEqual(["a", "b"]);
    const second = await r.call();
    expect(second.status).toBe(429);
    expect(r.who()).toEqual(["a", "b"]); // nothing went upstream
    const text = await second.text();
    expect(text).not.toContain("held");
    expect(text).not.toContain("retry shortly");
    expect(text).toMatch(/You've hit your rate limit \(AIS gateway: .*\)\. Resets at /);
    expect(text).toContain(new Date(T0 + 45_000).toISOString());
    expect(second.headers.get("x-ais-gateway-error")).not.toBe("pool_members_held");
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a burst member's later reserve window lets another member's quota reset win", async () => {
    const r = await rig((_c, who) => {
      if (who === "a") return limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("5s")]);
      r.readings.set("a", { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{
        label: "five-hour", utilization: 100, model: "Gemini", resetsAt: new Date(T0 + 90_000).toISOString(),
      }] });
      return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "50s" })]);
    });
    const res = await r.call();
    expect(res.headers.get("retry-after")).toBe("50");
    expect(await res.text()).toContain(new Date(T0 + 50_000).toISOString());
    expect(r.who()).toEqual(["a", "b"]);
  });

  test("a reserve window without a reset cannot borrow the member's quota hold deadline", async () => {
    const r = await rig((_c, who) => {
      if (who === "b") r.readings.set("a", {
        status: "live", capturedAt: new Date(T0).toISOString(),
        windows: [{ label: "five-hour", utilization: 85, model: "Gemini" }],
      });
      return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: who === "a" ? "20s" : "50s" })]);
    }, { app: { reservePercent: 80 } });
    const res = await r.call();
    expect(r.who()).toEqual(["a", "b"]);
    expect(res.headers.get("retry-after")).toBe("50");
    expect(await res.text()).toContain(new Date(T0 + 50_000).toISOString());
  });

  test("a hard quota probe waits for the original provider Retry-After", async () => {
    let refused = true;
    const r = await rig(() => {
      if (!refused) return ok("recovered");
      const res = limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
      res.headers.set("retry-after", "600");
      return res;
    }, { members: ["a"] });
    expect((await r.call()).status).toBe(429);
    refused = false;
    r.clock = T0 + 301_000;
    expect((await r.call()).status).toBe(429);
    expect(r.who()).toEqual(["a"]);
    expect(r.logs.some((row) => row.event === "quota_probe")).toBe(false);
    expect(r.state.holdRowsOf("a", r.clock)).toMatchObject([{
      providerObservedAt: new Date(T0).toISOString(),
      providerReset: { at: new Date(T0 + 3600_000).toISOString(), source: "quota_delay" },
      providerRetry: { at: new Date(T0 + 600_000).toISOString(), source: "retry_after" },
    }]);
    r.clock = T0 + 600_000;
    expect(await answerBody(await r.call())).toBe("recovered");
    expect(r.who()).toEqual(["a", "a"]);
  });

  test("a claimed hard quota probe rechecks an account Retry-After before its send", async () => {
    const accountSent = Promise.withResolvers<void>();
    const accountAnswer = Promise.withResolvers<Response>();
    const probeGettingCredential = Promise.withResolvers<void>();
    const provideCredential = Promise.withResolvers<void>();
    let credentialReads = 0;
    const r = await rig((c) => {
      if (c.url.endsWith(":loadCodeAssist")) {
        accountSent.resolve();
        return accountAnswer.promise;
      }
      if (r.clock === T0) return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
      return ok("recovered");
    }, {
      members: ["a"],
      creds: {
        get: async () => {
          if (++credentialReads === 3) {
            probeGettingCredential.resolve();
            await provideCredential.promise;
          }
          return { identity: "a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: projectOf("a") };
        },
        loggedOut: async () => false,
      } as unknown as GatewayDeps["creds"],
    });
    const account = r.gw.request("http://gw.test/gem/v1internal:loadCodeAssist", {
      method: "POST", body: "{}", headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT },
    });
    await accountSent.promise;
    expect((await r.call()).status).toBe(429);
    r.clock = T0 + 301_000;
    const probe = r.call();
    await probeGettingCredential.promise;
    expect(r.logs.some((row) => row.event === "quota_probe")).toBe(true);
    const retry = limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "30s" })]);
    retry.headers.set("retry-after", "600");
    accountAnswer.resolve(retry);
    try {
      expect((await account).status).toBe(429);
    } finally {
      provideCredential.resolve();
    }
    expect((await probe).status).toBe(429);
    expect(r.who()).toEqual(["a", "a"]);
    expect(r.state.holdRowsOf("a", r.clock)).toMatchObject([
      { family: "Gemini", providerReset: { at: new Date(T0 + 3600_000).toISOString(), source: "quota_delay" } },
      {
        providerObservedAt: new Date(T0 + 301_000).toISOString(),
        providerReset: { at: new Date(T0 + 331_000).toISOString(), source: "quota_delay" },
        providerRetry: { at: new Date(T0 + 901_000).toISOString(), source: "retry_after" },
      },
    ]);
    r.clock = T0 + 901_000;
    expect(await answerBody(await r.call())).toBe("recovered");
  });

  test("an unknown provider reset never borrows a stale quota date or the local probe time", async () => {
    let refused = true;
    const r = await rig(() => refused ? limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED")]) : ok("recovered"), { members: ["a"] });
    r.readings.set("a", { status: "rate-limited", stale: true, capturedAt: new Date(T0 - 60_000).toISOString(), windows: [{
      label: "five-hour", utilization: 100, model: "Gemini", resetsAt: new Date(T0 + 3600_000).toISOString(),
    }] });
    const res = await r.call();
    expect(res.status).toBe(429);
    expect(res.headers.has("retry-after")).toBe(false);
    // agy retries a bare 429 for minutes and prints no limit text. The ErrorInfo makes it stop at once and report a quota limit.
    const body = JSON.parse(await res.text()) as { error: { message: string; status: string; details: unknown[] } };
    expect(body.error.message).toStartWith("You've hit your usage limit (AIS gateway: ");
    expect(body.error.message).toContain("reset time is unknown");
    expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(body.error.details).toEqual([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", domain: "cloudcode-pa.googleapis.com", metadata: {} }]);
    expect(r.state.holdRowsOf("a", r.clock)[0]).not.toHaveProperty("providerReset");
    r.clock += 301_000;
    refused = false;
    expect(await answerBody(await r.call())).toBe("recovered");
  });

  test("an unknown quota reset keeps a provider retry hint without naming a reset", async () => {
    const r = await rig(() => {
      const res = limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED")]);
      res.headers.set("retry-after", "19");
      return res;
    }, { members: ["a"] });
    const res = await r.call();
    expect(res.headers.get("retry-after")).toBe("19");
    expect(await res.text()).toContain("reset time is unknown");
  });

  test("an admin refresh on another replica reconciles a local family hold", async () => {
    let now = T0;
    let servingReads = 0;
    let adminReads = 0;
    const shared = new MemoryUsageReadings(() => now);
    const room = (at: number): PoolUsage => ({
      status: "live", capturedAt: new Date(at).toISOString(),
      windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
    });
    const serving = createUsageSource({
      shared, now: () => now, log: () => {},
      fetchUsage: async () => { servingReads++; return room(T0 - 1000); },
    });
    const operator = createUsageSource({
      shared, now: () => now, log: () => {},
      fetchUsage: async () => { adminReads++; return room(now); },
    });
    await serving.prefill("gemini", "a");
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [
      INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" }),
    ]), { members: ["a"], usageSource: serving });
    expect((await r.call("gemini-flash-lite")).headers.get("retry-after")).toBe("300");
    const admin = createAdminApp({
      store: r.store, adminToken: ADMIN, now: () => new Date(now),
      poolMembers: async (provider) => provider === "gemini" ? ["a"] : [],
      usageFor: operator.get, refreshUsageFor: operator.refreshManual,
    });
    now = T0 + 10_000;
    r.clock = now;
    const fresh = await admin.request("http://admin.test/limits?provider=gemini&fresh=1", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(fresh.status).toBe(200);
    const soft = await r.call("gemini-4-neon");
    expect(soft.headers.get("retry-after")).toBe("50");
    expect(await soft.text()).toMatch(/^.*You've hit your rate limit .*Resets at .*$/);
    expect(r.who()).toEqual(["a"]);
    expect(servingReads).toBe(2);
    expect(adminReads).toBe(1);
  });

  test("a later shared quota reading reconciles a previous hold without another forced check", async () => {
    let refused = true;
    const r = await rig(() => {
      if (!refused) return ok("recovered");
      const res = limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
      res.headers.set("retry-after", "17");
      return res;
    }, { members: ["a"] });
    expect((await r.call("gemini-flash-lite")).headers.get("retry-after")).toBe("300");
    const room = (at: number, model = "Gemini", utilization = 10): PoolUsage => ({
      status: "live", capturedAt: new Date(at).toISOString(), windows: [{ label: "five-hour", utilization, model }],
    });
    const rejectedReadings: PoolUsage[] = [
      room(T0 - 1), { ...room(T0 + 1000), stale: true, error: "quota read failed" },
      { ...room(T0 + 2000), status: "unavailable" }, room(T0 + 3000, "Third-party"), {
        ...room(T0 + 4000),
        windows: [{ label: "five-hour", utilization: 100, model: "Gemini", resetsAt: new Date(T0 + 3600_000).toISOString() }],
      },
    ];
    for (const reading of rejectedReadings) {
      r.clock = T0 + 10_000;
      r.readings.set("a", reading);
      expect((await r.call("gemini-4-neon")).headers.get("retry-after")).toBe("300");
    }
    expect(r.who()).toEqual(["a"]);
    r.clock = T0 + 12_000;
    r.readings.set("a", room(r.clock));
    const soft = await r.call("gemini-4-neon");
    expect(soft.headers.get("retry-after")).toBe("48");
    expect(await soft.text()).toMatch(/^.*You've hit your rate limit .*Resets at .*$/);
    expect(r.who()).toEqual(["a"]);
    expect(r.state.holdRowsOf("a", r.clock)).toMatchObject([{
      kind: "rate", reason: "false_429", providerRetry: { at: new Date(T0 + 17_000).toISOString(), source: "retry_after" },
    }]);
    expect(r.state.holdRowsOf("a", r.clock)[0]).not.toHaveProperty("providerReset");
    r.clock = T0 + 61_000;
    refused = false;
    expect(await answerBody(await r.call("gemini-4-neon"))).toBe("recovered");
    expect(r.refreshed).toEqual(["a"]);
  });

  test("shared headroom after the cooldown permits one probe before recovery", async () => {
    const probing = Promise.withResolvers<void>();
    const upstream = Promise.withResolvers<Response>();
    let attempts = 0;
    const r = await rig(() => {
      attempts++;
      if (attempts === 1) return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
      if (attempts === 2) {
        probing.resolve();
        return upstream.promise;
      }
      return ok("follower");
    }, { members: ["a"] });
    expect((await r.call("gemini-flash-lite")).status).toBe(429);
    const generation = r.state.quotaGeneration("a", "Gemini")!;
    r.clock = T0 + 61_000;
    r.readings.set("a", {
      status: "live", capturedAt: new Date(r.clock).toISOString(),
      windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
    });
    const leader = r.call("gemini-4-neon");
    await probing.promise;
    const follower = r.call("gemini-flash-lite");
    try {
      await Bun.sleep(0);
      expect(r.who()).toEqual(["a", "a"]);
      expect(r.state.quotaRecoveredSince("a", "Gemini", generation)).toBe(false);
    } finally {
      upstream.resolve(ok("probe"));
      await Promise.all([leader, follower]);
    }
    expect(await answerBody(await leader)).toBe("probe");
    expect(await answerBody(await follower)).toBe("follower");
    expect(r.state.quotaRecoveredSince("a", "Gemini", generation)).toBe(true);
    expect(r.who()).toEqual(["a", "a", "a"]);
  });

  test("a rate-limited family trial retries after RetryInfo and releases its follower", async () => {
    const started = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<Response>();
    const bothSleeping = Promise.withResolvers<void>();
    const retryStarted = Promise.withResolvers<void>();
    const retryAnswer = Promise.withResolvers<Response>();
    const timers: Array<{ delay: number; wake: () => void }> = [];
    const attempts: number[] = [];
    const client = new AbortController();
    const r = await rig((call) => {
      attempts.push(r.clock);
      const { model } = JSON.parse(call.body) as { model: string };
      switch (attempts.length) {
        case 1: return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
        case 2:
          started.resolve();
          return refused.promise;
        case 3:
          retryStarted.resolve();
          return retryAnswer.promise;
        case 4: return ok(model);
        default: throw new Error("unexpected upstream attempt");
      }
    }, {
      members: ["a"],
      sleep: async (_r, delay) => {
        const timer = Promise.withResolvers<void>();
        timers.push({ delay, wake: timer.resolve });
        if (timers.length === 2) bothSleeping.resolve();
        await timer.promise;
      },
    });
    expect((await r.call("gemini-flash-lite")).headers.get("retry-after")).toBe("300");
    const generation = r.state.quotaGeneration("a", "Gemini")!;
    r.clock = T0 + 61_000;
    r.readings.set("a", {
      status: "live", capturedAt: new Date(r.clock).toISOString(),
      windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
    });
    const owner = r.call("gemini-4-neon", undefined, undefined, client.signal);
    await started.promise;
    const follower = r.call("gemini-flash-lite", undefined, undefined, client.signal);
    const deadline = AbortSignal.timeout(1_000);
    const timeout = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(new Error("recovery trial did not progress")), { once: true });
    });
    try {
      await Bun.sleep(0);
      expect(attempts).toEqual([T0, T0 + 61_000]);
      expect(timers).toHaveLength(0);
      refused.resolve(limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("1s")]));
      await Promise.race([bothSleeping.promise, timeout]);
      expect(timers.map(({ delay }) => delay)).toEqual([1000, 1000]);
      expect(attempts).toEqual([T0, T0 + 61_000]);
      expect(r.state.holdRowsOf("a", r.clock)).toContainEqual(expect.objectContaining({
        kind: "rate", reason: "RESOURCE_EXHAUSTED", providerRetry: { at: new Date(T0 + 62_000).toISOString(), source: "retry_info" },
      }));
      expect(r.state.quotaRecoveredSince("a", "Gemini", generation)).toBe(false);

      r.clock = T0 + 62_000;
      for (const timer of timers) timer.wake();
      await Promise.race([retryStarted.promise, timeout]);
      await Bun.sleep(0);
      expect(attempts).toEqual([T0, T0 + 61_000, T0 + 62_000]);
      const { model } = JSON.parse(r.calls[2]!.body) as { model: string };
      retryAnswer.resolve(ok(model));

      const responses = await Promise.race([Promise.all([owner, follower]), timeout]);
      expect(await Promise.all(responses.map(answerBody))).toEqual(["models/gemini-4-neon", "models/gemini-flash-lite"]);
      expect(attempts).toEqual([T0, T0 + 61_000, T0 + 62_000, T0 + 62_000]);
      expect(r.state.quotaRecoveredSince("a", "Gemini", generation)).toBe(true);
      expect(r.state.holdsOf("a", r.clock)).toEqual([]);
      expect(r.refreshed).toEqual(["a"]);
    } finally {
      client.abort();
      refused.resolve(ok("cleanup"));
      retryAnswer.resolve(ok("cleanup"));
      for (const timer of timers) timer.wake();
      await Promise.all([owner, follower]);
    }
  });

  test.each([
    { trialDelay: "300s", olderDelay: "1s", trialWins: true, retryMs: 300_000 },
    { trialDelay: "2s", olderDelay: "5s", trialWins: false, retryMs: 5_000 },
  ])("overlapping Gemini rate refusals retain the later deadline ($trialDelay, $olderDelay)", async ({ trialDelay, olderDelay, trialWins, retryMs }) => {
    const olderSent = Promise.withResolvers<void>();
    const trialSent = Promise.withResolvers<void>();
    const olderRefusal = Promise.withResolvers<Response>();
    const trialRefusal = Promise.withResolvers<Response>();
    const trialAndFollowerWaiting = Promise.withResolvers<void>();
    const olderWaiting = Promise.withResolvers<void>();
    const client = new AbortController();
    const waits: number[] = [];
    let attempts = 0;
    const r = await rig(() => {
      switch (++attempts) {
        case 1:
          olderSent.resolve();
          return olderRefusal.promise;
        case 2: return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
        case 3:
          trialSent.resolve();
          return trialRefusal.promise;
        default: throw new Error("unexpected upstream attempt");
      }
    }, {
      members: ["a"],
      sleep: async (_r, delay, signal) => {
        waits.push(delay);
        if (waits.length === 2) trialAndFollowerWaiting.resolve();
        if (waits.length === 3) olderWaiting.resolve();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    const pending = [r.call("gemini-flash-lite", undefined, undefined, client.signal)];
    try {
      await olderSent.promise;
      expect((await r.call()).status).toBe(429);
      r.clock = T0 + 61_000;
      r.readings.set("a", {
        status: "live", capturedAt: new Date(r.clock).toISOString(),
        windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
      });
      pending.push(r.call("gemini-4-neon", undefined, undefined, client.signal));
      await trialSent.promise;
      pending.push(r.call("gemini-flash-lite", undefined, undefined, client.signal));
      const trialAt = r.clock;
      trialRefusal.resolve(limitBody(429, "RESOURCE_EXHAUSTED", [RETRY(trialDelay)]));
      await trialAndFollowerWaiting.promise;
      r.clock += 500;
      olderRefusal.resolve(limitBody(429, "RESOURCE_EXHAUSTED", [RETRY(olderDelay)]));
      await olderWaiting.promise;

      const observedAt = trialWins ? trialAt : r.clock;
      const until = new Date(observedAt + retryMs).toISOString();
      expect(r.state.holdRowsOf("a", r.clock)).toContainEqual({
        kind: "rate", reason: "RESOURCE_EXHAUSTED", until,
        providerObservedAt: new Date(observedAt).toISOString(), providerRetry: { at: until, source: "retry_info" },
      });
      if (trialWins) expect(waits[2]).toBeGreaterThan(1_000);
      else expect(waits[2]).toBe(retryMs);
      expect(attempts).toBe(3);
    } finally {
      client.abort();
      olderRefusal.resolve(ok("cleanup"));
      trialRefusal.resolve(ok("cleanup"));
      await Promise.all(pending);
    }
  });

  test("repeated rate-limited family trials stop within the retry budget", async () => {
    const attempts: number[] = [];
    const waits: number[] = [];
    const r = await rig(() => {
      attempts.push(r.clock);
      return attempts.length === 1
        ? limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })])
        : limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("1s")]);
    }, {
      members: ["a"],
      sleep: async (r, delay) => { waits.push(delay); r.clock += delay; },
    });
    expect((await r.call()).status).toBe(429);
    const generation = r.state.quotaGeneration("a", "Gemini")!;
    r.clock = T0 + 61_000;
    r.readings.set("a", {
      status: "live", capturedAt: new Date(r.clock).toISOString(),
      windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
    });
    expect((await r.call()).status).toBe(429);
    expect(waits).toEqual([1000, 1000, 1000]);
    expect(attempts).toEqual([T0, T0 + 61_000, T0 + 62_000, T0 + 63_000, T0 + 64_000]);
    expect(r.state.quotaRecoveredSince("a", "Gemini", generation)).toBe(false);
  });

  test("429 QUOTA_EXHAUSTED holds the member until Google's reset; the pool rotates in the meantime", async () => {
    const quota = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
    const r = await rig((_c, who) => (who === "a" ? quota() : ok("from b")));
    const first = await r.call();
    expect(await answerBody(first)).toBe("from b");
    // The second member got the same request with its own token and its own project.
    expect(r.who()).toEqual(["a", "b"]);
    expect(r.calls.map(projectSent)).toEqual([projectOf("a"), projectOf("b")]);
    expect(r.calls[0]!.headers.get("user-agent")).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 3_600_000, reason: "QUOTA_EXHAUSTED", family: "Gemini" }]);
    // The ledger holds the refused call of a and the served call of b.
    const rows = await r.rows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ identity: "a", model: "gemini-synthetic-1", status: "upstream_error", httpStatus: 429, inputTokens: 0, outputTokens: 0 });
    expect(rows[1]).toMatchObject({ identity: "b", model: "gemini-synthetic-1", status: "ok", httpStatus: 200 });
    // GET /limits shows the hold on a with its reset, and none on b.
    const limits = await r.limits();
    expect(limits.find((l) => l.identity === "a")?.holds).toEqual([{
      kind: "quota", until: new Date(T0 + 3_600_000).toISOString(), reason: "QUOTA_EXHAUSTED", family: "Gemini",
      providerObservedAt: new Date(T0).toISOString(),
      providerReset: { at: new Date(T0 + 3_600_000).toISOString(), source: "quota_delay" },
    }]);
    expect(limits.find((l) => l.identity === "b")?.holds ?? []).toEqual([]);
    r.clock = T0 + 30 * 60_000;
    await r.call();
    expect(r.who()).toEqual(["a", "b", "b"]);
    r.clock = T0 + 3_601_000;
    await r.call();
    // The hold is over: a is the first pick again (and is refused again, so it is held anew until the new reset).
    expect(r.who().slice(3)).toEqual(["a", "b"]);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 3_601_000 + 3_600_000, reason: "QUOTA_EXHAUSTED", family: "Gemini" }]);
  });

  test("every member refused for quota: the client gets one honest Gemini-shaped 429 with the reset, and no member is asked again", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]));
    const res = await r.call();
    expect(res.status).toBe(429);
    expect(res.headers.get("x-ais-gateway-error")).toBe("provider_limit");
    expect(res.headers.get("retry-after")).toBe("300");
    const body = (await res.json()) as { error: { code: number; status: string; message: string } };
    expect(body.error.code).toBe(429);
    expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(body.error.message).toContain("AIS gateway");
    expect(body.error.message).toContain("Resets at 2026-11-29T09:00:00.000Z");
    expect(r.who()).toEqual(["a", "b"]);
    // Every member is held: the next call gets the same answer and Google hears nothing.
    const again = await r.call();
    expect(again.status).toBe(429);
    expect(again.headers.get("x-ais-gateway-error")).toBe("provider_limit");
    expect(again.headers.get("retry-after")).toBe("300");
    expect(r.who()).toEqual(["a", "b"]);
    const rows = await r.rows();
    expect(rows.at(-1)).toMatchObject({ status: "rejected", httpStatus: 429 });
    expect(JSON.stringify(rows)).not.toContain("inputTokens\":[1-9]");
  });

  test("a method that runs no model gets the same pool behaviour: a 429 on loadCodeAssist holds the member and the next member serves; no token row", async () => {
    const r = await rig((c) => (c.url.endsWith(":loadCodeAssist")
      ? (/tok-(\w+)-/.exec(c.headers.get("authorization") ?? "")?.[1] === "a" ? limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]) : Response.json({ currentTier: { id: "free-tier" }, project: "SYNTHETIC_FIXTURE-answer-project" }))
      : Response.json({ models: { "zz-model-a": { displayName: "A" } } })));
    const load = async (): Promise<Response> => {
      const res = await r.gw.request("http://gw.test/gem/v1internal:loadCodeAssist", { method: "POST", body: '{"metadata":{"ideType":"ANTIGRAVITY"}}', headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT } });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    };
    const first = await load();
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(JSON.stringify({ currentTier: { id: "free-tier" }, project: "SYNTHETIC_FIXTURE-answer-project" }));
    expect(r.calls.map((c) => c.url)).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"]);
    expect(r.calls.map((c) => c.body)).toEqual(['{"metadata":{"ideType":"ANTIGRAVITY"}}', '{"metadata":{"ideType":"ANTIGRAVITY"}}']);
    expect(r.who()).toEqual(["a", "b"]);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 3_600_000, reason: "QUOTA_EXHAUSTED" }]);
    const rows = await r.rows();
    // A method that runs no model is meta (owner rule, 5 Dec 2026): the pool behaviour is the same, but it writes no ledger row.
    expect(rows).toHaveLength(0);
    // fetchAvailableModels carries the project of the serving member.
    const models = await r.gw.request("http://gw.test/gem/v1internal:fetchAvailableModels", { method: "POST", body: `{"project":"${CACHED}"}`, headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT } });
    expect(models.status).toBe(200);
    expect(await models.text()).toBe(JSON.stringify({ models: { "zz-model-a": { displayName: "A" } } }));
    expect(r.calls.at(-1)!.body).toBe(`{"project":"${projectOf("b")}"}`);
    // One request, one request line: the refused call of a is in the gemini_refusal line.
    expect(requestLog(r).map((l) => [l.method, l.status])).toEqual([["loadCodeAssist", "ok"], ["fetchAvailableModels", "ok"]]);
    expect(r.logs.find((l) => l.event === "gemini_refusal")).toMatchObject({ method: "loadCodeAssist", kind: "quota" });
    expect(JSON.stringify(r.logs)).not.toContain("SYNTHETIC_FIXTURE-project");
  });

  test("every member briefly rate limited: the client is told to retry shortly, in Gemini's shape", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("5s")]), { members: ["a"] });
    const res = await r.call();
    // A single member: the answer is the member's own 429 with its RetryInfo, or the gateway's short-hold answer; both are honest and shaped.
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { status: string } };
    expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
  });

  test("503 MODEL_CAPACITY_EXHAUSTED <= 30s waits and retries upstream; succeeds without emitting 503", async () => {
    const waits: number[] = [];
    let attemptCount = 0;
    const r = await rig(
      () => (++attemptCount === 1 ? limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("20s")]) : ok("recovered")),
      { sleep: async (rigRef, ms) => { waits.push(ms); rigRef.clock += ms; } },
    );
    const first = await r.call("gemini-busy");
    expect(first.status).toBe(200);
    expect(await answerBody(first)).toBe("recovered");
    expect(waits).toEqual([20_000]);
    // Pool tried the other eligible member on retry.
    expect(r.who()).toEqual(["a", "b"]);
  });

  test("503 MODEL_CAPACITY_EXHAUSTED <= 30s passes Google's 503 through when the retry still fails, and a later call inside the backoff waits and succeeds", async () => {
    const waits: number[] = [];
    let attemptCount = 0;
    const r = await rig(
      () => (++attemptCount <= 2 ? limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("20s")]) : ok("after backoff")),
      { sleep: async (_rigRef, ms) => { waits.push(ms); } },
    );
    const first = await r.call("gemini-busy");
    expect(first.status).toBe(503);
    expect(first.headers.get("retry-after")).toBeNull();
    expect(first.headers.get("x-ais-gateway-error")).toBeNull();
    expect(r.who()).toEqual(["a", "b"]);
    expect(waits).toEqual([20_000]);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "model_capacity", until: T0 + 20_000, reason: "MODEL_CAPACITY_EXHAUSTED", model: "gemini-busy" }]);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 503, reason: "model_capacity" });
    // Another call inside the <= 30s backoff waits out the remaining delay and continues upstream.
    r.clock = T0 + 5_000;
    const again = await r.call("gemini-busy");
    expect(again.status).toBe(200);
    expect(await answerBody(again)).toBe("after backoff");
    expect(waits).toEqual([20_000, 15_000]);
    // Another model is not affected and does not wait.
    await r.call("gemini-other");
    expect(waits).toEqual([20_000, 15_000]);
  });

  test("client abort during a <= 30s model capacity wait cancels promptly", async () => {
    const ac = new AbortController();
    let sleepStarted: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => { sleepStarted = resolve; });
    let aborted = false;
    const r = await rig(() => ok("unreachable"), {
      sleep: (_rigRef, _ms, signal) =>
        new Promise<void>((resolve) => {
          sleepStarted?.();
          if (signal.aborted) {
            aborted = true;
            return resolve();
          }
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          }, { once: true });
        }),
    });
    r.state.setModelBackoff("gemini-busy", T0 + 15_000, "MODEL_CAPACITY_EXHAUSTED");
    const pending = r.gw.fetch(
      new Request("http://gw/gem/v1internal:generateContent", {
        method: "POST",
        headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-busy", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } }),
        signal: ac.signal,
      }),
    );
    await waiting;
    ac.abort();
    const res = await pending;
    expect(aborted).toBe(true);
    expect(res.status).toBe(499);
    expect(r.calls).toHaveLength(0);
  });

  test("503 MODEL_CAPACITY_EXHAUSTED > 30s tries the next eligible pool member, then returns 429 with retry-after and RetryInfo when none is left", async () => {
    const waits: number[] = [];
    // When member b is healthy, failing over from member a's > 30s 503 succeeds on b without waiting.
    const failoverRig = await rig(
      (_c, who) => (who === "a" ? limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("60s")]) : ok("from b")),
      { sleep: async (_rigRef, ms) => { waits.push(ms); } },
    );
    const failoverRes = await failoverRig.call("gemini-busy");
    expect(failoverRes.status).toBe(200);
    expect(await answerBody(failoverRes)).toBe("from b");
    expect(failoverRig.who()).toEqual(["a", "b"]);
    expect(waits).toEqual([]);
    // Subsequent call during the > 30s backoff goes straight to unheld member b.
    const nextRes = await failoverRig.call("gemini-busy");
    expect(nextRes.status).toBe(200);
    expect(failoverRig.who()).toEqual(["a", "b", "b"]);

    // When every pool member returns > 30s 503, the gateway returns 429 with retry-after and RetryInfo for until.
    const rejections: string[] = [];
    const exhaustedRig = await rig(
      () => limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("60s")]),
      { rejections, sleep: async (_rigRef, ms) => { waits.push(ms); } },
    );
    const limited = await exhaustedRig.call("gemini-busy");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(limited.headers.get("x-ais-gateway-error")).toBe("provider_limit");
    const limitedBody = (await limited.json()) as { error: { code: number; status: string; message: string; details?: Array<Record<string, unknown>> } };
    expect(limitedBody.error.code).toBe(429);
    expect(limitedBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(limitedBody.error.message).toContain(`Resets at ${new Date(T0 + 60_000).toISOString()}.`);
    expect(limitedBody.error.details).toEqual([{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "60s" }]);
    expect(exhaustedRig.who()).toEqual(["a", "b"]);
    expect(waits).toEqual([]);
    expect(rejections).toEqual(["model_capacity"]);

    // A later call while all members are still held returns 429 immediately without hitting upstream.
    const cached = await exhaustedRig.call("gemini-busy");
    expect(cached.status).toBe(429);
    expect(cached.headers.get("retry-after")).toBe("60");
    expect(exhaustedRig.calls).toHaveLength(2);
    expect(rejections).toEqual(["model_capacity", "model_capacity"]);

    // A pinned single-identity app also returns 429 with retry-after and RetryInfo on > 30s 503.
    const pinnedRig = await rig(
      () => limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("45s")]),
      { app: { target: { kind: "pin", identity: "a" } } },
    );
    const pinnedRes = await pinnedRig.call("gemini-busy");
    expect(pinnedRes.status).toBe(429);
    expect(pinnedRes.headers.get("retry-after")).toBe("45");
    const pinnedBody = (await pinnedRes.json()) as { error: { message: string; details?: Array<Record<string, unknown>> } };
    expect(pinnedBody.error.message).toContain(`Resets at ${new Date(T0 + 45_000).toISOString()}.`);
    expect(pinnedBody.error.details).toEqual([{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" }]);
    expect(pinnedRig.calls).toHaveLength(1);
  });

  test("a 503 that is not a capacity refusal sets no backoff", async () => {
    const r = await rig(() => limitBody(503, "UNAVAILABLE", []));
    await r.call("gemini-x");
    await r.call("gemini-x");
    expect(r.calls).toHaveLength(2);
    expect(r.state.modelBackoffs(T0)).toEqual([]);
  });

  test("a false 429 keeps serving from the other member while it has room", async () => {
    const quota = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
    const room: PoolUsage = { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }, { label: "seven-day", utilization: 20, model: "Gemini" }] };
    const r = await rig((_c, who) => (who === "a" ? quota() : ok("from b")), { readingFor: () => room });
    expect(await answerBody(await r.call())).toBe("from b");
    await Bun.sleep(20);
    expect(r.refreshed).toContain("a");
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "rate", until: T0 + 60_000, reason: "false_429", family: "Gemini" }]);
    r.clock = T0 + 61_000;
    await r.call();
    expect(r.who().slice(2)).toEqual(["b"]);
  });

  test("a true quota refusal (the summary agrees the Gemini window is full) stays a long hold", async () => {
    const quota = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
    const full: PoolUsage = { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 100, resetsAt: new Date(T0 + 3_600_000).toISOString(), model: "Gemini" }] };
    const r = await rig((_c, who) => (who === "a" ? quota() : ok("from b")), { readingFor: () => full });
    await r.call();
    await Bun.sleep(20);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 3_600_000, reason: "QUOTA_EXHAUSTED", family: "Gemini" }]);
    r.clock = T0 + 120_000;
    await r.call();
    expect(r.who()).toEqual(["a", "b", "b"]);
  });

  test("a single Gemini member retries its request after fresh quota confirms a soft refusal", async () => {
    const readingStarted = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<PoolUsage>();
    const waits: number[] = [];
    let attempts = 0;
    const r = await rig(() => (++attempts === 1 ? limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "86400s" })]) : ok("recovered")), {
      members: ["a"],
      readingFor: () => { readingStarted.resolve(); return reading.promise; },
      sleep: async (r, ms) => {
        waits.push(ms);
        r.clock += ms;
        // The production cache expires the confirmed sample after 45 seconds.
        r.readings.set("a", { ...(await reading.promise), stale: true });
      },
    });
    const call = r.call("gemini-4-neon");
    await readingStarted.promise;
    expect(r.who()).toEqual(["a"]);
    reading.resolve({ status: "live", capturedAt: new Date(r.clock).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] });
    expect((await call).status).toBe(200);
    expect(waits).toEqual([60_000]);
    expect(r.who()).toEqual(["a", "a"]);
    expect(r.calls[1]!.body).toBe(r.calls[0]!.body);
  });

  test.each([false, true])("Flash and Neon share one probe when Neon finishes before Flash wakes = %s", async (neonFirst) => {
    const readingStarted = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<PoolUsage>();
    const bothSleeping = Promise.withResolvers<void>();
    const resumeFlash = Promise.withResolvers<void>();
    const resumeNeon = Promise.withResolvers<void>();
    const flashSleeping = Promise.withResolvers<void>();
    const probing = Promise.withResolvers<void>();
    const answerProbe = Promise.withResolvers<Response>();
    let attempts = 0;
    const sleeps: number[] = [];
    const r = await rig(() => {
      attempts++;
      if (attempts === 1) return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
      if (attempts === 2) {
        probing.resolve();
        return answerProbe.promise;
      }
      return ok("follower");
    }, {
      members: ["a"],
      readingFor: () => { readingStarted.resolve(); return reading.promise; },
      sleep: async (_r, ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1 && neonFirst) {
          flashSleeping.resolve();
          await resumeFlash.promise;
          return;
        }
        if (sleeps.length === 2) bothSleeping.resolve();
        await resumeNeon.promise;
      },
    });
    const flash = r.call("gemini-flash-lite");
    await readingStarted.promise;
    r.clock += 3000;
    const neonWhileReading = neonFirst ? undefined : r.call("gemini-4-neon");
    reading.resolve({ status: "live", capturedAt: new Date(r.clock).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] });
    if (neonFirst) await flashSleeping.promise;
    const neon = neonWhileReading ?? r.call("gemini-4-neon");
    await bothSleeping.promise;
    expect(r.refreshed).toEqual(["a"]);
    expect(r.who()).toEqual(["a"]);
    expect(sleeps).toEqual([60_000, 60_000]);
    r.clock += 60_000;
    resumeNeon.resolve();
    await probing.promise;
    await Bun.sleep(0);
    expect(r.who()).toEqual(["a", "a"]);
    answerProbe.resolve(ok("probe"));
    if (neonFirst) {
      expect((await neon).status).toBe(200);
      resumeFlash.resolve();
    }
    expect((await Promise.all([flash, neon])).map((res) => res.status)).toEqual([200, 200]);
    expect(r.who()).toEqual(["a", "a", "a"]);
  });

  test.each(["read_failed", "rate_429", "cred_error"] as const)("a failed Gemini trial (%s) wakes followers immediately and failover to b keeps a's hold", async (failure) => {
    const seedSleeping = Promise.withResolvers<void>();
    const releaseSeed = Promise.withResolvers<void>();
    const firstSleeping = Promise.withResolvers<void>();
    const wakeFirst = Promise.withResolvers<void>();
    const followerSleeping = Promise.withResolvers<void>();
    const wakeFollower = Promise.withResolvers<void>();
    const trialStarted = Promise.withResolvers<void>();
    const finishTrial = Promise.withResolvers<Response>();
    const failoverStarted = Promise.withResolvers<void>();
    const finishFailover = Promise.withResolvers<Response>();
    let failCredOnA = false;
    let sleepCount = 0;
    let aCalls = 0;
    let bCalls = 0;
    const room = (): PoolUsage => ({
      status: "live",
      capturedAt: new Date(r.clock).toISOString(),
      windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }],
    });
    const r = await rig(async (c, who) => {
      if (who === "a") {
        aCalls++;
        if (aCalls === 1) return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
        trialStarted.resolve();
        return finishTrial.promise;
      }
      bCalls++;
      if (bCalls === 1) {
        r.clock += 5_000;
        return limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("60s")]);
      }
      if (c.body.includes('"first"')) {
        failoverStarted.resolve();
        return finishFailover.promise;
      }
      return ok("follower on b");
    }, {
      members: ["a", "b"],
      creds: {
        get: async (_p: string, identity: string) => {
          if (identity === "a" && failCredOnA) {
            failCredOnA = false;
            trialStarted.resolve();
            await finishTrial.promise;
            throw new GatewayCredentialError("refresh-failed", "gemini", identity);
          }
          return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) };
        },
        refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
        markBlocked: async (_p: string, identity: string) => { r.blocked.push(identity); },
        loggedOut: async (_p: string, identity: string) => r.blocked.includes(identity),
      } as unknown as GatewayDeps["creds"],
      readingFor: () => room(),
      sleep: async () => {
        const n = ++sleepCount;
        if (n === 1) {
          seedSleeping.resolve();
          await releaseSeed.promise;
        } else if (n === 2) {
          firstSleeping.resolve();
          await wakeFirst.promise;
        } else {
          followerSleeping.resolve();
          await wakeFollower.promise;
        }
      },
    });

    const seedCtrl = new AbortController();
    const seed = r.call("gemini-4-neon", '{"contents":[{"role":"user","parts":[{"text":"seed"}]}]}', "generateContent", seedCtrl.signal);
    await seedSleeping.promise;
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "rate", until: T0 + 60_000, reason: "false_429", family: "Gemini" }]);

    const first = r.call("gemini-4-neon", '{"contents":[{"role":"user","parts":[{"text":"first"}]}]}', failure === "read_failed" ? "streamGenerateContent" : "generateContent");
    await firstSleeping.promise;
    const follower = r.call("gemini-4-neon", '{"contents":[{"role":"user","parts":[{"text":"follower"}]}]}');
    await followerSleeping.promise;

    r.clock = T0 + 60_000;
    if (failure === "cred_error") failCredOnA = true;
    wakeFirst.resolve();
    await trialStarted.promise;

    wakeFollower.resolve();
    await Bun.sleep(10);

    r.clock = T0 + 65_000;
    if (failure === "read_failed") {
      finishTrial.resolve(new Response(new ReadableStream({ start(c) { c.error(new Error("boom")); } }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    } else if (failure === "rate_429") {
      finishTrial.resolve(limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("10s")]));
    } else {
      finishTrial.resolve(ok("unused"));
    }
    await failoverStarted.promise;

    // Follower wakes immediately and finishes on b while first's failover on b is still pending.
    const followerRes = await follower;
    expect(followerRes.status).toBe(200);
    expect(await answerBody(followerRes)).toBe("follower on b");

    // First's failover succeeds on b without clearing a's false_429 hold.
    finishFailover.resolve(ok("from b"));
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(await answerBody(firstRes)).toBe("from b");
    expect(r.state.holdsOf("a", T0)).toContainEqual({ kind: "rate", until: T0 + 60_000, reason: "false_429", family: "Gemini" });

    seedCtrl.abort();
    releaseSeed.resolve();
    await seed;
  });

  test("an ordinary RetryInfo burst retries without a quota reading", async () => {
    let attempts = 0;
    const waits: number[] = [];
    const r = await rig(() => (++attempts === 1 ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("5s")]) : ok("recovered")), {
      members: ["a"],
      sleep: async (r, ms) => { waits.push(ms); r.clock += ms; },
    });
    expect((await r.call()).status).toBe(200);
    expect(waits).toEqual([5000]);
    expect(r.refreshed).toEqual([]);
    expect(r.who()).toEqual(["a", "a"]);
  });

  test.each([false, true])("two upstream quota refusals share recovery with a newer hard hold = %s", async (newerHard) => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const bothSent = Promise.withResolvers<void>();
    const flashSleeping = Promise.withResolvers<void>();
    const neonSleeping = Promise.withResolvers<void>();
    const wakeFlash = Promise.withResolvers<void>();
    const wakeNeon = Promise.withResolvers<void>();
    const quota = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]);
    let attempts = 0;
    let sleeps = 0;
    let full = false;
    const r = await rig(() => {
      attempts++;
      if (attempts === 1) return first.promise;
      if (attempts === 2) { bothSent.resolve(); return second.promise; }
      if (full) return quota();
      return ok("recovered");
    }, {
      members: ["a"],
      readingFor: (): PoolUsage => ({
        status: "live", capturedAt: new Date(r.clock).toISOString(),
        windows: [{ label: "five-hour", utilization: full ? 100 : 10, model: "Gemini", resetsAt: new Date(r.clock + 3600_000).toISOString() }],
      }),
      sleep: async () => {
        if (++sleeps === 1) {
          flashSleeping.resolve();
          await wakeFlash.promise;
        } else {
          neonSleeping.resolve();
          await wakeNeon.promise;
        }
      },
    });
    const flash = r.call("gemini-flash-lite");
    const neon = r.call("gemini-4-neon");
    await bothSent.promise;
    first.resolve(quota());
    await flashSleeping.promise;
    second.resolve(quota());
    await neonSleeping.promise;
    r.clock += 60_000;
    wakeNeon.resolve();
    expect((await neon).status).toBe(200);
    expect(r.who()).toEqual(["a", "a", "a"]);
    if (newerHard) {
      full = true;
      const later = await r.call("gemini-4-neon");
      expect(later.headers.get("retry-after")).toBe("300");
    }
    wakeFlash.resolve();
    const result = await flash;
    expect(result.status).toBe(newerHard ? 429 : 200);
    expect(result.headers.get("retry-after")).toBe(newerHard ? "300" : null);
    expect(r.who()).toEqual(["a", "a", "a", "a"]);
  });

  test("replica drain during a Gemini cooldown stops the retry", async () => {
    const drain = new AbortController();
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]), {
      members: ["a"],
      drainSignal: drain.signal,
      readingFor: () => ({ status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] }),
      sleep: async (r, ms) => { drain.abort(); r.clock += ms; },
    });
    const res = await r.call("gemini-4-neon");
    expect(res.status).toBe(503);
    expect(r.who()).toEqual(["a"]);
  });

  test.each(["full", "stale", "old", "other family"] as const)("a quota reading marked %s keeps the provider reset and sends no retry", async (kind) => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]), {
      members: ["a"],
      readingFor: () => ({
        status: "live",
        capturedAt: new Date(kind === "old" ? T0 - 1 : T0).toISOString(),
        stale: kind === "stale",
        windows: [{ label: "five-hour", utilization: kind === "full" ? 100 : 10, model: kind === "other family" ? "Third-party" : "Gemini", resetsAt: new Date(T0 + 3600_000).toISOString() }],
      }),
      sleep: async () => { throw new Error("hard quota must not sleep"); },
    });
    const res = await r.call("gemini-4-neon");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("300");
    expect(r.who()).toEqual(["a"]);
  });

  test("a newer full reading during the cooldown stops the retry", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]), {
      members: ["a"],
      readingFor: () => ({ status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] }),
      sleep: async (r, ms) => {
        r.clock += ms;
        r.readings.set("a", {
          status: "rate-limited", capturedAt: new Date(r.clock).toISOString(),
          windows: [{ label: "five-hour", utilization: 100, model: "Gemini", resetsAt: new Date(r.clock + 300_000).toISOString() }],
        });
      },
    });
    const res = await r.call("gemini-4-neon");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("300");
    expect(r.who()).toEqual(["a"]);
  });

  test("repeated soft refusals stop after 90 seconds of waiting and return a short retry", async () => {
    const sleeps: number[] = [];
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]), {
      members: ["a"],
      readingFor: () => ({ status: "live", capturedAt: new Date(T0 + sleeps.reduce((a, b) => a + b, 0)).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] }),
      sleep: async (r, ms) => { sleeps.push(ms); r.clock += ms; },
    });
    const res = await r.call("gemini-4-neon");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(sleeps).toEqual([60_000, 30_000]);
    expect(r.who()).toEqual(["a", "a"]);
  });

  test.each(["refresh", "cooldown"] as const)("client cancellation during %s sends no Gemini retry", async (phase) => {
    const waiting = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<never>();
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]), {
      members: ["a"],
      readingFor: () => {
        if (phase === "refresh") {
          waiting.resolve();
          return blocked.promise;
        }
        return { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }] };
      },
      sleep: () => { waiting.resolve(); return blocked.promise; },
    });
    const abort = new AbortController();
    const call = r.call("gemini-4-neon", undefined, "streamGenerateContent", abort.signal);
    await waiting.promise;
    abort.abort();
    expect((await call).status).toBe(499);
    expect(r.who()).toEqual(["a"]);
  });

  test("a full third-party window does not stop a Gemini request, and does stop a Claude request", async () => {
    const r = await rig(() => ok("hello"), { members: ["a"] });
    r.readings.set("a", { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 100, model: "Third-party" }, { label: "five-hour", utilization: 10, model: "Gemini" }] });
    expect((await r.call("gemini-4-neon")).status).toBe(200);
    expect((await r.call("claude-sonnet-5-5")).status).toBe(429);
    expect(r.calls).toHaveLength(1);
  });

  test("a hold is released when the member answers", async () => {
    let limited = true;
    const r = await rig((_c, who) => (who === "a" && limited ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("7s")]) : ok(`from ${who}`)));
    await r.call();
    expect(r.state.holdsOf("a", r.clock)).toHaveLength(1);
    limited = false;
    r.clock = T0 + 8000;
    expect(await answerBody(await r.call())).toBe("from a");
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
  });
});

describe("gemini limits: credits (the reset analogue)", () => {
  let dir: string;
  const saved = process.env.AIS_GATEWAY_GEMINI_SETTINGS;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ais-gemini-credits-"));
    process.env.AIS_GATEWAY_GEMINI_SETTINGS = join(dir, "gateway-gemini.json");
    resetGeminiSettingsCache();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_SETTINGS;
    else process.env.AIS_GATEWAY_GEMINI_SETTINGS = saved;
    resetGeminiSettingsCache();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the credit setting adds nothing to the call: the client's envelope goes out as it came, with the owner setting on or off", async () => {
    const r = await rig(() => ok("hi"), { members: ["a"] });
    await r.call();
    expect(Object.keys(JSON.parse(r.calls[0]!.body) as Record<string, unknown>)).toEqual(["project", "requestId", "request", "model", "userAgent", "requestType"]);
    writeFileSync(process.env.AIS_GATEWAY_GEMINI_SETTINGS!, JSON.stringify({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }));
    resetGeminiSettingsCache();
    await r.call();
    expect(JSON.parse(r.calls[1]!.body)).not.toHaveProperty("enabledCreditTypes");
    expect(r.calls[1]!.body).toBe(r.calls[0]!.body);
  });

  test("the credit balance of an answer reaches the state and stays in the client's bytes", async () => {
    const answer = JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] } }], modelVersion: "gemini-synthetic-1" }, remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 321 }] });
    const r = await rig(() => new Response(answer, { headers: { "content-type": "application/json" } }), { members: ["a"] });
    const res = await r.call();
    expect(await res.text()).toBe(answer);
    expect(r.state.creditsOf("a")).toEqual({ balances: [{ creditType: "GOOGLE_ONE_AI", amount: 321 }], at: new Date(T0).toISOString() });
  });

  test("a streamed answer's credits are read too, and stay in the stream", async () => {
    const event = `data: ${JSON.stringify({ response: { candidates: [] }, remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 5 }] })}\n\n`;
    const r = await rig(() => new Response(event, { headers: { "content-type": "text/event-stream" } }), { members: ["a"] });
    const res = await r.call("gemini-synthetic-1", '{"contents":[]}', "streamGenerateContent");
    expect(await res.text()).toBe(event);
    expect(r.state.creditsOf("a")?.balances).toEqual([{ creditType: "GOOGLE_ONE_AI", amount: 5 }]);
  });
});

describe("gemini limits: errors reach the client and the console, never silently", () => {
  describe("VALIDATION_REQUIRED (a neutral refusal, no verification text)", () => {
    const cred = { identity: "a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: "SYNTHETIC_FIXTURE-proj" };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const VERIFY_URL = "https://accounts.google.com/signin/continue?plt=SYNTHETIC_FIXTURE-plt&sarp=1";
    const NEUTRAL = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const refusalBody = (details: unknown[], message = "Verify your account to continue.") => JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message, details } });
    const summaryRefused = (body: string) => (async (input: string | URL | Request) => (String(input).includes("retrieveUserQuotaSummary") ? new Response(body, { status: 403 }) : json({ buckets: [] }))) as unknown as typeof fetch;

    test("the error is the plain fact: no link, no step for the owner, no Google text; the log line holds no link or host", async () => {
      const lines: string[] = [];
      const usage = await fetchGeminiUsage(cred, summaryRefused(refusalBody([INFO("VALIDATION_REQUIRED", { validation_url: VERIFY_URL })])), () => T0, undefined, (l) => lines.push(l), "a");
      expect(usage.status).toBe("unavailable");
      expect(usage.error).toBe(NEUTRAL);
      const refused = lines.filter((l) => l.includes("gemini-quota-summary-refused"));
      expect(refused).toHaveLength(1);
      const line = JSON.parse(refused[0]!) as Record<string, unknown>;
      expect(line).toMatchObject({ event: "gemini-quota-summary-refused", identity: "a", http: 403, status: "PERMISSION_DENIED", reason: "VALIDATION_REQUIRED", validationRequired: true });
      expect(line).not.toHaveProperty("validationUrlHost");
      expect(line).not.toHaveProperty("message");
      for (const bad of ["SYNTHETIC_FIXTURE-plt", "signin", "Verify", "verify"]) expect(refused[0]).not.toContain(bad);
    });

    test("a link in a Help detail, in the metadata or in the message text never reaches the error", async () => {
      const help = { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Verify", url: VERIFY_URL }] };
      const viaHelp = await fetchGeminiUsage(cred, summaryRefused(refusalBody([INFO("VALIDATION_REQUIRED"), help])), () => T0);
      const viaMessage = await fetchGeminiUsage(cred, summaryRefused(refusalBody([INFO("VALIDATION_REQUIRED")], `Verify your account to continue: ${VERIFY_URL}.`)), () => T0);
      const viaMeta = await fetchGeminiUsage(cred, summaryRefused(refusalBody([INFO("VALIDATION_REQUIRED", { appeal_url: VERIFY_URL })])), () => T0);
      for (const usage of [viaHelp, viaMessage, viaMeta]) {
        expect(usage.error).toBe(NEUTRAL);
        expect(JSON.stringify(usage)).not.toContain("accounts.google.com");
      }
    });

    test("only the ErrorInfo reason marks VALIDATION_REQUIRED: the words of the message alone do not", async () => {
      const d = googleErrorDetail(refusalBody([INFO("SERVICE_DISABLED")], `Verify your account to continue: ${VERIFY_URL}`));
      expect(d?.validationRequired).toBeUndefined();
      expect(geminiValidationRequired(new TextEncoder().encode(refusalBody([], "Verify your account to continue.")))).toBe(false);
      // The refusal keeps its reviewed status and reason.
      const other = await fetchGeminiUsage(cred, summaryRefused(refusalBody([INFO("SERVICE_DISABLED")], "The API is off.")), () => T0);
      expect(other.error).toBe("HTTP 403 PERMISSION_DENIED: SERVICE_DISABLED");
    });

    test("the error carries no token, address or project id, whatever the message holds", async () => {
      const message = "Verify your account to continue for user@example.com using Bearer ya29.SYNTHETIC_FIXTURE-token in project SYNTHETIC_FIXTURE-fuze-4kx2m";
      const usage = await fetchGeminiUsage({ ...cred, projectId: "SYNTHETIC_FIXTURE-fuze-4kx2m" }, summaryRefused(refusalBody([INFO("VALIDATION_REQUIRED")], message)), () => T0);
      expect(usage.error).toBe(NEUTRAL);
    });

    test("googleErrorDetail marks VALIDATION_REQUIRED and keeps neither a link nor the message", () => {
      const d = googleErrorDetail(refusalBody([INFO("VALIDATION_REQUIRED", { validation_url: VERIFY_URL })]));
      expect(d).toEqual({ status: "PERMISSION_DENIED", reason: "VALIDATION_REQUIRED", validationRequired: true });
      const other = googleErrorDetail(refusalBody([INFO("SERVICE_DISABLED", { validation_url: VERIFY_URL })], "no"));
      expect(other?.validationRequired).toBeUndefined();
      expect(geminiValidationRequired(new TextEncoder().encode(refusalBody([INFO("VALIDATION_REQUIRED")])))).toBe(true);
      expect(geminiValidationRequired(new TextEncoder().encode(refusalBody([INFO("QUOTA_EXHAUSTED")])))).toBe(false);
    });

    test("a generation call that answers VALIDATION_REQUIRED passes through unchanged, is logged as such, and the member is not held or blocked", async () => {
      const r = await rig((_c, who) => (who === "a" ? limitBody(403, "PERMISSION_DENIED", [INFO("VALIDATION_REQUIRED", { validation_url: VERIFY_URL })]) : ok("from b")), { members: ["a"] });
      const first = await r.call();
      expect(first.status).toBe(403);
      expect(first.headers.get("x-ais-gateway-error")).toBeNull();
      const body = (await first.json()) as { error: { details: Array<{ reason: string }> } };
      expect(body.error.details[0]?.reason).toBe("VALIDATION_REQUIRED");
      expect(r.blocked).toEqual([]);
      expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_validation_required" });
      expect(JSON.stringify(requestLog(r).at(-1))).not.toContain("SYNTHETIC_FIXTURE-plt");
      const accountId = "acct-44";
      const verification = "Verify your account to continue";
      const bodyWithLink = JSON.stringify({
        error: {
          code: accountId, type: accountId, status: "PERMISSION_DENIED", message: verification,
          details: [
            INFO("VALIDATION_REQUIRED", { accountId, hint: verification, quotaResetDelay: "2s" }),
            { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: verification, url: VERIFY_URL }] },
            { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ subject: accountId, description: verification }] },
          ],
        },
      });
      const withLink = await rig(() => new Response(bodyWithLink, { status: 403, headers: { "content-type": "application/json" } }), { members: ["a"] });
      const second = await withLink.call();
      expect(second.status).toBe(403);
      expect(await second.text()).toBe(bodyWithLink);
      const logged = requestLog(withLink).at(-1)!;
      expect(logged).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_validation_required", upstream: { code: "403" } });
      expect(logged.google).toEqual({ status: "PERMISSION_DENIED", reason: "VALIDATION_REQUIRED", quotaResetDelaySecs: 2 });
      expect(logged.upstream).toEqual({ code: "403" });
      for (const bad of [accountId, verification, "accounts.google.com", "SYNTHETIC_FIXTURE-plt"]) {
        expect(JSON.stringify(withLink.logs)).not.toContain(bad);
      }
      // Not a hold: the next call reaches Google again.
      await r.call();
      // Each generation call goes once: it is never retried with `antigravity/1.0` (that string cannot serve the agent models).
      expect(r.calls).toHaveLength(2);
    });
  });
  test("a suspension passes through as Google sent it: the request log says why, and every member that answered so is blocked", async () => {
    const tos = errBody(403, "PERMISSION_DENIED", [INFO("TOS_VIOLATION")], "raw words of Google");
    const r = await rig(() => new Response(tos, { status: 403, headers: { "content-type": "application/json" } }));
    const res = await r.call();
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(await res.text()).toBe(tos);
    expect(r.blocked).toEqual(["a", "b"]);
    expect(r.who()).toEqual(["a", "b"]);
    // Not the pool's limit answer: no hold, and each refused call keeps its row.
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
    expect((await r.rows()).map((x) => [x.identity, x.status, x.httpStatus])).toEqual([["a", "upstream_error", 403], ["b", "upstream_error", 403]]);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_suspended" });
  });

  test("a dead login and a blocked login are clear Gemini-shaped errors and the request log names the code", async () => {
    const dead: GatewayDeps["creds"] = { get: async () => { throw new GatewayCredentialError("login-dead", "gemini", "a"); }, refreshAfter401: async () => { throw new Error("x"); } } as unknown as GatewayDeps["creds"];
    const r = await rig(() => ok("never"), { members: ["a"], creds: dead });
    const res = await r.call();
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { status: string; message: string } };
    expect(body.error.status).toBe("UNAVAILABLE");
    expect(body.error.message).toContain("logged out");
    expect(body.error.message).toContain("console Auth page");
    expect(r.calls).toHaveLength(0);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "credential_error", http: 502, reason: "credential:login-dead" });
    const blocked: GatewayDeps["creds"] = { get: async () => { throw new GatewayCredentialError("login-blocked", "gemini", "a"); }, refreshAfter401: async () => { throw new Error("x"); } } as unknown as GatewayDeps["creds"];
    const b = await rig(() => ok("never"), { members: ["a"], creds: blocked });
    const blockedRes = await b.call();
    expect(blockedRes.status).toBe(502);
    expect(((await blockedRes.json()) as { error: { message: string } }).error.message).toContain("blocked by Google");
    expect(requestLog(b).at(-1)).toMatchObject({ reason: "credential:login-blocked" });
  });

  test("a provider rate limit that reaches the client is logged with its reason", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("3s")]), { members: ["a"] });
    await r.call();
    expect(requestLog(r).length).toBe(1);
    expect(requestLog(r)[0]).toMatchObject({ http: 429 });
    expect(String(requestLog(r)[0]!.reason ?? "")).toMatch(/provider_rate_limit|no-headroom/);
  });
});

describe("gemini wire: the client's envelope passes as it came (re-review follow-ups)", () => {
  test("the gateway adds, removes and rewrites nothing in the envelope: the client's keys, spacing and escapes stay; only the leading project changes", async () => {
    const text = `{ "project" : "${CACHED}" , "requestId" : "agent/SYNTHETIC_FIXTURE/1/2/1" , "request" : { "contents" : [ { "parts" : [ { "text" : "caf\\u00e9 \\"q\\"" } ] } ] } , "model" : "models/gemini-synthetic-1" , "userAgent" : "client/9" , "requestType" : "agent" , "enabledCreditTypes" : ["GOOGLE_ONE_AI"] }`;
    const r = await rig(() => ok("hi"), { members: ["a"] });
    const res = await r.gw.request("http://gw.test/gem/v1internal:generateContent", { method: "POST", body: text, headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "client/9" } });
    expect(res.status).toBe(200);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.body).toBe(text.replace(`"${CACHED}"`, `"${projectOf("a")}"`));
    expect(r.calls[0]!.headers.get("user-agent")).toBe("client/9");
  });
  test("a 403 blocks a member only on the ErrorInfo reason TOS_VIOLATION, never on body text that holds the word", () => {
    const echo = enc.encode(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "the prompt said TOS_VIOLATION", details: [] } }));
    expect(classifyGeminiError(403, echo, 0)).toEqual({ kind: "other" });
    const echoed = enc.encode('{"error":{"code":403,"status":"PERMISSION_DENIED","message":"nope","details":[{"reason":"OTHER","metadata":{"echo":"TOS_VIOLATION"}}]}}');
    expect(classifyGeminiError(403, echoed, 0)).toEqual({ kind: "other" });
    expect(classifyGeminiError(403, enc.encode(errBody(403, "PERMISSION_DENIED", [INFO("TOS_VIOLATION")])), 0)).toEqual({ kind: "suspended" });
    // The same holds for a capacity refusal: only the ErrorInfo reason counts.
    expect(classifyGeminiError(503, enc.encode(errBody(503, "UNAVAILABLE", [], "MODEL_CAPACITY_EXHAUSTED echoed")), 0)).toEqual({ kind: "other" });
  });

  test("through the gateway, a 403 whose text only echoes TOS_VIOLATION does not block the member", async () => {
    const r = await rig(() => new Response(errBody(403, "PERMISSION_DENIED", [], "you wrote TOS_VIOLATION"), { status: 403, headers: { "content-type": "application/json" } }), { members: ["a"] });
    const res = await r.call();
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(r.blocked).toEqual([]);
  });
});

describe("gemini limits: review follow-ups (family holds, credits pick, replica, details)", () => {
  const quota86400 = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "86400s" })]);
  const modelOf = (c: Call): string => ((JSON.parse(c.body) as { model: string }).model ?? "").replace(/^models\//, "");
  let dir: string;
  const saved = process.env.AIS_GATEWAY_GEMINI_SETTINGS;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ais-gemini-followups-"));
    process.env.AIS_GATEWAY_GEMINI_SETTINGS = join(dir, "gateway-gemini.json");
    resetGeminiSettingsCache();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_SETTINGS;
    else process.env.AIS_GATEWAY_GEMINI_SETTINGS = saved;
    resetGeminiSettingsCache();
    rmSync(dir, { recursive: true, force: true });
  });
  const creditsOn = (): void => {
    writeFileSync(process.env.AIS_GATEWAY_GEMINI_SETTINGS!, JSON.stringify({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }));
    resetGeminiSettingsCache();
  };
  const full = (extra: boolean): PoolUsage => ({
    status: "rate-limited",
    capturedAt: new Date(T0).toISOString(),
    windows: [{ label: "five-hour", utilization: 100, resetsAt: new Date(T0 + 3_600_000).toISOString(), model: "Gemini" }],
    ...(extra ? { extraUsage: { enabled: true, available: true, label: "Google One AI credits: 50 left", capturedAt: new Date(T0).toISOString() } } : {}),
  });

  test("a third-party quota hold with a day-long reset never stops Gemini models on the same single member", async () => {
    const r = await rig((c) => (modelOf(c).startsWith("claude") ? quota86400() : ok("gemini answer")), { members: ["a"] });
    const first = await r.call("claude-sonnet-5-5");
    expect(first.status).toBe(429);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 86_400_000, reason: "QUOTA_EXHAUSTED", family: "Third-party" }]);
    // The same member serves a Gemini model at once; Claude stays held.
    const gem = await r.call("gemini-4-neon");
    expect(gem.status).toBe(200);
    expect(await answerBody(gem)).toBe("gemini answer");
    expect(r.calls.map(modelOf)).toEqual(["claude-sonnet-5-5", "gemini-4-neon"]);
    // A success for Gemini does not end the third-party hold.
    expect(r.state.holdsOf("a", r.clock).map((h) => h.family)).toEqual(["Third-party"]);
    expect((await r.call("claude-sonnet-5-5")).status).toBe(429);
    expect(r.calls).toHaveLength(2);
  });

  test("the other way round: a Gemini quota hold does not stop a third-party model", async () => {
    const r = await rig((c) => (modelOf(c).startsWith("gemini") ? quota86400() : ok("claude answer")), { members: ["a"] });
    expect((await r.call("gemini-4-neon")).status).toBe(429);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 86_400_000, reason: "QUOTA_EXHAUSTED", family: "Gemini" }]);
    expect((await r.call("claude-sonnet-5-5")).status).toBe(200);
  });

  test("credits setting on, a full window and a credit balance: the call goes through and the body is still the client's; setting off: the 429 stays", async () => {
    const r = await rig(() => ok("paid"), { members: ["a"] });
    r.readings.set("a", full(true));
    // Setting off: a full member is refused, as before (the balance is shown but not drawn).
    expect((await r.call("gemini-4-neon")).status).toBe(429);
    expect(r.calls).toHaveLength(0);
    creditsOn();
    const res = await r.call("gemini-4-neon");
    expect(res.status).toBe(200);
    expect(JSON.parse(r.calls[0]!.body)).not.toHaveProperty("enabledCreditTypes");
    expect(projectSent(r.calls[0]!)).toBe(projectOf("a"));
    // No balance: no pass, even with the setting on.
    r.readings.set("a", full(false));
    expect((await r.call("gemini-4-neon")).status).toBe(429);
    expect(r.calls).toHaveLength(1);
  });

  test("credits are drawn only for a FULL window: a member over the reserve but under 100% stays refused, on the pin path and the pool path", async () => {
    const partial = (util: number): PoolUsage => ({ ...full(true), status: "live", windows: [{ label: "five-hour", utilization: util, resetsAt: new Date(T0 + 3_600_000).toISOString(), model: "Gemini" }] });
    creditsOn();
    const pin = await rig(() => ok("paid"), { members: ["a"], app: { target: { kind: "pin", identity: "a" }, reservePercent: 80 } });
    pin.readings.set("a", partial(85));
    expect((await pin.call("gemini-4-neon")).status).toBe(429);
    expect(pin.calls).toHaveLength(0);
    pin.readings.set("a", partial(100));
    expect((await pin.call("gemini-4-neon")).status).toBe(200);
    expect(pin.calls).toHaveLength(1);
    const pool = await rig(() => ok("paid"), { members: ["a"], app: { reservePercent: 80 } });
    pool.readings.set("a", partial(85));
    expect((await pool.call("gemini-4-neon")).status).toBe(429);
    expect(pool.calls).toHaveLength(0);
    pool.readings.set("a", partial(100));
    expect((await pool.call("gemini-4-neon")).status).toBe(200);
    expect(pool.calls).toHaveLength(1);
  });

  test("a false 429 is decided on the request's family only: a full third-party window does not hide room for Gemini", async () => {
    const mixed: PoolUsage = { status: "rate-limited", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 10, model: "Gemini" }, { label: "seven-day", utilization: 100, resetsAt: new Date(T0 + 86_400_000).toISOString(), model: "Third-party" }] };
    const r = await rig((_c, who) => (who === "a" ? quota86400() : ok("from b")), { readingFor: () => mixed });
    expect(await answerBody(await r.call("gemini-4-neon"))).toBe("from b");
    await Bun.sleep(20);
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "rate", until: T0 + 60_000, reason: "false_429", family: "Gemini" }]);
  });

  test("a full window of the request's own family still keeps the long hold, whatever the other families show", async () => {
    const own: PoolUsage = { status: "rate-limited", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 100, resetsAt: new Date(T0 + 3_600_000).toISOString(), model: "Gemini" }, { label: "seven-day", utilization: 5, model: "Third-party" }] };
    const r = await rig((_c, who) => (who === "a" ? quota86400() : ok("from b")), { readingFor: () => own });
    await r.call("gemini-4-neon");
    await Bun.sleep(20);
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "quota", family: "Gemini" }]);
  });

  describe("a per-model quota refusal (1 Dec 2026)", () => {
    const stamp = new Date(T0 + 7 * 60_000).toISOString();
    const perModel = (model: string) => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model, quotaResetTimeStamp: stamp })]);
    const under: PoolUsage = { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 57, resetsAt: new Date(T0 + 7_200_000).toISOString(), model: "Gemini" }, { label: "seven-day", utilization: 42, resetsAt: new Date(T0 + 86_400_000).toISOString(), model: "Gemini" }] };

    test("Google's own reset time (quotaResetTimeStamp) is the reset of the hold", () => {
      const body = enc.encode(errBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: "gemini-lite-synthetic", quotaResetTimeStamp: stamp })]));
      expect(classifyGeminiError(429, body, T0)).toEqual({ kind: "quota", resetAtSec: (T0 + 7 * 60_000) / 1000, resetSource: "quota_timestamp" });
    });

    test("the hold stands for that model only, to Google's reset; the client's answer says a per-model rate limit with that time", async () => {
      const r = await rig((c) => (modelOf(c) === "gemini-lite-synthetic" ? perModel("gemini-lite-synthetic") : ok("other model")), { members: ["a"], readingFor: () => under });
      r.readings.set("a", under);
      const first = await r.call("gemini-lite-synthetic");
      expect(first.status).toBe(429);
      await Bun.sleep(20);
      // No false-429 downgrade: the aggregate reading (57%) cannot overrule a refusal that names its model.
      expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 7 * 60_000, reason: "QUOTA_EXHAUSTED", family: "gemini-lite-synthetic" }]);
      const message = ((await first.json()) as { error: { message: string } }).error.message;
      expect(message).toStartWith("You've hit your rate limit (");
      expect(message).toEndWith(`Resets at ${stamp}.`);
      // A later call for the same model is answered by the gateway with the same reset (never the 5-hour window's).
      r.clock = T0 + 60_000;
      const again = await r.call("gemini-lite-synthetic");
      expect(again.status).toBe(429);
      expect(((await again.json()) as { error: { message: string } }).error.message).toEndWith(`Resets at ${stamp}.`);
      expect(r.calls).toHaveLength(1);
      // Another model of the same member is still served.
      const other = await r.call("gemini-4-neon");
      expect(other.status).toBe(200);
      expect(await answerBody(other)).toBe("other model");
      // After Google's reset the model goes to the member again.
      r.clock = T0 + 8 * 60_000;
      await r.call("gemini-lite-synthetic");
      expect(r.calls.map(modelOf)).toEqual(["gemini-lite-synthetic", "gemini-4-neon", "gemini-lite-synthetic"]);
    });

    test("a short rate hold gives its own retry delay as the reset, not the 5-hour window's reset", async () => {
      const r = await rig((c) => (modelOf(c) === "gemini-lite-synthetic" ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("20s")]) : ok("x")), { members: ["a"] });
      r.readings.set("a", under);
      const first = await r.call("gemini-lite-synthetic");
      expect(first.headers.get("retry-after")).toBe("20");
      expect(((await first.json()) as { error: { message: string } }).error.message).toContain(`Resets at ${new Date(T0 + 20_000).toISOString()}`);
    });

    test("a synced shared quota hold without local timing preserves its until reset time in geminiPoolLimit", async () => {
      let clock = T0;
      const share = new MemoryHoldShare(() => clock);
      const replicaA = await rig(() => perModel("gemini-lite-synthetic"), { members: ["a"], holdShare: share });
      const replicaB = await rig(() => ok("must not hit upstream"), { members: ["a"], holdShare: share });
      replicaA.clock = clock;
      replicaB.clock = clock;
      replicaA.readings.set("a", under);
      replicaB.readings.set("a", under);

      const first = await replicaA.call("gemini-lite-synthetic");
      expect(first.status).toBe(429);
      await Bun.sleep(10);

      // Replica B pulls the shared hold via HoldSync.apply (timing === undefined) and reports its until deadline.
      const synced = await replicaB.call("gemini-lite-synthetic");
      expect(synced.status).toBe(429);
      expect(replicaB.calls).toHaveLength(0);
      expect(replicaB.state.timingOf("a", "gemini-lite-synthetic", clock)).toBeUndefined();
      const message = ((await synced.json()) as { error: { message: string } }).error.message;
      expect(message).toStartWith("You've hit your rate limit (");
      expect(message).toEndWith(`Resets at ${stamp}.`);
      expect(message).not.toContain("unknown");
    });

    test("reconcileGeminiQuota leaves a per-model hold intact when a newer aggregate family reading shows headroom", async () => {
      let clock = T0;
      const share = new MemoryHoldShare(() => clock);
      const r = await rig(() => perModel("gemini-lite-synthetic"), { members: ["a"], holdShare: share });
      r.clock = clock;
      r.readings.set("a", under);

      const first = await r.call("gemini-lite-synthetic");
      expect(first.status).toBe(429);
      await Bun.sleep(10);

      // A newer aggregate family reading arrives with plenty of headroom.
      clock = T0 + 10_000;
      r.clock = clock;
      r.readings.set("a", {
        status: "live",
        capturedAt: new Date(r.clock).toISOString(),
        windows: [{ label: "five-hour", utilization: 10, resetsAt: new Date(T0 + 7_200_000).toISOString(), model: "Gemini" }],
      });

      const again = await r.call("gemini-lite-synthetic");
      expect(again.status).toBe(429);
      expect(r.calls).toHaveLength(1);
      expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until: T0 + 7 * 60_000, reason: "QUOTA_EXHAUSTED", family: "gemini-lite-synthetic" }]);
      const message = ((await again.json()) as { error: { message: string } }).error.message;
      expect(message).toStartWith("You've hit your rate limit (");
      expect(message).toEndWith(`Resets at ${stamp}.`);
    });

    test("Google's reset survives a usage window over the reserve that has no reset time (5 Dec 2026)", async () => {
      const synthetic = new Date(T0 + 101 * 3_600_000).toISOString();
      const refusal = () => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: "gemini-lite-synthetic", quotaResetTimeStamp: synthetic, quotaResetDelay: "101h31m47s" })]);
      const noReset: PoolUsage = { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }] };
      const r = await rig(refusal, { members: ["a", "b"] });
      expect((await r.call("gemini-lite-synthetic")).status).toBe(429);
      await Bun.sleep(20);
      // The next reading of each member is over the reserve and names no reset time.
      r.readings.set("a", noReset);
      r.readings.set("b", { status: "live", capturedAt: new Date(T0).toISOString(), maxUtilization: 100 });
      const res = await r.call("gemini-lite-synthetic");
      expect(res.status).toBe(429);
      const message = ((await res.json()) as { error: { message: string } }).error.message;
      expect(message).toStartWith("You've hit your ");
      expect(message).toEndWith(`Resets at ${synthetic}.`);
      expect(message).not.toContain("unknown");
    });

    test("a member truly over its window reserve gives the window reset", async () => {
      const windowReset = new Date(T0 + 7_200_000).toISOString();
      const over: PoolUsage = { status: "live", capturedAt: new Date(T0).toISOString(), windows: [{ label: "five-hour", utilization: 100, resetsAt: windowReset, model: "Gemini" }] };
      const r = await rig(() => ok("never"), { members: ["a"] });
      r.readings.set("a", over);
      const res = await r.call("gemini-lite-synthetic");
      expect(res.status).toBe(429);
      expect(((await res.json()) as { error: { message: string } }).error.message).toEndWith(`Resets at ${windowReset}.`);
    });
  });

  test("holds and the credit line name the replica that saw them", () => {
    const state = new GeminiState("pod-synthetic-1");
    state.setHold("a", { kind: "quota", until: T0 + 1000, reason: "QUOTA_EXHAUSTED", family: "Third-party" });
    expect(state.holdRowsOf("a", T0)).toEqual([{ kind: "quota", until: new Date(T0 + 1000).toISOString(), reason: "QUOTA_EXHAUSTED", family: "Third-party", replica: "pod-synthetic-1" }]);
    expect(new GeminiState().holdRowsOf("a", T0)).toEqual([]);
    const reading = { balances: [{ creditType: "GOOGLE_ONE_AI", amount: 5 }], at: "2026-11-29T08:00:00.000Z" };
    expect(creditExtraUsage(reading, true, "pod-synthetic-1")!.label).toBe("Google One AI credits: 5 left; seen by gateway replica pod-synthetic-1 only");
    expect(creditExtraUsage(reading, true)!.label).toBe("Google One AI credits: 5 left");
  });

  test("the read-out says which replica holds a hold and which family it is for", () => {
    const row = mapGatewayLimitRow({ provider: "gemini", identity: "a", status: "live", windows: [], holds: [{ kind: "quota", until: new Date(T0 + 3_600_000).toISOString(), reason: "QUOTA_EXHAUSTED", family: "Third-party", replica: "pod-synthetic-1" }] })!;
    expect(row.holds).toEqual([{ kind: "quota", until: new Date(T0 + 3_600_000).toISOString(), reason: "QUOTA_EXHAUSTED", family: "Third-party", replica: "pod-synthetic-1" }]);
    const text = formatLimitsReport([row], new Date(T0));
    expect(text).toContain("held for Third-party models: Google refused for quota");
    expect(text).toContain("seen by gateway replica pod-synthetic-1 only");
  });

  test("a short capacity 503 keeps the retry-after Google sent when retry still fails; a long capacity 503 returns 429 with capped retry-after", async () => {
    const r = await rig(() => new Response(errBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED")]), { status: 503, headers: { "content-type": "application/json", "retry-after": "900" } }));
    const res = await r.call("gemini-busy");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("900");
    expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "model_capacity", until: T0 + 30_000, reason: "MODEL_CAPACITY_EXHAUSTED", model: "gemini-busy" }]);
    const long = await rig(() => new Response(errBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("600s")]), { status: 503, headers: { "content-type": "application/json", "retry-after": "600" } }));
    const longRes = await long.call("gemini-busy");
    expect(longRes.status).toBe(429);
    expect(longRes.headers.get("retry-after")).toBe("120");
    const longBody = (await longRes.json()) as { error: { details?: Array<Record<string, unknown>> } };
    expect(longBody.error.details).toEqual([{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "120s" }]);
  });

  test("a call refused inside a long model backoff is counted as model_capacity, not no_headroom", async () => {
    const rejections: string[] = [];
    const r = await rig(() => limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED"), RETRY("60s")]), { rejections });
    await r.call("gemini-busy");
    await r.call("gemini-busy");
    expect(rejections).toEqual(["model_capacity", "model_capacity"]);
  });

  test("the gateway's own Gemini 429 carries a RetryInfo entry with the delay; a provider's own answer is not touched", async () => {
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })]));
    const res = await r.call();
    expect(res.headers.get("x-ais-gateway-error")).toBe("provider_limit");
    const body = (await res.json()) as { error: { details?: Array<Record<string, unknown>> } };
    expect(body.error.details).toEqual([{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${Number(res.headers.get("retry-after"))}s` }]);
    expect(res.headers.get("retry-after")).toBe("300");
    const rate = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("5s")]), { members: ["a"] });
    const own = await rate.call();
    const ownBody = (await own.json()) as { error: { details?: Array<Record<string, unknown>> } };
    const infos = (ownBody.error.details ?? []).filter((d) => d["@type"] === "type.googleapis.com/google.rpc.RetryInfo");
    expect(infos).toHaveLength(1);
    expect(infos[0]!.retryDelay).toMatch(/^\d+s$/);
  });


});

describe("gemini limits: a missing figure is never read as used up (re-review blocker)", () => {
  const cred = { identity: "a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: PROJECT };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const FUTURE = "2026-12-03T00:00:00Z";
  /** One bucket that states its figure, so the field name `remainingFraction` is proved for the answer. */
  const proof = bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z");
  const only = (extra: Record<string, unknown>) => parseQuotaSummary({ groups: [{ buckets: [proof, { bucketId: "3p-weekly", window: "weekly", resetTime: FUTURE, ...extra }] }] }, T0)!.find((b) => b.id === "3p-weekly")!;

  test("the proved case: a later reset and no figure next to a bucket that states one is 0 left", () => {
    expect(only({})).toMatchObject({ remaining: 0, resetsAt: "2026-12-03T00:00:00.000Z" });
  });

  const cases: Array<[string, Record<string, unknown>]> = [
    ["a figure under another name", { remainingAmount: 0.7 }],
    ["a figure nested in an object", { quota: { remainingFraction: 0.9 } }],
    ["an unlimited flag", { unlimited: true }],
    ["a disabled flag as a string", { disabled: "true" }],
    ["a disabled flag as a number", { disabled: 1 }],
    ["an unknown flag", { exempt: true }],
    ["an unknown string flag (isUnlimited)", { isUnlimited: "true" }],
    ["an unknown string status (UNLIMITED)", { status: "UNLIMITED" }],
    ["a past reset", { resetTime: "2020-01-01T00:00:00Z" }],
    ["an epoch 0 reset as {seconds}", { resetTime: { seconds: "0" } }],
    ["an epoch 0 reset as a number", { resetTime: 0 }],
  ];
  for (const [name, extra] of cases) {
    test(`${name} is an unknown share, never 0 left`, () => {
      const b = only(extra);
      // The bucket stays for display (its reset reads); it has no `remaining`.
      expect(b).toBeDefined();
      expect(b.remaining).toBeUndefined();
    });
  }

  test("with no bucket that states a figure, a bucket with only a reset is unknown", () => {
    const out = parseQuotaSummary({ groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", resetTime: FUTURE }, { bucketId: "3p-5h", window: "5h", resetTime: FUTURE }] }] }, T0)!;
    expect(out.map((b) => [b.id, b.remaining])).toEqual([["gemini-5h", undefined], ["3p-5h", undefined]]);
    expect(out[0]!.resetsAt).toBe("2026-12-03T00:00:00.000Z");
  });

  test("a used-fraction answer also proves the field name; a snake case one too", () => {
    const out = parseQuotaSummary({ buckets: [{ bucketId: "gemini-5h", usedFraction: 0.1 }, { bucketId: "gemini-weekly", resetTime: FUTURE }] }, T0)!;
    expect(out.map((b) => [b.id, b.remaining])).toEqual([["gemini-5h", 0.9], ["gemini-weekly", 0]]);
    const snake = parseQuotaSummary({ buckets: [{ bucket_id: "gemini-5h", remaining_fraction: 0.4 }, { bucket_id: "gemini-weekly", reset_time: FUTURE }] }, T0)!;
    expect(snake.map((b) => b.remaining)).toEqual([0.4, 0]);
  });

  test("an unknown bucket is a line of the note with the reset in ICT, and never a window", async () => {
    const summary = { groups: [{ buckets: [bucket("gemini-5h", "5h", 0.75, "2026-11-29T12:00:00Z"), { bucketId: "gemini-argon-wtu-weekly", window: "weekly", resetTime: FUTURE, remainingAmount: 0.7 }] }] };
    const fake = (async (input: string | URL | Request) => (String(input).endsWith(":retrieveUserQuotaSummary") ? json(summary) : json({ buckets: [] }))) as unknown as typeof fetch;
    const usage = await fetchGeminiUsage(cred, fake, () => T0);
    expect(usage.windows).toEqual([{ label: "five-hour", utilization: 25, resetsAt: "2026-11-29T12:00:00.000Z", model: "Gemini" }]);
    expect(usage.windows!.every((w) => typeof w.utilization === "number" && w.utilization < 100)).toBe(true);
    // A bucket that is not shown (Argon) never reaches the note either, not even as a window name; an unknown 5-hour bucket would.
    expect(usage.note).toBe("Google gave no weekly limit (its answer names: 5-hour); only the 5-hour limit is shown");
    expect(usage.note).not.toContain("unknown");
    const unknownFive = { groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", resetTime: FUTURE, unlimited: true }, { bucketId: "gemini-monthly", window: "monthly", resetTime: FUTURE, remainingAmount: 0.7 }, bucket("gemini-weekly", "weekly", 0.5, FUTURE)] }] };
    const none = await fetchGeminiUsage(cred, (async (input: string | URL | Request) => (String(input).endsWith(":retrieveUserQuotaSummary") ? json(unknownFive) : json({ buckets: [] }))) as unknown as typeof fetch, () => T0);
    expect(none.status).toBe("live");
    expect(none.windows).toEqual([{ label: "seven-day", utilization: 50, resetsAt: "2026-12-03T00:00:00.000Z", model: "Gemini" }]);
    expect(none.note).toContain("Google gave no 5-hour limit figure");
    expect(usage.status).toBe("live");
  });

  test("an unknown bucket never blocks pickIdentity, never reads as full and keeps no hold", async () => {
    // Every Gemini and third-party bucket is unknown (no figure anywhere): the old reader read all of them as 100% used.
    const summary = { groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", resetTime: FUTURE, unlimited: true }, { bucketId: "3p-weekly", window: "weekly", resetTime: FUTURE, disabled: "true" }] }] };
    const fake = (async (input: string | URL | Request) => (String(input).endsWith(":retrieveUserQuotaSummary") ? json(summary) : json({ buckets: [] }))) as unknown as typeof fetch;
    const bare = await fetchGeminiUsage(cred, fake, () => T0);
    // No figure at all: the reading is "unavailable" with no windows, so nothing reads as full.
    expect(bare.status).toBe("unavailable");
    expect(bare.windows).toEqual([]);
    for (const model of ["gemini-4-neon", "claude-sonnet-5-5", "gemini-argon-1"]) expect(utilisationOf(usageForModel(bare, model)) ?? 0).toBeLessThan(100);
    const gemini: GatewayApp = { name: "g", owner: "o", namespace: "n", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" } as GatewayApp;
    const deps = { usageFor: async () => bare, poolMembers: async () => ["a", "b"] };
    for (const model of ["gemini-4-neon", "claude-sonnet-5-5", "gemini-argon-1"]) expect(await pickIdentity(gemini, deps, undefined, model)).toEqual({ identity: expect.any(String) });
    expect(await pickIdentity({ ...gemini, target: { kind: "pin", identity: "a" } }, deps, undefined, "claude-sonnet-5-5")).toEqual({ identity: "a" });
  });

  test("a bucket id found at two depths is one window", () => {
    const out = parseQuotaSummary({ buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: FUTURE }], quota: { buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: FUTURE }, { bucketId: "gemini-weekly", remainingFraction: 0.2, resetTime: FUTURE }] } }, T0)!;
    expect(out.map((b) => b.id)).toEqual(["gemini-5h", "gemini-weekly"]);
    // A stated figure wins over an unknown copy of the same id.
    const mixed = parseQuotaSummary({ buckets: [{ bucketId: "gemini-weekly", resetTime: FUTURE, unlimited: true }], quota: { buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.2, resetTime: FUTURE }] } }, T0)!;
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.remaining).toBe(0.2);
    // A stated figure wins over an inferred zero in either order.
    const inferredFirst = parseQuotaSummary({ buckets: [{ bucketId: "gemini-weekly", resetTime: FUTURE }], quota: { buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.6, resetTime: FUTURE }] } }, T0)!;
    expect(inferredFirst).toHaveLength(1);
    expect(inferredFirst[0]!.remaining).toBe(0.6);
    const statedFirst = parseQuotaSummary({ buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.6, resetTime: FUTURE }], quota: { buckets: [{ bucketId: "gemini-weekly", resetTime: FUTURE }] } }, T0)!;
    expect(statedFirst).toHaveLength(1);
    expect(statedFirst[0]!.remaining).toBe(0.6);
    // When both copies state a figure, the lowest remaining share wins regardless of order.
    const highFirst = parseQuotaSummary({ buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.8, resetTime: FUTURE }], quota: { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.2, resetTime: FUTURE }] } }, T0)!;
    expect(highFirst).toHaveLength(1);
    expect(highFirst[0]!.remaining).toBe(0.2);
    const lowFirst = parseQuotaSummary({ buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.2, resetTime: FUTURE }], quota: { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.8, resetTime: FUTURE }] } }, T0)!;
    expect(lowFirst).toHaveLength(1);
    expect(lowFirst[0]!.remaining).toBe(0.2);
  });

  test("the shape log never shows a map key that is not a plain identifier", () => {
    const shape = jsonShape({ users: { "someone@example.test": { level: 3 }, "id-0123456789": { level: 4 } }, ok_key: 1, [`k${"x".repeat(60)}`]: 1 });
    expect(shape.join(" ")).not.toContain("someone");
    expect(shape.join(" ")).not.toContain("0123456789");
    expect(shape).toContain("ok_key:number");
    expect(shape).toContain("users.<key>.level:number");
    expect(shape).toContain("<key>:number");
  });

  test("a window name is read from whole tokens only", () => {
    const win = (id: string, window?: string) => parseQuotaSummary({ buckets: [{ bucketId: id, ...(window ? { window } : {}), remainingFraction: 0.5 }] }, T0)![0]!.window;
    expect(win("gemini-1680")).toBe("");
    expect(win("gemini-x", "168")).toBe("168");
    expect(win("gemini-fivefold")).toBe("");
    expect(win("gemini-x", "SEVEN7D")).toBe("SEVEN7D");
    expect(win("gemini-x", "five")).toBe("5h");
    expect(win("gemini-x", "FIVE_HOURS")).toBe("5h");
    expect(win("gemini-x", "WINDOW_5H")).toBe("5h");
    expect(win("gemini-x", "5 hours")).toBe("5h");
    expect(win("gemini-x", "7d")).toBe("weekly");
    expect(win("gemini-x", "168h")).toBe("weekly");
    expect(win("3p-weekly")).toBe("weekly");
    expect(win("gemini-5h")).toBe("5h");
    expect(win("gemini-x", "WEEKLY")).toBe("weekly");
  });

  test("an epoch string uses the same seconds or milliseconds cut-off as a number", () => {
    const at = (resetTime: unknown) => parseQuotaSummary({ buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5, resetTime }] }, T0)![0]!.resetsAt;
    expect(at("99999999999")).toBe(new Date(99_999_999_999_000).toISOString());
    expect(at(99_999_999_999)).toBe(new Date(99_999_999_999_000).toISOString());
    expect(at("100000000000")).toBe(new Date(100_000_000_000).toISOString());
    expect(at(100_000_000_000)).toBe(new Date(100_000_000_000).toISOString());
    expect(at("1795972986")).toBe("2026-11-29T17:23:06.000Z");
    expect(at("1795972986000")).toBe("2026-11-29T17:23:06.000Z");
  });

  test("a per-model window matches its own model id and no other that merely contains it", () => {
    expect(scopedModelMatches("gemini-4-neon", "gemini-4-neon")).toBe(true);
    expect(scopedModelMatches("gemini-4-neon", "models/Gemini-4-Neon")).toBe(true);
    expect(scopedModelMatches("gemini-4", "gemini-4-neon")).toBe(false);
    expect(scopedModelMatches("gemini-4-neon", "gemini-4-neon-lite")).toBe(false);
    expect(scopedModelMatches("claude-sonnet-5-5", "claude-sonnet-5-5-thinking")).toBe(false);
    // A display name (including uppercase hyphenated names) matches by containment, not as an exact model id.
    expect(scopedModelMatches("GPT-4", "gpt-4o")).toBe(true);
    expect(scopedModelMatches("Opus-5", "claude-opus-5-5")).toBe(true);
    expect(scopedModelMatches("Fable", "claude-fable-5-2")).toBe(true);
  });
});
