import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGatewayUsageSection, loadGatewayIdentityUsage, loadGatewayModelUsage, loadGatewayUsage, mapGatewayIdentityUsage, mapGatewayModelUsage, mapGatewayUsage } from "../../src/gateway/usage-view.ts";

describe("mapGatewayUsage", () => {
  test("sorts by tokens, drops malformed rows, clamps bad numbers", () => {
    const rows = mapGatewayUsage({
      usage: [
        { app: "b", provider: "claude", days: 7, tokens: 10 },
        { app: "a", provider: "codex", days: 7, tokens: 900 },
        { provider: "x", tokens: 5 },
        { app: "c", provider: "grok", days: 7, tokens: "nope" },
        null,
      ],
    });
    expect(rows.map((r) => [r.app, r.tokens])).toEqual([["a", 900], ["b", 10], ["c", 0]]);
  });
  test("non-object or missing usage maps to no rows", () => {
    expect(mapGatewayUsage(null)).toEqual([]);
    expect(mapGatewayUsage({})).toEqual([]);
    expect(mapGatewayUsage({ usage: "x" })).toEqual([]);
  });
});

describe("formatGatewayUsageSection", () => {
  test("empty when gateway is not configured", () => {
    expect(formatGatewayUsageSection({ configured: false, rows: [] })).toBe("");
  });
  test("table with a Gateway apps heading", () => {
    const out = formatGatewayUsageSection({ configured: true, rows: [{ app: "e2e-claude", consumer: "e2e", provider: "claude", days: 7, tokens: 1234 }] });
    expect(out).toContain("Gateway apps");
    expect(out).toContain("e2e-claude");
    expect(out).toContain("1,234");
    expect(out).toContain("TOKENS (7d)");
  });
  test("states the error and the empty case", () => {
    expect(formatGatewayUsageSection({ configured: true, rows: [], error: "admin unreachable" })).toContain("unavailable: admin unreachable");
    expect(formatGatewayUsageSection({ configured: true, rows: [] })).toContain("no gateway apps");
  });
});

describe("loadGatewayUsage", () => {
  const secrets = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "gwuv-"));
    const p = join(dir, "secrets");
    writeFileSync(p, body);
    return p;
  };
  test("not configured without url and token", async () => {
    const saved = [process.env.AIS_GATEWAY_ADMIN_URL, process.env.AIS_GATEWAY_ADMIN_TOKEN];
    delete process.env.AIS_GATEWAY_ADMIN_URL;
    delete process.env.AIS_GATEWAY_ADMIN_TOKEN;
    try {
      expect(await loadGatewayUsage(7, { secretsPath: secrets("") })).toEqual({ configured: false, rows: [] });
    } finally {
      if (saved[0] !== undefined) process.env.AIS_GATEWAY_ADMIN_URL = saved[0];
      if (saved[1] !== undefined) process.env.AIS_GATEWAY_ADMIN_TOKEN = saved[1];
    }
  });
  test("calls /usage with bearer token and maps rows", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fake = (async (u: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(u), auth: new Headers(init?.headers).get("authorization") };
      return new Response(JSON.stringify({ usage: [{ app: "a", provider: "claude", days: 3, tokens: 5 }] }));
    }) as unknown as typeof fetch;
    const view = await loadGatewayUsage(3, { fetch: fake, secretsPath: secrets("AIS_GATEWAY_ADMIN_URL=http://x:1/\nAIS_GATEWAY_ADMIN_TOKEN=tok\n") });
    expect(seen).toEqual({ url: "http://x:1/usage?days=3", auth: "Bearer tok" });
    expect(view.rows).toEqual([{ app: "a", consumer: "a", provider: "claude", days: 3, tokens: 5 }]);
  });
  test("failures become a short error without the token", async () => {
    const path = secrets("AIS_GATEWAY_ADMIN_URL=http://x:1\nAIS_GATEWAY_ADMIN_TOKEN=sekrit\n");
    const down = (async () => { throw new Error("connect sekrit"); }) as unknown as typeof fetch;
    const bad = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const a = await loadGatewayUsage(1, { fetch: down, secretsPath: path });
    const b = await loadGatewayUsage(1, { fetch: bad, secretsPath: path });
    expect(a.error).toBe("admin unreachable");
    expect(b.error).toBe("admin answered 401");
    expect(JSON.stringify([a, b])).not.toContain("sekrit");
  });
});

