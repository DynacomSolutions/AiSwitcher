import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { attributeShapes, parseToolNames, splitEvenly, UNATTRIBUTED_TOOL, UNNAMED_TOOL, usageDayZoneFromEnv, type ToolShape } from "../../src/gateway/tools-rollup.ts";
import type { UsageRow } from "../../src/gateway/types.ts";

const shape = (over: Partial<ToolShape>): ToolShape => ({
  day: "2026-11-02", app: "web", provider: "claude", identity: "m1", model: "sonnet", toolCalls: 0, toolNames: [], toolErrors: 0, requests: 1,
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
    // The cost of the group is kept in total: tool rows get the list price of their output, conversation keeps the rest.
    expect(sum(rows, "estCostUsd")).toBeGreaterThanOrEqual(1);
    expect(byName.conversation!.estCostUsd).toBeLessThanOrEqual(1);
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
