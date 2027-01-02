import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { parseUsageBody, validateClaudeUsageBody } from "../../src/identities/claude-usage-api.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { badTokenFingerprint, badTokenLogEntry, diagnoseBadToken, safeUserAgent } from "../../src/gateway/auth.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken, parseToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

const NOW = new Date("2026-11-02T10:00:00.000Z");

describe("Claude rate_limits and usage body validation (mo-wa4693)", () => {
  test("rejects non-objects, empty objects, and null windows even on HTTP 200", () => {
    for (const invalid of [
      null,
      undefined,
      "ok",
      42,
      [],
      {},
      { five_hour: null, seven_day: null },
      { five_hour: {}, seven_day: null },
      { five_hour: { utilization: "not-a-number" }, seven_day: null },
      { five_hour: { utilization: 12 }, seven_day: { resets_at: "2026-11-05T00:00:00Z" } },
      { five_hour: "bad", seven_day: { utilization: 10 } },
    ]) {
      expect(validateClaudeUsageBody(invalid).ok).toBe(false);
      expect(parseUsageBody(invalid, NOW.toISOString()).status).toBe("unavailable");
    }
  });

  test("rejects empty, null, array, or malformed rate_limits objects separately from valid windows", () => {
    const validWindows = { five_hour: { utilization: 15, resets_at: "2026-11-02T15:00:00Z" }, seven_day: { utilization: 25, resets_at: "2026-11-08T00:00:00Z" } };
    for (const badRateLimits of [
      null,
      undefined,
      [],
      {},
      "malformed",
      { five_hour: {} },
      { five_hour: { utilization: 10 }, seven_day: "bad" },
    ]) {
      const body = { ...validWindows, rate_limits: badRateLimits };
      const verdict = validateClaudeUsageBody(body);
      expect(verdict.ok).toBe(false);
      expect(parseUsageBody(body, NOW.toISOString()).status).toBe("unavailable");
    }
  });

  test("accepts valid five_hour/seven_day readings and well-formed rate_limits objects", () => {
    expect(validateClaudeUsageBody({ five_hour: { utilization: 10 }, seven_day: null })).toEqual({ ok: true });
    expect(validateClaudeUsageBody({ five_hour: null, seven_day: { utilization: 42 } })).toEqual({ ok: true });
    expect(validateClaudeUsageBody({
      five_hour: { utilization: 10 },
      seven_day: { utilization: 42 },
      rate_limits: { five_hour: { utilization: 10 }, seven_day: { utilization: 42 } },
    })).toEqual({ ok: true });
    expect(validateClaudeUsageBody({ limits: [{ kind: "session", percent: 20 }] })).toEqual({ ok: true });
  });
});

describe("pre-auth bad-token safe diagnostic logging (mo-wa4693)", () => {
  test("diagnoseBadToken classifies missing, unmatched gateway, malformed, and query tokens without leaking secrets", () => {
    const validShape = generateToken();
    const malformedSecret = "sk-ant-SYNTHETIC_FIXTURE-secret-value-99999";

    expect(diagnoseBadToken(new Request("http://gw.test/agents-claude/v1/messages"), "agents-claude")).toEqual({
      tokenState: "missing",
    });

    const unmatched = diagnoseBadToken(
      new Request("http://gw.test/agents-claude/v1/messages", { headers: { authorization: `Bearer ${validShape.token}` } }),
      "agents-claude",
    );
    expect(unmatched).toEqual({
      tokenState: "unmatched",
      tokenHeader: "authorization:bearer",
      tokenPrefix: validShape.prefix,
    });
    expect(JSON.stringify(unmatched)).not.toContain(parseToken(validShape.token)!.secret);

    const malformed = diagnoseBadToken(
      new Request("http://gw.test/agents-claude/v1/messages", { headers: { "x-api-key": malformedSecret } }),
      "agents-claude",
    );
    expect(malformed).toEqual({
      tokenState: "malformed",
      tokenHeader: "x-api-key",
      tokenFingerprint: badTokenFingerprint(malformedSecret),
    });
    expect(malformed.tokenFingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(malformed)).not.toContain(malformedSecret);

    expect(diagnoseBadToken(
      new Request("http://gw.test/agents-claude/v1/messages?token=SYNTHETIC_FIXTURE"),
      "agents-claude",
      { queryTokenRejected: true },
    )).toEqual({ tokenState: "query_token" });
  });

  test("safeUserAgent strips control chars, redacts embedded secrets, and caps length", () => {
    const tok = generateToken().token;
    const ua = safeUserAgent(`claude-cli/2.1.358\r\nAuthorization: Bearer ${tok} sk-ant-SYNTHETIC_FIXTURE_12345678`);
    expect(ua).toBeDefined();
    expect(ua).not.toContain("\r");
    expect(ua).not.toContain("\n");
    expect(ua).not.toContain(tok);
    expect(ua).not.toContain("SYNTHETIC_FIXTURE_12345678");
    expect(ua).toContain("[redacted]");
    expect(safeUserAgent("a".repeat(300))!.length).toBeLessThanOrEqual(120);
  });

  test("badTokenLogEntry emits structured JSON with safe fields only", () => {
    const tok = generateToken();
    const line = badTokenLogEntry({
      req: new Request("http://gw.test/agents-claude/api/oauth/usage?secret=SYNTHETIC_FIXTURE_QUERY", {
        method: "GET",
        headers: {
          authorization: `Bearer ${tok.token}`,
          "user-agent": "claude-cli/2.1.358 (external, cli)",
        },
      }),
      app: "agents-claude",
      provider: "claude",
      path: "/api/oauth/usage",
    });
    expect(line).not.toContain(parseToken(tok.token)!.secret);
    expect(line).not.toContain("SYNTHETIC_FIXTURE_QUERY");
    expect(JSON.parse(line)).toEqual({
      event: "auth_rejected",
      reason: "bad-token",
      app: "agents-claude",
      provider: "claude",
      http: 401,
      method: "GET",
      path: "/api/oauth/usage",
      client: "claude-cli",
      userAgent: "claude-cli/2.1.358 (external, cli)",
      tokenState: "unmatched",
      tokenHeader: "authorization:bearer",
      tokenPrefix: tok.prefix,
    });
  });
});