describe("gateway identity usage", () => {
  const secretsFile = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "gwiu-"));
    const p = join(dir, "secrets");
    writeFileSync(p, body);
    return p;
  };
  const creds = "AIS_GATEWAY_ADMIN_URL=http://gw.invalid/\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_token\n";
  test("maps rows and drops malformed ones", () => {
    expect(mapGatewayIdentityUsage({ identities: [{ provider: "claude", identity: "m1", app: "x", inputTokens: 5, estCostUsd: -1 }, { provider: "claude" }] })).toEqual([
      { provider: "claude", identity: "m1", app: "x", inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0 },
    ]);
    expect(mapGatewayIdentityUsage(null)).toEqual([]);
  });
  test("requests /usage/identities with since and reports failures as short errors", async () => {
    let url = "";
    const since = new Date("2026-11-06T00:00:00.000Z");
    const okView = await loadGatewayIdentityUsage(since, {
      secretsPath: secretsFile(creds),
      fetch: (async (u: string) => ((url = u), Response.json({ identities: [] }))) as unknown as typeof fetch,
    });
    expect(okView).toEqual({ configured: true, rows: [] });
    expect(url).toBe("http://gw.invalid/usage/identities?since=2026-11-06T00%3A00%3A00.000Z");
    const old = await loadGatewayIdentityUsage(since, { secretsPath: secretsFile(creds), fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
    expect(old.error).toContain("older version");
    const down = await loadGatewayIdentityUsage(since, { secretsPath: secretsFile(creds), fetch: (async () => { throw new Error("x"); }) as unknown as typeof fetch });
    expect(down.error).toBe("admin unreachable");
  });
});

