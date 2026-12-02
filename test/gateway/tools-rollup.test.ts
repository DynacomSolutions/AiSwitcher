import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { attributeShapes, capNewestDays, parseToolNames, splitEvenly, UNATTRIBUTED_TOOL, UNNAMED_TOOL, usageDayZoneFromEnv, type ToolShape } from "../../src/gateway/tools-rollup.ts";
import type { UsageRow } from "../../src/gateway/types.ts";

const shape = (over: Partial<ToolShape>): ToolShape => ({
  day: "2026-11-02", app: "web", provider: "claude", identity: "m1", model: "sonnet", toolCalls: 0, toolNames: [], toolErrors: 0, requests: 1, ok: true,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costKnown: 0, nullInput: 0, nullOutput: 0, nullCacheRead: 0, nullCacheWrite: 0, nullRequests: 0, ...over,
});
const sum = (rows: ReturnType<typeof attributeShapes>, key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "toolCalls" | "toolErrors" | "estCostUsd"): number => rows.reduce((n, r) => n + r[key], 0);

describe("splitEvenly and parseToolNames", () => {
  test("the remainder goes to the earlier shares and the shares add up", () => {
    expect(splitEvenly(10, 3)).toEqual([4, 3, 3]);
    expect(splitEvenly(2, 3)).toEqual([1, 1, 0]);
    expect(splitEvenly(0, 2)).toEqual([0, 0]);
  });
  test("reads a JSON name list, sorted and distinct, and treats anything else as empty", () => {
    expect(parseToolNames('["b","a","a"]')).toEqual(["a", "b"]);
    expect(parseToolNames(null)).toEqual([]);
    expect(parseToolNames("not json")).toEqual([]);
    expect(parseToolNames('{"a":1}')).toEqual([]);
  });
});

