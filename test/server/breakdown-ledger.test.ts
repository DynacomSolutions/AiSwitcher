import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { clearBreakdownSeriesCache, readBreakdownSeries } from "../../src/cli/usage/breakdown-series.ts";
import type { ToolsDailyRow, ToolsDailyView } from "../../src/gateway/types.ts";
import { createApp } from "../../src/server/app.ts";
import { buildLedgerSeries } from "../../src/server/breakdown-ledger.ts";
import { loadGatewayToolsDaily, mapGatewayToolsDaily } from "../../src/server/gateway-tools.ts";

/** A dotted `<tool>.<name>` token, built here so no literal in this file looks like a host name. */
const tok = (tool: string, name: string): string => [tool, name].join(".");

const dirs: string[] = [];
afterEach(() => { clearBreakdownSeriesCache(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ais-breakdown-ledger-")); dirs.push(dir); return dir; };

const r = (over: Partial<ToolsDailyRow>): ToolsDailyRow => ({
  day: "2026-11-02", app: "web", provider: "claude", identity: "alpha", model: "claude-sonnet-4-5", kind: "conversation", name: "", requests: 1, toolCalls: 0, toolErrors: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, ...over,
});
const view: ToolsDailyView = {
  zone: "UTC", rolledThrough: "2026-11-04", toolDataFrom: "2026-11-02", truncated: false,
  rows: [
    r({ inputTokens: 100, cacheReadTokens: 20, requests: 2, outputTokens: 0, estCostUsd: 0.4 }),
    r({ kind: "tool", name: "Bash", requests: 1, toolCalls: 1, outputTokens: 4, estCostUsd: 0.01 }),
    r({ kind: "mcp", name: "mcp__srv__lookup", requests: 1, toolCalls: 1, outputTokens: 3, estCostUsd: 0.01 }),
    r({ kind: "mcp", name: "mcp__srv__other", requests: 1, toolCalls: 2, outputTokens: 1, estCostUsd: 0.01 }),
    r({ day: "2026-11-03", identity: "beta", inputTokens: 7, outputTokens: 2, estCostUsd: 0.05 }),
    r({ day: "2026-11-03", provider: "codex", identity: "carol", model: "gpt-5", inputTokens: 5, outputTokens: 5, estCostUsd: 0.02 }),
  ],
};

describe("buildLedgerSeries", () => {
  test("has the same keys as the transcript path, plus the ledger field, and never a building state", async () => {
    const files = await readBreakdownSeries({}, { root: scratch(), registries: async () => [] });
    const fileBody = files.body!;
    const body = buildLedgerSeries({}, view);
    // `generatedAt` and `zone` are optional on the file path (absent with no rollup); the ledger answer always has the zone.
    expect(Object.keys(body).sort()).toEqual([...new Set([...Object.keys(fileBody), "toolDataFrom", "zone"])].sort());
    expect(Object.keys(body.columns).sort()).toEqual(Object.keys(fileBody.columns).sort());
    expect(body.source).toBe("gateway-ledger");
    expect(fileBody.source).toBe("transcripts");
    expect(body.estimate).toBe(true);
    expect(body.attribution).toContain("lower bound");
    expect(body.toolDataFrom).toBe("2026-11-02");
    expect(body.complete).toBe(true);
    expect(body.identities.map((i) => i.state)).toEqual(["ready", "ready", "ready"]);
    expect(body.identities.map((i) => i.id)).toEqual(["claude.alpha", "claude.beta", "codex.carol"]);
    expect(body.zone).toBe("UTC");
    expect(body.grain).toBe("day");
  });

  test("columns add up to the raw rows by hand", () => {
    const body = buildLedgerSeries({ group: ["identity", "name", "model"] }, view);
    expect(body.totals).toMatchObject({ input: 100 + 7 + 5, output: 4 + 3 + 1 + 2 + 5, cacheRead: 20 });
    expect(body.totals.calls).toBe(2 + 1 + 1 + 2 + 1 + 1);
    expect(body.totals.costUsd).toBeCloseTo(0.4 + 0.01 * 3 + 0.05 + 0.02, 10);
    expect(body.rows).toBe(body.columns.day.length);
    // MCP rows fold to their server unless detail is asked: lookup and other become one mcp:srv row (calls 1 + 2).
    const mcp = body.names.indexOf("mcp:srv");
    expect(mcp).toBeGreaterThanOrEqual(0);
    const at = body.columns.name!.findIndex((n, i) => n === mcp && body.columns.day[i] === 0);
    expect(body.columns.calls[at]).toBe(3);
    expect(buildLedgerSeries({ detail: true }, view).names).toContain("mcp__srv__lookup");
    expect(body.names).toContain("conversation");
  });

  test("filters by identity, tool, day range, pool, and drops dimensions", () => {
    expect(buildLedgerSeries({ identity: [tok("claude", "beta")] }, view).totals.input).toBe(7);
    expect(buildLedgerSeries({ identity: ["beta"] }, view).identities.map((i) => i.id)).toEqual(["claude.beta"]);
    expect(buildLedgerSeries({ tool: "codex" }, view).totals.input).toBe(5);
    expect(buildLedgerSeries({ from: "2026-11-03" }, view).days).toEqual(["2026-11-03"]);
    expect(buildLedgerSeries({ to: "2026-11-02" }, view).totals.input).toBe(100);
    const pools = new Map([["claude", [{ name: "team", members: ["alpha", "beta"] }]]]);
    expect(buildLedgerSeries({ pool: [tok("claude", "team")] }, view, { pools }).totals.input).toBe(107);
    const slim = buildLedgerSeries({ group: [] }, view);
    expect(slim.columns.identity).toBeUndefined();
    expect(slim.names).toEqual([]);
    expect(slim.totals.input).toBe(112);
  });

  test("a bad query is an error", () => {
    for (const q of [{ identity: ["nobody"] }, { pool: ["nopool"] }, { from: "nope" }, { tool: "bad tool" }]) {
      expect(() => buildLedgerSeries(q, view)).toThrow();
    }
  });

  test("coarsens the grain past the row cap and flags a truncation", () => {
    const many: ToolsDailyView = { ...view, rows: Array.from({ length: 28 }, (_, i) => r({ day: `2026-10-${String(i + 1).padStart(2, "0")}`, name: "Bash", kind: "tool", inputTokens: i })) };
    expect(buildLedgerSeries({}, many, { maxRows: 10 }).grain).toBe("week");
    const cut = buildLedgerSeries({}, { ...many, rows: [...many.rows, ...many.rows.map((x) => ({ ...x, name: `${x.name}2` }))] }, { maxRows: 1 });
    expect(cut.truncated).toBe(true);
    expect(cut.rows).toBe(1);
  });
});

describe("gateway tools loader", () => {
  test("maps the admin body and drops malformed rows", () => {
    expect(mapGatewayToolsDaily({ zone: "UTC", rolledThrough: "2026-11-04", toolDataFrom: null, truncated: false, rows: [r({}), { day: 1 }] })?.rows).toHaveLength(1);
    expect(mapGatewayToolsDaily({ nope: true })).toBeUndefined();
  });

  test("reports not configured, errors and a good read", async () => {
    const secretsPath = join(scratch(), "none");
    const keys = ["AIS_GATEWAY_ADMIN_URL", "AIS_GATEWAY_ADMIN_TOKEN"] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of keys) delete process.env[k];
    try {
      expect(await loadGatewayToolsDaily({ secretsPath })).toEqual({ configured: false });
      process.env.AIS_GATEWAY_ADMIN_URL = "http://admin.test";
      process.env.AIS_GATEWAY_ADMIN_TOKEN = "synthetic-admin-value";
      const answer = (status: number, body: unknown = {}) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
      expect((await loadGatewayToolsDaily({ secretsPath, fetch: answer(503) })).error).toContain("not run yet");
      expect((await loadGatewayToolsDaily({ secretsPath, fetch: answer(404) })).error).toContain("older version");
      expect((await loadGatewayToolsDaily({ secretsPath, fetch: answer(500) })).error).toBe("admin answered 500");
      expect((await loadGatewayToolsDaily({ secretsPath, fetch: (async () => { throw new Error("x"); }) as unknown as typeof fetch })).error).toBe("admin unreachable");
      expect((await loadGatewayToolsDaily({ secretsPath, fetch: answer(200, view) })).view?.rows).toHaveLength(view.rows.length);
    } finally {
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
  });
});

describe("GET /api/usage/breakdown/series in ledger mode", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  const route = "/api/usage/breakdown/series";

  test("answers from the ledger with an ETag, 304 on a match, and never building", async () => {
    const app = createApp({ ...base, gatewayToolsDaily: async () => ({ configured: true, view }), breakdownRollupRoot: scratch() });
    const res = await app.request(`${route}?from=2026-11-02`, { headers });
    expect(res.status).toBe(200);
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u);
    const body = await res.json() as { source: string; identities: Array<{ state: string }>; complete: boolean };
    expect(body.source).toBe("gateway-ledger");
    expect(body.complete).toBe(true);
    expect(body.identities.every((i) => i.state === "ready")).toBe(true);
    const cached = await app.request(`${route}?from=2026-11-02`, { headers: { ...headers, "If-None-Match": etag } });
    expect(cached.status).toBe(304);
    const other = await app.request(`${route}?from=2026-11-03`, { headers: { ...headers, "If-None-Match": etag } });
    expect(other.status).toBe(200);
    expect((await app.request(`${route}?from=nope`, { headers })).status).toBe(400);
    expect((await app.request(`${route}?identity=${tok("claude", "beta")}`, { headers })).status).toBe(200);
  });

  test("a failed admin read is an honest 502, not a building state", async () => {
    const app = createApp({ ...base, gatewayToolsDaily: async () => ({ configured: true, error: "admin unreachable" }), breakdownRollupRoot: scratch() });
    const res = await app.request(route, { headers });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("building");
  });

  test("without a gateway the transcript path answers", async () => {
    const app = createApp({ ...base, gatewayToolsDaily: async () => ({ configured: false }), breakdownRollupRoot: scratch(), breakdownSeries: { registries: async () => [], requestBuild: () => undefined } });
    const body = await (await app.request(route, { headers })).json() as { source: string };
    expect(body.source).toBe("transcripts");
  });
});