describe("gateway model usage", () => {
  const secretsFile = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "gwmu-"));
    const p = join(dir, "secrets");
    writeFileSync(p, body);
    return p;
  };
  const creds = "AIS_GATEWAY_ADMIN_URL=http://gw.invalid/\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_token\n";
  test("maps rows, keeps a null model, drops malformed ones and clamps bad numbers", () => {
    expect(mapGatewayModelUsage({
      models: [
        { provider: "claude", identity: "m1", app: "x", model: "sonnet", inputTokens: 5, estCostUsd: -1, firstTs: "2026-11-06T00:00:00.000Z", lastTs: "2026-11-06T01:00:00.000Z" },
        { provider: "claude", identity: "m1", app: "x", inputTokens: 2 },
        { provider: "claude" },
      ],
    })).toEqual([
      { provider: "claude", identity: "m1", app: "x", model: "sonnet", inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0, firstTs: "2026-11-06T00:00:00.000Z", lastTs: "2026-11-06T01:00:00.000Z" },
      { provider: "claude", identity: "m1", app: "x", model: null, inputTokens: 2, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0 },
    ]);
    expect(mapGatewayModelUsage({
      models: [
        { provider: "claude", identity: "m1", app: "x", model: null, routeKind: "model", requests: 2 },
        { provider: "claude", identity: "m1", app: "x", model: null, routeKind: "side", requests: 1 },
        { provider: "claude", identity: "m1", app: "x", model: null, routeKind: null, requests: 1 },
        { provider: "claude", identity: "m1", app: "x", model: null, routeKind: "bogus", requests: 1 },
      ],
    }).map((r) => r.routeKind)).toEqual(["model", "side", null, undefined]);
    expect(mapGatewayModelUsage(null)).toEqual([]);
    expect(mapGatewayModelUsage({ models: "x" })).toEqual([]);
  });
  test("requests /usage/models and the daily route with one fixed since and the zone, and maps both", async () => {
    const urls: string[] = [];
    const now = new Date("2026-11-20T10:00:00.000Z");
    const sinceIso = new Date(now.getTime() - 90 * 86400_000 + 60_000).toISOString();
    const okView = await loadGatewayModelUsage(90, {
      secretsPath: secretsFile(creds),
      zone: "Asia/Bangkok",
      now: () => now,
      fetch: (async (u: string) => {
        urls.push(u);
        return Response.json(u.includes("/daily")
          ? { days: [{ day: "2026-11-19", provider: "claude", identity: "m1", model: null, inputTokens: 3, outputTokens: 1, requests: 1 }, { day: "bad", provider: "claude", identity: "m1" }] }
          : { models: [] });
      }) as unknown as typeof fetch,
    });
    expect(urls.sort()).toEqual([
      `http://gw.invalid/usage/models/daily?since=${encodeURIComponent(sinceIso)}&tz=Asia%2FBangkok`,
      `http://gw.invalid/usage/models?since=${encodeURIComponent(sinceIso)}`,
    ].sort());
    expect(okView).toMatchObject({ configured: true, rows: [], dailyZone: "Asia/Bangkok" });
    expect(okView.daily).toEqual([{ day: "2026-11-19", provider: "claude", identity: "m1", model: null, inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 1 }]);
  });
  test("byApp asks the daily route for by=app and maps the app and consumer; the default read sends no by", async () => {
    const urls: string[] = [];
    const daily = { days: [{ day: "2026-11-19", provider: "claude", identity: "m1", app: "t3-claude-m1", consumer: "t3", model: "sonnet", inputTokens: 3, outputTokens: 1, requests: 1 }] };
    const fetchFake = (async (u: string) => { urls.push(u); return Response.json(u.includes("/daily") ? daily : { models: [] }); }) as unknown as typeof fetch;
    const by = await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: fetchFake, byApp: true });
    expect(urls.find((u) => u.includes("/daily"))).toContain("&by=app");
    expect(by.daily?.[0]).toMatchObject({ app: "t3-claude-m1", consumer: "t3", inputTokens: 3 });
    urls.length = 0;
    await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: fetchFake });
    expect(urls.find((u) => u.includes("/daily"))).not.toContain("by=");
  });
  test("a failed daily route keeps the totals and names the reason; a failed totals route is the error", async () => {
    const onlyTotals = async (u: string) => (u.includes("/daily") ? new Response("", { status: 404 }) : Response.json({ models: [] }));
    const partial = await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: onlyTotals as unknown as typeof fetch });
    expect(partial).toEqual({ configured: true, rows: [], dailyError: "gateway admin has no per-day usage yet (older version)" });
    const old = await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
    expect(old.error).toContain("older version");
    const down = await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: (async () => { throw new Error("x"); }) as unknown as typeof fetch });
    expect(down.error).toBe("admin unreachable");
    const bad = await loadGatewayModelUsage(90, { secretsPath: secretsFile(creds), fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch });
    expect(bad.error).toBe("admin answered 401");
    expect(JSON.stringify([old, down, bad])).not.toContain("SYNTHETIC_FIXTURE_token");
  });
  test("not configured without url and token", async () => {
    const saved = [process.env.AIS_GATEWAY_ADMIN_URL, process.env.AIS_GATEWAY_ADMIN_TOKEN];
    delete process.env.AIS_GATEWAY_ADMIN_URL;
    delete process.env.AIS_GATEWAY_ADMIN_TOKEN;
    try {
      expect(await loadGatewayModelUsage(90, { secretsPath: secretsFile("") })).toEqual({ configured: false, rows: [] });
    } finally {
      if (saved[0] !== undefined) process.env.AIS_GATEWAY_ADMIN_URL = saved[0];
      if (saved[1] !== undefined) process.env.AIS_GATEWAY_ADMIN_TOKEN = saved[1];
    }
  });
});