describe("gateway integration: Claude usage validation and bad-token logs (mo-wa4693)", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let reply: () => Response;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let usage: Record<string, PoolUsage | undefined>;
  let logs: string[];
  let authFailures: Array<[string, string | undefined]>;
  let deps: GatewayDeps;
  const tokens: Record<string, string> = {};

  async function addApp(name: string, provider: GatewayProvider, style: ApiStyle, extra: Partial<GatewayApp> = {}): Promise<void> {
    await store.putApp({ name, owner: "o", namespace: "agents", consumer: "agents", provider, style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...extra });
    const t = generateToken();
    await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
    tokens[name] = t.token;
  }

  beforeEach(async () => {
    logs = [];
    authFailures = [];
    usage = {};
    reply = () => new Response("{}", { headers: { "content-type": "application/json" } });
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => reply(),
    });
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    const metrics: GatewayMetrics = {
      ...noopMetrics,
      authFailure: (reason, app) => void authFailures.push([reason, app]),
    };
    deps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}`, accountId: "acct" }),
        refreshAfter401: async () => ({ identity: "a", accessToken: "x" }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p, identity) => usage[identity],
      poolMembers: async () => ["a", "b"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics,
      log: (line) => void logs.push(line),
    };
  });

  afterEach(async () => {
    await upstream.stop(true);
    await ledger.close();
  });

  test("pinned Claude usage rejects HTTP 200 with empty/malformed rate_limits and falls back to last-good cache", async () => {
    let t = NOW.getTime();
    deps.now = () => new Date(t);
    await addApp("agents-claude-pin", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    const gw = createGatewayApp(deps);
    const callUsage = () => gw.request("http://gw.test/agents-claude-pin/api/oauth/usage?cedar_ember=1", {
      method: "GET",
      headers: { authorization: `Bearer ${tokens["agents-claude-pin"]}`, "user-agent": "claude-cli/2.1.358" },
    });

    // Cold cache + HTTP 200 with empty rate_limits -> 503 usage_unavailable (not cached, not 200).
    reply = () => Response.json({ five_hour: { utilization: 10 }, rate_limits: {} });
    const badCold = await callUsage();
    expect(badCold.status).toBe(503);
    expect(badCold.headers.get("x-ais-gateway-error")).toBe("usage_unavailable");

    // Valid HTTP 200 populates the cache.
    const goodBody = { five_hour: { utilization: 22, resets_at: "2026-11-02T15:00:00Z" }, seven_day: { utilization: 40, resets_at: "2026-11-08T00:00:00Z" } };
    reply = () => Response.json(goodBody);
    const goodRes = await callUsage();
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toEqual(goodBody);

    // After fresh TTL expires, a malformed HTTP 200 falls back to last-good instead of overwriting it.
    t += 60_000;
    reply = () => Response.json({ five_hour: null, seven_day: null });
    const fallbackRes = await callUsage();
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toEqual(goodBody);
  });

  test("agents-claude pre-auth bad-token rejection logs safe diagnostic context and never leaks the secret", async () => {
    await addApp("agents-claude", "claude", "anthropic");
    const gw = createGatewayApp(deps);
    const wrongTok = generateToken();
    const wrongSecret = parseToken(wrongTok.token)!.secret;

    const res = await gw.request("http://gw.test/agents-claude/api/oauth/usage", {
      method: "GET",
      headers: {
        authorization: `Bearer ${wrongTok.token}`,
        "user-agent": "t3-limits-check/1.0",
      },
    });
    expect(res.status).toBe(401);
    expect(authFailures).toEqual([["bad-token", "agents-claude"]]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(wrongSecret);
    expect(JSON.parse(logs[0]!)).toEqual({
      event: "auth_rejected",
      reason: "bad-token",
      app: "agents-claude",
      provider: "claude",
      http: 401,
      method: "GET",
      path: "/api/oauth/usage",
      client: "t3-limits-check",
      userAgent: "t3-limits-check/1.0",
      tokenState: "unmatched",
      tokenHeader: "authorization:bearer",
      tokenPrefix: wrongTok.prefix,
    });
  });

  test("agents-claude pre-auth rejection with non-gateway token logs salted fingerprint only", async () => {
    await addApp("agents-claude", "claude", "anthropic");
    const gw = createGatewayApp(deps);
    const rawBad = "sk-ant-SYNTHETIC_FIXTURE-bad-key-1234";

    const res = await gw.request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": rawBad,
        "user-agent": "custom-poller/0.1",
      },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(rawBad);
    expect(JSON.parse(logs[0]!)).toEqual({
      event: "auth_rejected",
      reason: "bad-token",
      app: "agents-claude",
      provider: "claude",
      http: 401,
      method: "POST",
      path: "/v1/messages",
      client: "custom-poller",
      userAgent: "custom-poller/0.1",
      tokenState: "malformed",
      tokenHeader: "x-api-key",
      tokenFingerprint: badTokenFingerprint(rawBad),
    });
  });
});
