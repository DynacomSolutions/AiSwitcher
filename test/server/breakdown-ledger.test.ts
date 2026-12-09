import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { clearBreakdownSeriesCache, readBreakdownSeries } from "../../src/cli/usage/breakdown-series.ts";
import type { ToolsDailyRow, ToolsDailyView } from "../../src/gateway/types.ts";
import { createApp } from "../../src/server/app.ts";
import { buildLedgerSeries } from "../../src/server/breakdown-ledger.ts";
import { loadGatewayToolsDaily, loadGatewayToolsRevision, mapGatewayToolsDaily, OUTDATED_MESSAGE } from "../../src/server/gateway-tools.ts";

/** A dotted `<tool>.<name>` token, built here so no literal in this file looks like a host name. */
const NOW = new Date("2026-11-03T12:00:00.000Z");
const build = (q: Parameters<typeof buildLedgerSeries>[0], v: ToolsDailyView = view, d: Parameters<typeof buildLedgerSeries>[2] = {}) => buildLedgerSeries(q, v, { now: NOW, ...d });
const tok = (tool: string, name: string): string => [tool, name].join(".");

const dirs: string[] = [];
afterEach(() => { clearBreakdownSeriesCache(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ais-breakdown-ledger-")); dirs.push(dir); return dir; };

const r = (over: Partial<ToolsDailyRow>): ToolsDailyRow => ({
  day: "2026-11-02", app: "web", provider: "claude", identity: "alpha", model: "claude-sonnet-4-5", kind: "conversation", name: "", requests: 1, toolCalls: 0, toolErrors: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, ...over,
});
const view: ToolsDailyView = {
  zone: "UTC", rolledThrough: "2026-11-04", toolDataFrom: "2026-11-02", backfilled: true, updatedAt: "2026-11-03T10:00:00.000Z", truncated: false, truncatedBefore: null,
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
    const body = build({}, view);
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
    const body = build({ group: ["identity", "name", "model"] }, view);
    expect(body.totals).toMatchObject({ input: 100 + 7 + 5, output: 4 + 3 + 1 + 2 + 5, cacheRead: 20 });
    expect(body.totals.calls).toBe(2 + 1 + 1 + 2 + 1 + 1);
    expect(body.totals.costUsd).toBeCloseTo(0.4 + 0.01 * 3 + 0.05 + 0.02, 10);
    expect(body.rows).toBe(body.columns.day.length);
    // MCP rows fold to their server unless detail is asked: lookup and other become one mcp:srv row (calls 1 + 2).
    const mcp = body.names.indexOf("mcp:srv");
    expect(mcp).toBeGreaterThanOrEqual(0);
    const at = body.columns.name!.findIndex((n, i) => n === mcp && body.columns.day[i] === 0);
    expect(body.columns.calls[at]).toBe(3);
    expect(build({ detail: true }, view).names).toContain("mcp__srv__lookup");
    expect(body.names).toContain("conversation");
  });

  test("filters by identity, tool, day range, pool, and drops dimensions", () => {
    expect(build({ identity: [tok("claude", "beta")] }, view).totals.input).toBe(7);
    expect(build({ identity: ["beta"] }, view).identities.map((i) => i.id)).toEqual(["claude.beta"]);
    expect(build({ tool: "codex" }, view).totals.input).toBe(5);
    expect(build({ from: "2026-11-03" }, view).days).toEqual(["2026-11-03"]);
    expect(build({ to: "2026-11-02" }, view).totals.input).toBe(100);
    const pools = new Map([["claude", [{ name: "team", members: ["alpha", "beta"] }]]]);
    expect(build({ pool: [tok("claude", "team")] }, view, { pools }).totals.input).toBe(107);
    const slim = build({ group: [] }, view);
    expect(slim.columns.identity).toBeUndefined();
    expect(slim.names).toEqual([]);
    expect(slim.totals.input).toBe(112);
  });

  test("a bad query is an error", () => {
    for (const q of [{ identity: ["nobody"] }, { pool: ["nopool"] }, { from: "nope" }, { tool: "bad tool" }]) {
      expect(() => build(q, view)).toThrow();
    }
  });

  test("coarsens the grain past the row cap and flags a truncation", () => {
    const many: ToolsDailyView = { ...view, rows: Array.from({ length: 28 }, (_, i) => r({ day: `2026-10-${String(i + 1).padStart(2, "0")}`, name: "Bash", kind: "tool", inputTokens: i })) };
    expect(build({}, many, { maxRows: 10 }).grain).toBe("week");
    const cut = build({}, { ...many, rows: [...many.rows, ...many.rows.map((x) => ({ ...x, name: `${x.name}2` }))] }, { maxRows: 1 });
    expect(cut.truncated).toBe(true);
    expect(cut.rows).toBe(1);
  });
});

