import { describe, expect, test } from "bun:test";
import { partialLabel, sessionLimitNote, summarisePools } from "../../apps/web/src/lib/pool-usage.ts";
import { creditsNote, geminiCreditsLabel, hasResetLog, poolMemberExtraNote, visibleOverage } from "../../apps/web/src/lib/credits-note.ts";
import type { GatewayIdentityUsage, GatewayPeriod, PoolRef, ToolLimitResult, UsageResult } from "../../apps/web/src/types/api.ts";

const id = (name: string) => ({ name, label: name, configDir: "SYNTHETIC_FIXTURE_dir" });
const pool: PoolRef = { tool: "claude", name: "pool-a", members: [{ name: "m1", allowed: true }, { name: "m2", allowed: true }, { name: "m3", allowed: false }] };

function native(name: string, days: Record<string, [number, number, number, number, number, number]>, extra: Partial<UsageResult> = {}): UsageResult {
  return {
    provider: "anthropic",
    identity: id(name),
    report: { entries: [], totalInput: 0, totalOutput: 0, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 0, totalCost: 0 },
    dailyTotals: days,
    ...extra,
  };
}

const gw = (identity: string, tokens: number, cost: number, extra: Partial<GatewayIdentityUsage> = {}): GatewayIdentityUsage => ({
  provider: "claude", identity, app: "other-app", inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: cost, unpricedRequests: 0, requests: 1, ...extra,
});
const ok = (rows: GatewayIdentityUsage[]): GatewayPeriod => ({ configured: true, rows });
const resp = (today: GatewayPeriod, week: GatewayPeriod) => ({ todayKey: "2026-11-06", weekStartKey: "2026-10-31", gateway: { today, week } });
const lim = (name: string, windows: Array<[string, number]>, status: ToolLimitResult["status"] = "live"): ToolLimitResult => ({
  toolName: "claude", provider: "anthropic", identity: id(name), status, windows: windows.map(([label, usedPercent]) => ({ label, category: "week", usedPercent })),
});

describe("summarisePools", () => {
  const usage = [
    native("m1", { "2026-11-06": [1, 2, 3, 4, 1, 1.5], "2026-11-01": [10, 0, 0, 0, 1, 2], "2026-10-01": [999, 0, 0, 0, 1, 99] }),
    native("m2", { "2026-11-06": [5, 0, 0, 0, 1, 0.5] }),
    native("m3", { "2026-11-05": [7, 0, 0, 0, 1, 1] }),
  ];

  test("sums native and gateway usage across members for today and the week", () => {
    const [s] = summarisePools([pool], usage, [], resp(ok([gw("m1", 100, 0.25), gw("m2", 50, 0.5)]), ok([gw("m1", 300, 1), gw("m2", 50, 0.5), gw("other", 9999, 9)])));
    expect(s!.today.nativeTokens).toBe(10 + 5);
    expect(s!.today.gatewayTokens).toBe(150);
    expect(s!.today.tokens).toBe(165);
    expect(s!.today.costUsd).toBeCloseTo(1.5 + 0.5 + 0.25 + 0.5);
    expect(s!.week.nativeTokens).toBe(10 + 10 + 5 + 7);
    expect(s!.week.gatewayTokens).toBe(350);
    expect(s!.week.covered).toBe(3);
    expect(partialLabel(s!.week)).toBeUndefined();
  });

  test("a member without a native record makes the pool partial with a reason, not zero or unavailable", () => {
    const [s] = summarisePools([pool], usage.slice(0, 2), [], resp(ok([gw("m1", 100, 0)]), ok([gw("m1", 100, 0)])));
    expect(partialLabel(s!.today)).toBe("partial (2 of 3 members)");
    expect(s!.today.missing).toEqual([{ member: "m3", reason: "no native usage record" }]);
    expect(s!.today.tokens).toBe(10 + 5 + 100);
  });

  test("a failed or still-scanning native source is a missing figure", () => {
    const u = [native("m1", {}, { error: "boom" }), native("m2", {}, { pending: true }), { provider: "anthropic", identity: id("m3") } as UsageResult];
    const [s] = summarisePools([pool], u, [], resp(ok([]), ok([])));
    expect(s!.today.covered).toBe(0);
    expect(s!.today.missing.map((m) => m.reason)).toEqual(["native usage failed", "native usage still scanning", "no native usage report"]);
  });

  test("an unreachable gateway ledger marks every member partial and keeps the native sum", () => {
    const [s] = summarisePools([pool], usage, [], resp({ configured: true, rows: [], error: "admin unreachable" }, { configured: false, rows: [] }));
    expect(s!.today.covered).toBe(0);
    expect(s!.today.nativeTokens).toBe(15);
    expect(s!.today.missing[0]!.reason).toContain("gateway ledger unavailable (admin unreachable)");
    expect(s!.week.missing[0]!.reason).toContain("not configured");
  });

  test("a member absent from a reachable ledger is a confirmed zero for gateway usage", () => {
    const [s] = summarisePools([pool], usage, [], resp(ok([]), ok([])));
    expect(s!.today.gatewayTokens).toBe(0);
    expect(s!.today.covered).toBe(3);
  });

  test("agent-app ledger rows are inside the native figure and are not added twice", () => {
    const agent = gw("m1", 1000, 9, { app: "agents-claude" });
    const [s] = summarisePools([pool], usage, [], resp(ok([agent, gw("m1", 100, 0.25)]), ok([agent])));
    expect(s!.today.gatewayTokens).toBe(100);
    expect(s!.today.gatewayCoveredByNative).toBe(1000);
    expect(s!.today.tokens).toBe(15 + 100);
    expect(s!.today.costUsd).toBeCloseTo(1.5 + 0.5 + 0.25);
    expect(s!.week.gatewayTokens).toBe(0);
  });

  test("codex agent-app rows are counted because codex pool transcripts are not in native usage", () => {
    const cx: PoolRef = { tool: "codex", name: "cp", members: [{ name: "m1", allowed: true }] };
    const row = { ...gw("m1", 700, 2, { app: "agents-codex" }), provider: "codex" };
    const u = [{ ...native("m1", {}), provider: "openai", dailyTotals: {} }];
    const [s] = summarisePools([cx], u, [], resp(ok([row]), ok([row])));
    expect(s!.today.gatewayTokens).toBe(700);
    expect(s!.today.gatewayCoveredByNative).toBe(0);
  });

  test("gateway usage counts every token kind, flags unpriced requests, and ignores other providers", () => {
    const row = gw("m1", 1, 0.1, { outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, unpricedRequests: 2 });
    const other = { ...gw("m1", 5000, 5), provider: "codex" };
    const [s] = summarisePools([pool], usage, [], resp(ok([row, other]), ok([row])));
    expect(s!.today.gatewayTokens).toBe(10);
    expect(s!.today.unpricedRequests).toBe(2);
  });

  test("per-member worst window and pool windows", () => {
    const [s] = summarisePools([pool], usage, [lim("m1", [["session", 10], ["week", 40]]), lim("m2", [["week", 100]]), lim("m3", [], "unavailable")], resp(ok([]), ok([])));
    expect(s!.members[0]).toMatchObject({ worstPercent: 40, worstLabel: "week" });
    expect(s!.members[1]).toMatchObject({ worstPercent: 100 });
    expect(s!.members[2]).toMatchObject({ limitMissing: "limits unavailable" });
    expect(s!.members[2]!.worstPercent).toBeUndefined();
    expect(s!.windows.find((w) => w.label === "week")).toEqual({ label: "week", category: "week", worstPercent: 100, meanPercent: 70, reporting: 2, total: 3 });
  });
});

