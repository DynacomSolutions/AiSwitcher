import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { isLimitFailure, resetFromText } from "../../src/acp/limit-snooze.ts";
import { createGatewayApp, isSubscriptionUsageBody, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { RESET_SETTLE_BUFFER_SEC } from "../../src/gateway/native-limit.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { GATEWAY_PROVIDERS, type ApiStyle, type GatewayApp, type GatewayProvider } from "../../src/gateway/types.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";

/**
 * Cross-provider usage-limit format contract (all `GATEWAY_PROVIDERS`) and Kimi upstream 429 regression tests.
 *
 * Every provider in `GATEWAY_PROVIDERS` must return a 429 with `retry-after`, the standard `You've hit your ... limit`
 * text with ICT/UK local reset times, and a trailing `Resets at <ISO>Z.` timestamp that `ais __acp_relay`
 * (`isLimitFailure` + `resetFromText`) parses to the exact buffered reset instant, both on gateway-originated pool
 * exhaustion and when upstream returns a raw usage-limit 429 lacking `Resets at <ISO>Z.`.
 */

const GUARANTEED_LIMIT_FORMAT = /^You've hit your .+ limit \(.+; resets .+\)\. Resets at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\.$/;

const NOW_ISO = "2026-12-08T00:00:00.000Z";
let savedLocalLlmUrl: string | undefined;
beforeAll(() => {
  savedLocalLlmUrl = process.env.AIS_LOCAL_LLM_URL;
  process.env.AIS_LOCAL_LLM_URL = "http://localllm.example.invalid:8080/v1";
});
afterAll(() => {
  if (savedLocalLlmUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlmUrl;
});
const NOW_MS = Date.parse(NOW_ISO);
const WEEK_RESET_ISO = "2026-12-11T03:30:00.000Z";
const WEEK_RESET_MS = Date.parse(WEEK_RESET_ISO);
const BUFFERED_RESET_MS = WEEK_RESET_MS + RESET_SETTLE_BUFFER_SEC * 1000;
const EXPECTED_RETRY_AFTER = Math.floor((BUFFERED_RESET_MS - NOW_MS) / 1000);

const KIMI_RAW_WEEKLY_MESSAGE =
  "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/settings/subscription";

const KIMI_RAW_429_BODY = JSON.stringify({
  error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE },
});

interface ProviderContractCase {
  style: ApiStyle;
  path: string;
  body: string;
  contentType: string;
  headers?: Record<string, string>;
  /** Fresh usage reading at or below `utilization` with the known weekly reset. */
  usage: (utilization: number, capturedAt: string) => PoolUsage;
  /** Raw upstream 429 usage-limit response lacking `Resets at <ISO>Z.`. */
  rawUpstream429: () => Response;
  /** Extra credential fields required by the adapter (e.g. region for Bedrock, projectId for Gemini). */
  credExtra?: Record<string, string>;
}

const standardUsage = (utilization: number, capturedAt: string): PoolUsage => ({
  status: "live",
  maxUtilization: utilization,
  capturedAt,
  windows: [{ label: "week", utilization, resetsAt: WEEK_RESET_ISO }],
});

const rawJson429 = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json" } });

/** Exhaustive over `GATEWAY_PROVIDERS`: adding a provider without adding a contract entry fails typecheck. */
const CONTRACT_CASES: Record<GatewayProvider, ProviderContractCase> = {
  claude: {
    style: "anthropic",
    path: "/v1/messages",
    body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ type: "error", error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  codex: {
    style: "openai",
    path: "/v1/responses",
    body: JSON.stringify({ model: "gpt-6.2-sol", input: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "usage_limit_reached", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  kimi: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => new Response(KIMI_RAW_429_BODY, { status: 429, headers: { "content-type": "application/json" } }),
  },
  grok: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "grok-4", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  zai: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "glm-5", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  opencode: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "opencode-go", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  gemini: {
    style: "gemini",
    path: "/v1internal:streamGenerateContent?alt=sse",
    body: JSON.stringify({
      project: "SYNTHETIC_FIXTURE-cached-project",
      model: "models/gemini-4-neon-medium",
      request: { contents: [] },
    }),
    contentType: "application/json",
    usage: (utilization, capturedAt) => ({
      status: "live",
      maxUtilization: utilization,
      capturedAt,
      windows: [{ label: "seven-day", utilization, resetsAt: WEEK_RESET_ISO, model: "Gemini" }],
    }),
    rawUpstream429: () =>
      rawJson429({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: KIMI_RAW_WEEKLY_MESSAGE,
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", domain: "cloudcode-pa.googleapis.com", metadata: {} }],
        },
      }),
    credExtra: { projectId: "SYNTHETIC_FIXTURE-member-project" },
  },
  subq: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "subq-model", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  bedrock: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "anthropic.claude-sonnet-4-5-v1:0", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ message: KIMI_RAW_WEEKLY_MESSAGE }),
    credExtra: { region: "us-east-1" },
  },
  grokbuild: {
    style: "cursor",
    path: "/agent.v1.AgentService/RunSSE",
    body: "{}",
    contentType: "application/json",
    headers: { "x-request-id": "req-contract-SYNTHETIC_FIXTURE" },
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ code: "resource_exhausted", message: KIMI_RAW_WEEKLY_MESSAGE }),
  },
  localllm: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "qwen3-14b-abliterated", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
  basalt: {
    style: "openai",
    path: "/v1/chat/completions",
    body: JSON.stringify({ model: "qwen4-35b-a3b-uncensored", messages: [] }),
    contentType: "application/json",
    usage: standardUsage,
    rawUpstream429: () => rawJson429({ error: { type: "rate_limit_error", message: KIMI_RAW_WEEKLY_MESSAGE } }),
  },
};