describe("gateway tools loader", () => {
  test("maps the admin body and drops malformed rows", () => {
    expect(mapGatewayToolsDaily({ zone: "UTC", rolledThrough: "2026-11-04", toolDataFrom: null, truncated: false, rows: [r({}), { day: 1 }] })?.rows).toHaveLength(1);
    expect(mapGatewayToolsDaily({ nope: true })).toBeUndefined();
  });

  test("sends the range, reports not configured, an outdated gateway, errors and a good read", async () => {
    const secretsPath = join(scratch(), "none");
    const keys = ["AIS_GATEWAY_ADMIN_URL", "AIS_GATEWAY_ADMIN_TOKEN"] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of keys) delete process.env[k];
    try {
      expect(await loadGatewayToolsDaily({}, { secretsPath })).toEqual({ configured: false });
      expect(await loadGatewayToolsRevision({ secretsPath })).toEqual({ configured: false });
      process.env.AIS_GATEWAY_ADMIN_URL = "http://admin.test";
      process.env.AIS_GATEWAY_ADMIN_TOKEN = "synthetic-admin-value";
      const answer = (status: number, body: unknown = {}) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
      expect((await loadGatewayToolsDaily({}, { secretsPath, fetch: answer(503, { code: "rollup_not_run" }) })).error).toContain("not run yet");
      // A 503 without the code (a proxy, an overload) is a failure, never "not run yet".
      expect((await loadGatewayToolsDaily({}, { secretsPath, fetch: answer(503) })).error).toBe("admin answered 503");
      const old = await loadGatewayToolsDaily({}, { secretsPath, fetch: answer(404) });
      expect(old.error).toContain("gateway not yet updated");
      expect(old.outdated).toBe(true);
      expect((await loadGatewayToolsRevision({ secretsPath, fetch: answer(404) })).outdated).toBe(true);
      expect((await loadGatewayToolsDaily({}, { secretsPath, fetch: answer(500) })).error).toBe("admin answered 500");
      expect((await loadGatewayToolsDaily({}, { secretsPath, fetch: (async () => { throw new Error("x"); }) as unknown as typeof fetch })).error).toBe("admin unreachable");
      let seen = "";
      const spy = (async (url: string) => { seen = url; return Response.json(view); }) as unknown as typeof fetch;
      expect((await loadGatewayToolsDaily({ from: "2026-11-01", to: "2026-11-30", byApp: false }, { secretsPath, fetch: spy })).view?.rows).toHaveLength(view.rows.length);
      expect(seen).toBe("http://admin.test/usage/tools/daily?from=2026-11-01&to=2026-11-30");
      expect((await loadGatewayToolsRevision({ secretsPath, fetch: answer(200, view) })).revision).toMatchObject({ zone: "UTC", rolledThrough: "2026-11-04" });
    } finally {
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
  });
});

describe("ledger series completeness, zone and truncation notes", () => {
  test("complete is false while the rollup is behind today, with a note; true once it passes today", () => {
    const behind = build({}, { ...view, rolledThrough: "2026-11-02", backfilled: false });
    expect(behind.complete).toBe(false);
    expect(behind.notes.join(" ")).toContain("catching up");
    expect(build({}, { ...view, rolledThrough: "2026-11-03" }).complete).toBe(false);
    expect(build({}, view).complete).toBe(true);
    expect(build({}, view).notes.join(" ")).not.toContain("catching up");
  });

  test("a rollup zone that differs from the console zone adds a short note with both zones and no operator step", () => {
    const body = build({}, view, { consoleZone: "Asia/Bangkok" });
    expect(body.notes.join(" ")).toContain("can differ by one day from the console zone (Asia/Bangkok)");
    expect(body.notes.join(" ")).not.toContain("AIS_USAGE_DAY_ZONE");
    expect(build({}, view, { consoleZone: "UTC" }).notes.join(" ")).not.toContain("differ by one day");
  });

  test("a truncated rollup read says which days are missing", () => {
    const body = build({}, { ...view, truncated: true, truncatedBefore: "2026-11-03" });
    expect(body.truncated).toBe(true);
    expect(body.notes.join(" ")).toContain("days before 2026-11-03 are missing");
  });
});