describe("pool members with no session limit", () => {
  const sessionLim = (name: string, usedPercent: number): ToolLimitResult => ({
    toolName: "claude", provider: "anthropic", identity: id(name), status: "live",
    windows: [{ label: "session (5h)", category: "session", usedPercent }, { label: "week (all)", category: "week", usedPercent: 20 }],
  });
  const noSession = (name: string): ToolLimitResult => ({ ...lim(name, [["week (all)", 30]]), noSessionLimit: true });
  const run = (limits: ToolLimitResult[]) => summarisePools([pool], [], limits, resp(ok([]), ok([])))[0]!;

  test("a flagged member is marked and counted", () => {
    const s = run([sessionLim("m1", 47), noSession("m2"), noSession("m3")]);
    expect(s.members.map((m) => m.noSessionLimit === true)).toEqual([false, true, true]);
    expect(s.noSessionLimit).toBe(2);
  });

  test("the session line says how many members have a session limit and how many have none", () => {
    const s = run([sessionLim("m1", 47), noSession("m2"), noSession("m3")]);
    expect(sessionLimitNote(s)).toEqual({ text: "1 of 3 has a session limit; 2 have no session limit on this plan", standalone: false });
    expect(sessionLimitNote(run([sessionLim("m1", 1), sessionLim("m2", 2), noSession("m3")]))!.text).toBe("2 of 3 have a session limit; 1 has no session limit on this plan");
  });

  test("a pool where no member has a session window gets its own standalone line", () => {
    const s = run([noSession("m1"), noSession("m2"), noSession("m3")]);
    expect(s.windows.some((w) => w.category === "session")).toBe(false);
    expect(sessionLimitNote(s)).toEqual({ text: "No session limit on this plan (3 of 3 members)", standalone: true });
  });

  test("no note when every member has a session limit, the flag is absent, or a session window contradicts the flag", () => {
    expect(sessionLimitNote(run([sessionLim("m1", 1), sessionLim("m2", 2), sessionLim("m3", 3)]))).toBeUndefined();
    expect(sessionLimitNote(run([lim("m1", [["week (all)", 30]])]))).toBeUndefined();
    const contradicted = { ...sessionLim("m1", 5), noSessionLimit: true as const };
    expect(run([contradicted]).members[0]!.noSessionLimit).toBeUndefined();
  });

  test("a flagged member with no window at all is still marked", () => {
    const s = run([{ ...lim("m1", [], "unavailable"), noSessionLimit: true }]);
    expect(s.members[0]).toMatchObject({ noSessionLimit: true, limitMissing: "limits unavailable" });
  });
});