describe("attributeShapes", () => {
  test("a request with no tool call is conversation in full", () => {
    const rows = attributeShapes([shape({ toolCalls: 0, inputTokens: 100, outputTokens: 40, cacheReadTokens: 7, cacheWriteTokens: 3, costKnown: 0.5 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "conversation", name: "", requests: 1, toolCalls: 0, inputTokens: 100, outputTokens: 40, cacheReadTokens: 7, cacheWriteTokens: 3, estCostUsd: 0.5 });
  });

  test("null tool columns (before migration 0023) count under conversation only", () => {
    const rows = attributeShapes([shape({ toolCalls: null, toolNames: [], inputTokens: 10, outputTokens: 5 })]);
    expect(rows.map((r) => r.kind)).toEqual(["conversation"]);
    expect(rows[0]!.outputTokens).toBe(5);
    expect(sum(rows, "toolCalls")).toBe(0);
  });

  test("a request with 3 names keeps its prompt on conversation and splits its output 4 3 3 by hand", () => {
    // One request, 3 tool calls, names Bash, Edit and a server tool; output 10 tokens; prompt 100 + 20 + 5.
    const rows = attributeShapes([shape({
      toolCalls: 3, toolNames: ["Bash", "Edit", "mcp__srv__lookup"], inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, costKnown: 1,
    })]);
    const byName = Object.fromEntries(rows.map((r) => [r.name || "conversation", r]));
    expect(byName.conversation).toMatchObject({ kind: "conversation", requests: 1, inputTokens: 100, outputTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 5 });
    expect(byName.Bash).toMatchObject({ kind: "tool", toolCalls: 1, outputTokens: 4, inputTokens: 0 });
    expect(byName.Edit).toMatchObject({ kind: "edit", toolCalls: 1, outputTokens: 3 });
    expect(byName.mcp__srv__lookup).toMatchObject({ kind: "mcp", toolCalls: 1, outputTokens: 3 });
    expect(sum(rows, "outputTokens")).toBe(10);
    expect(sum(rows, "inputTokens")).toBe(100);
    expect(sum(rows, "toolCalls")).toBe(3);
    // The cost of the group is kept exactly: tool rows get the list price of their output, conversation keeps the rest.
    expect(Math.abs(sum(rows, "estCostUsd") - 1)).toBeLessThan(1e-9);
  });

  test("calls beyond the distinct names and errors go to (unattributed) with no tokens; the call total stays exact", () => {
    // Two requests of the same shape, each with 5 calls but 2 distinct names: names count 2, 6 calls are unattributed in total.
    const rows = attributeShapes([shape({ requests: 2, toolCalls: 5, toolNames: ["Bash", "Read"], outputTokens: 9, toolErrors: 2 })]);
    const un = rows.find((r) => r.name === UNATTRIBUTED_TOOL)!;
    expect(un).toMatchObject({ toolCalls: 6, toolErrors: 2, outputTokens: 0, inputTokens: 0 });
    expect(rows.find((r) => r.name === "Bash")).toMatchObject({ toolCalls: 2, outputTokens: 5 });
    expect(rows.find((r) => r.name === "Read")).toMatchObject({ toolCalls: 2, outputTokens: 4 });
    expect(sum(rows, "toolCalls")).toBe(10);
    expect(sum(rows, "outputTokens")).toBe(9);
  });

  test("calls with no stored name put their output on (unnamed)", () => {
    const rows = attributeShapes([shape({ toolCalls: 2, toolNames: [], outputTokens: 8 })]);
    expect(rows.find((r) => r.name === UNNAMED_TOOL)).toMatchObject({ kind: "tool", toolCalls: 2, outputTokens: 8 });
    expect(rows.find((r) => r.kind === "conversation")!.outputTokens).toBe(0);
  });

  test("a stored cost is never lost and a null cost is priced from tokens", () => {
    const priced = attributeShapes([shape({ model: "claude-sonnet-4-5", toolCalls: 0, inputTokens: 1_000_000, nullInput: 1_000_000, nullRequests: 1 })]);
    expect(priced[0]!.estCostUsd).toBeGreaterThan(0);
    const unknown = attributeShapes([shape({ model: null, toolCalls: 0, inputTokens: 5, nullInput: 5, nullRequests: 1 })]);
    expect(unknown[0]!.estCostUsd).toBe(0);
  });
});

describe("attributeShapes cost cap and failed requests", () => {
  test("a stored cost below the list price of the tool output is never exceeded: shares scale down and the sum equals the ledger", () => {
    // 1,000,000 output tokens of a priced model list at far more than 0.001 USD, so the tool shares must scale to fit.
    const rows = attributeShapes([shape({ model: "claude-sonnet-4-5", toolCalls: 2, toolNames: ["Bash", "Read"], inputTokens: 5, outputTokens: 1_000_000, costKnown: 0.001 })]);
    expect(Math.abs(sum(rows, "estCostUsd") - 0.001)).toBeLessThan(1e-9);
    expect(rows.find((r) => r.kind === "conversation")!.estCostUsd).toBeGreaterThanOrEqual(0);
    expect(rows.every((r) => r.estCostUsd >= 0)).toBe(true);
  });

  test("a failed request counts no request, call or error and keeps its tokens and cost on conversation", () => {
    const rows = attributeShapes([shape({ ok: false, toolCalls: 4, toolNames: ["Bash"], toolErrors: 2, requests: 3, inputTokens: 9, outputTokens: 7, costKnown: 0.2 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "conversation", requests: 0, toolCalls: 0, toolErrors: 0, inputTokens: 9, outputTokens: 7, estCostUsd: 0.2 });
  });
});

describe("capNewestDays", () => {
  const rows = (days: string[]) => days.map((day) => ({ day }));
  test("keeps the newest days whole and names the oldest kept day", () => {
    const newestFirst = rows(["d5", "d5", "d4", "d4", "d3", "d2"]);
    expect(capNewestDays(newestFirst, 10)).toEqual({ rows: newestFirst, truncatedBefore: null });
    // Cap of 3 cuts day d4 in half: the half day is dropped whole.
    expect(capNewestDays(newestFirst, 3)).toEqual({ rows: rows(["d5", "d5"]), truncatedBefore: "d5" });
    // A cap that ends on a day edge keeps both days.
    expect(capNewestDays(newestFirst, 4)).toEqual({ rows: rows(["d5", "d5", "d4", "d4"]), truncatedBefore: "d4" });
  });
  test("one day over the cap is kept whole rather than dropped", () => {
    expect(capNewestDays(rows(["d2", "d2", "d2", "d1"]), 2).rows).toHaveLength(3);
  });
});

describe("usageDayZoneFromEnv", () => {
  test("defaults to UTC, accepts an IANA zone and falls back on a bad one", () => {
    expect(usageDayZoneFromEnv({})).toBe("UTC");
    expect(usageDayZoneFromEnv({ AIS_USAGE_DAY_ZONE: "Asia/Bangkok" })).toBe("Asia/Bangkok");
    expect(usageDayZoneFromEnv({ AIS_USAGE_DAY_ZONE: "Not/AZone" })).toBe("UTC");
  });
});

describe("MemoryGatewayStore.usageToolsDaily and the admin route", () => {
  const ADMIN = "adm-test-value-0001-0123456789abcdef";
  const row = (ts: string, over: Partial<UsageRow>): UsageRow => ({ ts, app: "web", provider: "claude", identity: "m1", model: "sonnet", inputTokens: 10, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, ...over });
  async function setup() {
    const inner = new MemoryGatewayStore();
    const store = new CachedGatewayStore(inner);
    await store.warm();
    const app = createAdminApp({ store, adminToken: ADMIN, now: () => new Date("2026-11-03T00:00:00.000Z"), toolsZone: "Asia/Bangkok" });
    const call = (path: string, token: string | null = ADMIN) => app.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { inner, store, call };
  }

  test("401 without the admin token, and 503 while the ledger is empty", async () => {
    const { store, call } = await setup();
    expect((await call("/usage/tools/daily", null)).status).toBe(401);
    expect((await call("/usage/tools/daily")).status).toBe(503);
    store.stop();
  });

  test("rows in the rollup zone, a request with 3 names, null columns and filters", async () => {
    const { inner, store, call } = await setup();
    await inner.appendUsage([
      // 2026-11-02T18:00Z is already 2026-11-03 in Bangkok.
      row("2026-11-02T18:00:00.000Z", { toolCalls: 3, toolNames: ["Bash", "Edit", "Read"], outputTokens: 10, estCostUsd: 0.1 }),
      row("2026-11-02T05:00:00.000Z", { outputTokens: 4, estCostUsd: 0.05 }),
      row("2026-11-02T06:00:00.000Z", { app: "other", provider: "codex", identity: "c1", toolCalls: 0, outputTokens: 2, estCostUsd: 0.01 }),
    ]);
    const body = (await (await call("/usage/tools/daily")).json()) as any;
    expect(body).toMatchObject({ zone: "Asia/Bangkok", estimate: true, toolDataFrom: "2026-11-02", truncated: false });
    const tool = body.rows.filter((r: any) => r.day === "2026-11-03");
    expect(tool.map((r: any) => `${r.kind}/${r.name}/${r.outputTokens}`).sort()).toEqual(["conversation//0", "edit/Edit/3", "tool/Bash/4", "tool/Read/3"]);
    const old = body.rows.filter((r: any) => r.day === "2026-11-02" && r.provider === "claude");
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ kind: "conversation", outputTokens: 4 });
    const filtered = (await (await call("/usage/tools/daily?provider=codex&app=other&identity=c1&from=2026-11-02&to=2026-11-02")).json()) as any;
    expect(filtered.rows.map((r: any) => r.identity)).toEqual(["c1"]);
    store.stop();
  });

  test("apps are summed unless by=app, and a bad by is a 400", async () => {
    const { inner, store, call } = await setup();
    await inner.appendUsage([row("2026-11-02T05:00:00.000Z", { app: "a1" }), row("2026-11-02T06:00:00.000Z", { app: "a2" })]);
    const summed = (await (await call("/usage/tools/daily")).json()) as any;
    expect(summed.rows).toHaveLength(1);
    expect(summed.rows[0]).toMatchObject({ app: "", requests: 2, inputTokens: 20 });
    const apart = (await (await call("/usage/tools/daily?by=app")).json()) as any;
    expect(apart.by).toBe("app");
    expect(apart.rows.map((r: any) => r.app).sort()).toEqual(["a1", "a2"]);
    expect((await call("/usage/tools/daily?by=model")).status).toBe(400);
    store.stop();
  });

  test("GET /usage/tools/revision is cheap, needs the token and answers 503 before the first run", async () => {
    const { inner, store, call } = await setup();
    expect((await call("/usage/tools/revision", null)).status).toBe(401);
    expect((await call("/usage/tools/revision")).status).toBe(503);
    await inner.appendUsage([row("2026-11-02T05:00:00.000Z", { toolCalls: 1, toolNames: ["Bash"] })]);
    const rev = (await (await call("/usage/tools/revision")).json()) as any;
    expect(rev).toMatchObject({ zone: "Asia/Bangkok", toolDataFrom: "2026-11-02", backfilled: true });
    expect(rev.rows).toBeUndefined();
    store.stop();
  });

  test("validates its parameters", async () => {
    const { inner, store, call } = await setup();
    await inner.appendUsage([row("2026-11-02T05:00:00.000Z", {})]);
    for (const q of ["from=nope", "to=2026-13-40", "from=2026-11-03&to=2026-11-01", "provider=bogus", "app=", "identity=" + "x".repeat(300), "app=a%00b"]) {
      expect((await call(`/usage/tools/daily?${q}`)).status).toBe(400);
    }
    expect((await call("/usage/tools/daily?from=2026-11-01&to=2026-11-03")).status).toBe(200);
    store.stop();
  });
});