describe("GET /api/usage/breakdown/series in ledger mode", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  const route = "/api/usage/breakdown/series";
  const revision = { zone: "UTC", rolledThrough: "2099-01-01", toolDataFrom: "2026-11-02", backfilled: true, updatedAt: "2026-11-03T10:00:00.000Z" };
  /** Seams with counters: the topic must read only the revision, and a row read happens only for a changed answer. */
  const seams = (over: { rev?: typeof revision; fail?: string } = {}) => {
    const calls = { revision: 0, rows: [] as unknown[] };
    return {
      calls,
      deps: {
        ...base, breakdownRollupRoot: scratch(), usageZone: () => "UTC",
        gatewayToolsRevision: async () => { calls.revision += 1; return { configured: true as const, revision: over.rev ?? revision }; },
        gatewayToolsDaily: async (q: unknown) => { calls.rows.push(q); return over.fail ? { configured: true as const, error: over.fail } : { configured: true as const, view: { ...view, ...(over.rev ?? revision) } }; },
      },
    };
  };

  test("answers from the ledger with an ETag, 304 on a match without a row read, and never building", async () => {
    const { calls, deps } = seams();
    const app = createApp(deps);
    const res = await app.request(`${route}?from=2026-11-02`, { headers });
    expect(res.status).toBe(200);
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u);
    const body = await res.json() as { source: string; identities: Array<{ state: string }>; complete: boolean };
    expect(body.source).toBe("gateway-ledger");
    expect(body.complete).toBe(true);
    expect(body.identities.every((i) => i.state === "ready")).toBe(true);
    expect(calls.rows).toEqual([{ from: "2026-11-02" }]);
    const cached = await app.request(`${route}?from=2026-11-02`, { headers: { ...headers, "If-None-Match": etag } });
    expect(cached.status).toBe(304);
    const again = await app.request(`${route}?from=2026-11-02`, { headers });
    expect(again.status).toBe(200);
    expect(calls.rows).toHaveLength(1);
    const other = await app.request(`${route}?from=2026-11-03`, { headers: { ...headers, "If-None-Match": etag } });
    expect(other.status).toBe(200);
    expect((await app.request(`${route}?from=nope`, { headers })).status).toBe(400);
    expect((await app.request(`${route}?identity=${tok("claude", "beta")}`, { headers })).status).toBe(200);
  });

  test("the ETag follows the revision, not the rows: a new revision gives a new ETag", async () => {
    const one = await createApp(seams().deps).request(route, { headers });
    const two = await createApp(seams({ rev: { ...revision, updatedAt: "2026-11-03T10:05:00.000Z" } }).deps).request(route, { headers });
    expect(one.headers.get("ETag")).not.toBe(two.headers.get("ETag"));
  });

  test("a failed admin read is an honest 502, not a building state", async () => {
    const res = await createApp({ ...base, gatewayToolsRevision: async () => ({ configured: true, error: "admin unreachable" }), breakdownRollupRoot: scratch() }).request(route, { headers });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("building");
    const rows = await createApp(seams({ fail: "admin answered 500" }).deps).request(route, { headers });
    expect(rows.status).toBe(502);
  });

  test("an older gateway without the route answers 503 with a clear message", async () => {
    const res = await createApp({ ...base, gatewayToolsRevision: async () => ({ configured: true, error: OUTDATED_MESSAGE, outdated: true }), breakdownRollupRoot: scratch() }).request(route, { headers });
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain("gateway not yet updated");
  });

  test("a pool list that cannot load is a 502, not unknown pool", async () => {
    const { deps } = seams();
    const res = await createApp({ ...deps, usagePools: async () => { throw new Error("down"); } }).request(`${route}?pool=${tok("claude", "team")}`, { headers });
    expect(res.status).toBe(502);
  });

  test("a console zone that differs from the rollup zone is noted in the answer", async () => {
    const { deps } = seams();
    const body = await (await createApp({ ...deps, usageZone: () => "Asia/Bangkok" }).request(route, { headers })).json() as { notes: string[] };
    expect(body.notes.join(" ")).toContain("console zone (Asia/Bangkok)");
  });

  test("accepts any valid ledger provider in tool filter and rejects malformed tool slugs with 400", async () => {
    const multiView: ToolsDailyView = {
      ...view,
      rows: [
        ...view.rows,
        r({ day: "2026-11-03", provider: "localllm", identity: "local-1", model: "qwen", inputTokens: 12, outputTokens: 4, estCostUsd: 0 }),
        r({ day: "2026-11-03", provider: "gemini", identity: "gem-1", model: "gemini-2.5", inputTokens: 20, outputTokens: 8, estCostUsd: 0.03 }),
        r({ day: "2026-11-03", provider: "basalt", identity: "basalt-1", model: "basalt-local", inputTokens: 15, outputTokens: 5, estCostUsd: 0 }),
      ],
    };
    const app = createApp({
      ...base,
      breakdownRollupRoot: scratch(),
      usageZone: () => "UTC",
      gatewayToolsRevision: async () => ({ configured: true as const, revision }),
      gatewayToolsDaily: async () => ({ configured: true as const, view: multiView }),
    });
    for (const [provider, expectedInput] of [["localllm", 12], ["gemini", 20], ["basalt", 15], ["bedrock", 0]] as const) {
      const res = await app.request(`${route}?group=name&tool=${provider}`, { headers });
      expect(res.status).toBe(200);
      const body = await res.json() as { totals: { input: number } };
      expect(body.totals.input).toBe(expectedInput);
    }
    const invalid = await app.request(`${route}?group=name&tool=bad%20tool`, { headers });
    expect(invalid.status).toBe(400);
  });

  test("resolves dotted identity and pool tokens for non-legacy and dynamic ledger providers", async () => {
    const multiView: ToolsDailyView = {
      ...view,
      rows: [
        ...view.rows,
        r({ day: "2026-11-03", provider: "localllm", identity: "cluster", model: "qwen", inputTokens: 12, outputTokens: 4, estCostUsd: 0 }),
        r({ day: "2026-11-03", provider: "gemini", identity: "phum", model: "gemini-2.5", inputTokens: 20, outputTokens: 8, estCostUsd: 0.03 }),
        r({ day: "2026-11-03", provider: "basalt", identity: "cluster", model: "basalt-local", inputTokens: 15, outputTokens: 5, estCostUsd: 0 }),
        r({ day: "2026-11-03", provider: "bedrock", identity: "dev", model: "claude-sonnet-4-5", inputTokens: 9, outputTokens: 3, estCostUsd: 0.02 }),
        r({ day: "2026-11-03", provider: "customgw", identity: "node1", model: "custom-1", inputTokens: 6, outputTokens: 2, estCostUsd: 0 }),
      ],
    };
    const app = createApp({
      ...base,
      breakdownRollupRoot: scratch(),
      usageZone: () => "UTC",
      gatewayToolsRevision: async () => ({ configured: true as const, revision }),
      gatewayToolsDaily: async () => ({ configured: true as const, view: multiView }),
      usagePools: async () => new Map([["gemini", [{ name: "pool", members: ["phum"] }]]]),
    });
    for (const [provider, identity, expectedInput] of [
      ["localllm", "cluster", 12],
      ["gemini", "phum", 20],
      ["basalt", "cluster", 15],
      ["bedrock", "dev", 9],
      ["customgw", "node1", 6],
    ] as const) {
      const res = await app.request(`${route}?identity=${tok(provider, identity)}`, { headers });
      expect(res.status).toBe(200);
      const body = await res.json() as { identities: Array<{ id: string }>; totals: { input: number } };
      expect(body.identities.map((i) => i.id)).toEqual([tok(provider, identity)]);
      expect(body.totals.input).toBe(expectedInput);
    }
    const poolRes = await app.request(`${route}?pool=${tok("gemini", "pool")}`, { headers });
    expect(poolRes.status).toBe(200);
    const poolBody = await poolRes.json() as { identities: Array<{ id: string }>; totals: { input: number } };
    expect(poolBody.identities.map((i) => i.id)).toEqual([tok("gemini", "phum")]);
    expect(poolBody.totals.input).toBe(20);
  });

  test("without a gateway the transcript path answers", async () => {
    const app = createApp({ ...base, gatewayToolsRevision: async () => ({ configured: false }), breakdownRollupRoot: scratch(), breakdownSeries: { registries: async () => [], requestBuild: () => undefined } });
    const body = await (await app.request(route, { headers })).json() as { source: string };
    expect(body.source).toBe("transcripts");
  });
});