describe("codex pool members: reset time and credits", () => {
  const codexPool: PoolRef = { tool: "codex", name: "codex-pool", members: [{ name: "c1", allowed: true }] };
  const codexLimit: ToolLimitResult = {
    toolName: "codex",
    provider: "openai",
    identity: id("c1"),
    status: "live",
    windows: [
      { label: "session", category: "session", usedPercent: 10, resetsAtMs: 1_000 },
      { label: "week", category: "week", usedPercent: 40, resetsAtMs: 2_000 },
    ],
    extraUsage: { enabled: true, available: true, label: "credits 12" },
  };
  const empty = { todayKey: "2026-11-06", weekStartKey: "2026-10-31", gateway: { today: ok([]), week: ok([]) } };

  test("the member row carries the worst window's reset time and the credits", () => {
    const [s] = summarisePools([codexPool], [], [codexLimit], empty);
    expect(s!.members[0]).toMatchObject({ worstPercent: 40, worstLabel: "week", worstResetsAtMs: 2_000, extraUsage: { available: true } });
  });

  test("credits notes never claim they are used", () => {
    expect(creditsNote({ enabled: true, available: true, label: "credits 12" })).toBe("Credits: available (not used: the gateway stops at 100%)");
    expect(creditsNote({ enabled: false, available: false, label: "no credits" })).toBeUndefined();
    expect(creditsNote({ enabled: true, available: false, label: "credits 0" })).toBeUndefined();
    expect(creditsNote(undefined)).toBeUndefined();
    // Owner rule: no line for a credit type the account does not have.
    expect(geminiCreditsLabel({ enabled: false, available: false, label: "credits 0" })).toBeUndefined();
    expect(geminiCreditsLabel({ enabled: true, available: false, label: "credits 0" })).toBeUndefined();
    expect(geminiCreditsLabel({ enabled: true, available: true, label: "credits 12" })).toBe("credits 12");
    expect(visibleOverage({ active: false, label: "subscription only", spentUsd: 0 })).toBeUndefined();
    expect(visibleOverage({ active: false, label: "out of extra usage" })).toBeUndefined();
    expect(visibleOverage({ active: true, label: "using extra usage" })?.label).toBe("using extra usage");
    expect(visibleOverage({ active: false, label: "spent", spentUsd: 3 })?.label).toBe("spent");
  });

  test("poolMemberExtraNote uses creditsNote only for codex and renders extraUsage.label for gemini", () => {
    const extra = { enabled: true, available: true, label: "AI Credits: 4,200 remaining" };
    expect(poolMemberExtraNote("codex", extra)).toBe("Credits: available (not used: the gateway stops at 100%)");
    expect(poolMemberExtraNote("gemini", extra)).toBe("AI Credits: 4,200 remaining");
    expect(poolMemberExtraNote("gemini", undefined)).toBeUndefined();
    expect(poolMemberExtraNote("gemini", { enabled: true, available: false, label: "AI Credits: 0 remaining" })).toBeUndefined();
  });

  test("hasResetLog is true only for claude and codex", () => {
    expect(hasResetLog("claude")).toBe(true);
    expect(hasResetLog("codex")).toBe(true);
    expect(hasResetLog("gemini")).toBe(false);
    expect(hasResetLog("grok")).toBe(false);
    expect(hasResetLog("opencode")).toBe(false);
  });
});

describe("summarisePools gateway-only", () => {
  const rows = (provider: string, app: string) => [gw("m1", 100, 1, { provider, app }), gw("m2", 50, 0.5, { provider, app })];
  for (const tool of ["claude", "codex", "grok", "opencode", "gemini"]) {
    test(`${tool}: full coverage, no native record needed, every ledger row counted`, () => {
      const p: PoolRef = { tool, name: "p", members: [{ name: "m1", allowed: true }, { name: "m2", allowed: true }] };
      const period = ok(rows(tool, "agents-x"));
      const [s] = summarisePools([p], [], [], { ...resp(period, period), gatewayOnly: true });
      expect(s!.today.covered).toBe(2);
      expect(partialLabel(s!.today)).toBeUndefined();
      expect(s!.today.missing).toEqual([]);
      expect(s!.today.tokens).toBe(150);
      expect(s!.today.gatewayTokens).toBe(150);
      expect(s!.today.gatewayCoveredByNative).toBe(0);
    });
  }
  test("a tool with no native provider is gateway-only even when the flag is absent", () => {
    const p: PoolRef = { tool: "grok", name: "p", members: [{ name: "m1", allowed: true }] };
    const [s] = summarisePools([p], [], [], resp(ok(rows("grok", "other-app")), ok([])));
    expect(s!.today.covered).toBe(1);
    expect(partialLabel(s!.today)).toBeUndefined();
  });
  test("local mode still reports a missing native record", () => {
    const p: PoolRef = { tool: "claude", name: "p", members: [{ name: "m1", allowed: true }] };
    const [s] = summarisePools([p], [], [], resp(ok(rows("claude", "agents-x")), ok([])));
    expect(partialLabel(s!.today)).toBe("partial (0 of 1 members)");
  });
});