function extractErrorMessage(style: ApiStyle, parsed: unknown): string {
  const obj = parsed as { message?: unknown; error?: { message?: unknown } };
  const msg = style === "cursor" ? obj.message : obj.error?.message;
  if (typeof msg !== "string") throw new Error(`Expected string error message for style=${style}, got ${JSON.stringify(parsed)}`);
  return msg;
}

function assertGuaranteedLimitResponse(res: Response, style: ApiStyle, parsed: unknown, nowMs: number, expectedResetMs: number): string {
  expect(res.status).toBe(429);
  const retryAfter = Number(res.headers.get("retry-after"));
  expect(Number.isFinite(retryAfter)).toBe(true);
  expect(retryAfter).toBe(Math.max(1, Math.floor((expectedResetMs - nowMs) / 1000)));
  const message = extractErrorMessage(style, parsed);
  expect(message).toMatch(GUARANTEED_LIMIT_FORMAT);
  expect(isLimitFailure({ text: message, status: 429 })).toBe(true);
  expect(resetFromText(message, nowMs)?.getTime()).toBe(expectedResetMs);
  return message;
}

describe("cross-provider usage-limit format contract (all GATEWAY_PROVIDERS)", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let clock: number;
  let readings: Record<string, PoolUsage | undefined>;
  let members: string[];
  let seen: string[];
  let upstreamHandler: (member: string) => Response;
  let activeCredExtra: Record<string, string> | undefined;

  const makeDeps = (): GatewayDeps => ({
    store,
    ledger,
    creds: {
      get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}`, ...(activeCredExtra ?? {}) }),
      refreshAfter401: async () => {
        throw new Error("unused");
      },
    } as unknown as GatewayDeps["creds"],
    usageFor: async (_p, id) => readings[id],
    poolMembers: async () => members,
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
    }) as typeof fetch,
    now: () => new Date(clock),
    metrics: noopMetrics,
    log: () => {},
  });

  const registerApp = async (app: GatewayApp): Promise<string> => {
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW_ISO });
    return t.token;
  };

  beforeEach(() => {
    clock = NOW_MS;
    readings = {};
    members = ["member-a", "member-b"];
    seen = [];
    activeCredExtra = undefined;
    upstreamHandler = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const member = (req.headers.get("authorization") ?? "").replace("Bearer tok-", "");
        seen.push(member);
        await req.arrayBuffer();
        return upstreamHandler(member);
      },
    });
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 10000, flushMs: 3_600_000 });
  });

  afterEach(async () => {
    await upstream.stop(true);
    await ledger.close();
  });

  test("contract covers every provider in GATEWAY_PROVIDERS with no omissions", () => {
    expect(Object.keys(CONTRACT_CASES).sort()).toEqual([...GATEWAY_PROVIDERS].sort());
  });

  for (const provider of GATEWAY_PROVIDERS) {
    const spec = CONTRACT_CASES[provider];

    test(`${provider}: gateway-originated pool exhaustion emits guaranteed limit format and buffered reset`, async () => {
      activeCredExtra = spec.credExtra;
      readings = {
        "member-a": spec.usage(100, NOW_ISO),
        "member-b": spec.usage(100, NOW_ISO),
      };
      const appName = `contract-pool-${provider}`;
      const token = await registerApp({
        name: appName,
        owner: "o",
        namespace: "agents", consumer: "agents",
        provider,
        style: spec.style,
        target: { kind: "pool" },
        reservePercent: 90,
        state: "active",
        createdAt: NOW_ISO,
      });
      const gw = createGatewayApp(makeDeps());
      const cliUa =
        provider === "claude"
          ? "claude-cli/2.1.321"
          : provider === "codex"
            ? "codex_cli_rs/0.167.0"
            : provider === "gemini"
              ? "antigravity/cli/1.5.20"
              : provider === "grok"
                ? "grok-shell/1.0.79"
                : provider === "kimi"
                  ? "kimi-code-cli/0.26.0"
                  : undefined;
      const res = await gw.request(`http://gw.test/${appName}${spec.path}`, {
        method: "POST",
        body: spec.body,
        headers: { authorization: `Bearer ${token}`, "content-type": spec.contentType, ...(cliUa ? { "user-agent": cliUa } : {}), ...(spec.headers ?? {}) },
      });
      expect(seen).toEqual([]);
      assertGuaranteedLimitResponse(res, spec.style, await res.json(), NOW_MS, BUFFERED_RESET_MS);
    });

    test(`${provider}: raw upstream 429 usage-limit passthrough wraps with guaranteed limit format and buffered reset`, async () => {
      activeCredExtra = spec.credExtra;
      readings = {
        "member-a": spec.usage(80, NOW_ISO),
        "member-b": spec.usage(85, NOW_ISO),
      };
      upstreamHandler = () => spec.rawUpstream429();
      const appName = `contract-up-${provider}`;
      const token = await registerApp({
        name: appName,
        owner: "o",
        namespace: "agents", consumer: "agents",
        provider,
        style: spec.style,
        target: { kind: "pool" },
        state: "active",
        createdAt: NOW_ISO,
      });
      const gw = createGatewayApp(makeDeps());
      const cliUa =
        provider === "claude"
          ? "claude-cli/2.1.321"
          : provider === "codex"
            ? "codex_cli_rs/0.167.0"
            : provider === "gemini"
              ? "antigravity/cli/1.5.20"
              : provider === "grok"
                ? "grok-shell/1.0.79"
                : provider === "kimi"
                  ? "kimi-code-cli/0.26.0"
                  : undefined;
      const res = await gw.request(`http://gw.test/${appName}${spec.path}`, {
        method: "POST",
        body: spec.body,
        headers: { authorization: `Bearer ${token}`, "content-type": spec.contentType, ...(cliUa ? { "user-agent": cliUa } : {}), ...(spec.headers ?? {}) },
      });
      expect(seen.length).toBeGreaterThan(0);
      assertGuaranteedLimitResponse(res, spec.style, await res.json(), NOW_MS, BUFFERED_RESET_MS);
    });
  }

  describe("Kimi exact production upstream 429 scenarios", () => {
    const kimiPoolApp = (style: "openai" | "anthropic" = "openai"): GatewayApp => ({
      name: `kimi-pool-${style}`,
      owner: "o",
      namespace: "agents", consumer: "agents",
      provider: "kimi",
      style,
      target: { kind: "pool" },
      state: "active",
      createdAt: NOW_ISO,
    });

    const kimiPinApp = (style: "openai" | "anthropic" = "openai"): GatewayApp => ({
      name: `kimi-pin-${style}`,
      owner: "o",
      namespace: "agents", consumer: "agents",
      provider: "kimi",
      style,
      target: { kind: "pin", identity: "member-a" },
      state: "active",
      createdAt: NOW_ISO,
    });

    test("isSubscriptionUsageBody detects Kimi's exact weekly 429 text and ignores burst rate limits", () => {
      const enc = (s: string) => new TextEncoder().encode(s);
      expect(isSubscriptionUsageBody(enc(KIMI_RAW_429_BODY))).toBe(true);
      expect(isSubscriptionUsageBody(enc(JSON.stringify({ error: { type: "rate_limit_error", message: "slow down" } })))).toBe(false);
      expect(isSubscriptionUsageBody(enc(JSON.stringify({ error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" } })))).toBe(false);
      expect(isSubscriptionUsageBody(enc(JSON.stringify({ code: "resource_exhausted", message: "Cursor rate limit reached" })))).toBe(false);
    });

    test("Kimi pool quota_probe receiving raw weekly 429 returns formatted weekly limit with Resets at and retry-after", async () => {
      members = ["member-a"];
      // Stale reading allows a quota_probe after the 5-minute probe interval while still providing the weekly reset.
      readings = {
        "member-a": {
          status: "rate-limited",
          stale: true,
          maxUtilization: 100,
          capturedAt: NOW_ISO,
          windows: [
            { label: "session (5h)", utilization: 50, resetsAt: "2026-12-08T05:00:00.000Z" },
            { label: "week", utilization: 100, resetsAt: WEEK_RESET_ISO },
          ],
        },
      };
      upstreamHandler = () => new Response(KIMI_RAW_429_BODY, { status: 429, headers: { "content-type": "application/json" } });
      const app = kimiPoolApp("openai");
      const token = await registerApp(app);
      const gw = createGatewayApp(makeDeps());

      // First call hits upstream, gets Kimi's exact raw 429, holds member-a, and returns formatted weekly limit.
      const res1 = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(seen).toEqual(["member-a"]);
      const msg1 = assertGuaranteedLimitResponse(res1, "openai", await res1.json(), NOW_MS, BUFFERED_RESET_MS);
      expect(msg1).toContain("You've hit your weekly limit");

      // Advance past the 5-minute quota_probe interval so a quota_probe fires against upstream again.
      clock += 6 * 60_000;
      const res2 = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(seen).toEqual(["member-a", "member-a"]);
      const msg2 = assertGuaranteedLimitResponse(res2, "openai", await res2.json(), clock, BUFFERED_RESET_MS);
      expect(msg2).toContain("You've hit your weekly limit");
      expect(Number(res2.headers.get("retry-after"))).toBe(EXPECTED_RETRY_AFTER - 6 * 60);
    });

    test("Kimi pool fails over to second member when first returns Kimi's exact weekly 429", async () => {
      readings = {
        "member-a": standardUsage(40, NOW_ISO),
        "member-b": standardUsage(60, NOW_ISO),
      };
      upstreamHandler = (member) =>
        member === "member-a"
          ? new Response(KIMI_RAW_429_BODY, { status: 429, headers: { "content-type": "application/json" } })
          : new Response(JSON.stringify({ id: "chatcmpl_ok", choices: [] }), { status: 200, headers: { "content-type": "application/json" } });
      const app = kimiPoolApp("openai");
      const token = await registerApp(app);
      const gw = createGatewayApp(makeDeps());

      const res = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(res.status).toBe(200);
      expect(seen).toEqual(["member-a", "member-b"]);
    });

    test("pinned Kimi app receiving raw weekly 429 with known weekly reset returns formatted weekly limit with Resets at", async () => {
      readings = { "member-a": standardUsage(80, NOW_ISO) };
      upstreamHandler = () => new Response(KIMI_RAW_429_BODY, { status: 429, headers: { "content-type": "application/json" } });
      const app = kimiPinApp("anthropic");
      const token = await registerApp(app);
      const gw = createGatewayApp(makeDeps());

      const res = await gw.request(`http://gw.test/${app.name}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(seen).toEqual(["member-a"]);
      const msg = assertGuaranteedLimitResponse(res, "anthropic", await res.json(), NOW_MS, BUFFERED_RESET_MS);
      expect(msg).toContain("You've hit your weekly limit");
    });

    test("pinned Kimi app passes through raw 429 unchanged when it already carries a valid Resets at timestamp", async () => {
      readings = { "member-a": standardUsage(80, NOW_ISO) };
      const own = JSON.stringify({
        error: {
          type: "rate_limit_error",
          message: "You've hit your weekly limit (provider reset). Resets at 2026-12-11T03:30:00.000Z.",
        },
      });
      upstreamHandler = () => new Response(own, { status: 429, headers: { "content-type": "application/json" } });
      const app = kimiPinApp("openai");
      const token = await registerApp(app);
      const gw = createGatewayApp(makeDeps());

      const res = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(res.status).toBe(429);
      expect(await res.text()).toBe(own);
    });

    test("pinned Kimi app passes through non-limit burst 429 and unknown-reset 429 unchanged", async () => {
      const burst = JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests, slow down" } });
      readings = { "member-a": standardUsage(10, NOW_ISO) };
      upstreamHandler = () => new Response(burst, { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } });
      const app = kimiPinApp("openai");
      const token = await registerApp(app);
      const gw = createGatewayApp(makeDeps());

      const burstRes = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(burstRes.status).toBe(429);
      expect(await burstRes.text()).toBe(burst);
      expect(burstRes.headers.get("retry-after")).toBe("5");

      // With no usage reading (info.guessed === true), a pinned raw 429 is not rewritten into a guessed 5-minute reset.
      readings = { "member-a": undefined };
      upstreamHandler = () => new Response(KIMI_RAW_429_BODY, { status: 429, headers: { "content-type": "application/json" } });
      const unknownRes = await gw.request(`http://gw.test/${app.name}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "kimi-code-cli/0.26.0" },
      });
      expect(unknownRes.status).toBe(429);
      expect(await unknownRes.text()).toBe(KIMI_RAW_429_BODY);
    });
  });
});
