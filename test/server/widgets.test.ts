import { describe, expect, test } from "bun:test";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { loadGatewayPoolRefs } from "../../src/server/gateway-registry.ts";
import { startWidgetsListener } from "../../src/server/serve.ts";
import { ServerLifecycle } from "../../src/server/lifecycle.ts";
import {
  PANELS,
  WidgetService,
  parseWidgetsLinkBase,
  parseWidgetsPort,
  widgetsHostAllowed,
  widgetsListenerFetch,
  type PanelModel,
  type WidgetSources,
} from "../../src/server/widgets.ts";
import { AGENT_ACTIVE_RULE } from "../../src/server/gateway-agents.ts";
import type { GatewayAgentSessionDto, GatewayAgentsDto } from "../../src/server/types.ts";

const BASE = "https://console.example.com";
const NOW = new Date("2026-11-20T10:00:00.000Z");

const limitsResult = (provider: string, name: string, windows: unknown[], extra: object = {}) => ({
  toolName: provider,
  provider,
  identity: { name },
  status: "live",
  windows,
  ...extra,
});

/** One running agent of the gateway list, started an hour before its latest request at `minutesAgo` minutes before the synthetic clock. */
function agentSession(sessionId: string | null, app: string, provider: string, identity: string, route: "pool" | "pin" | "unknown", minutesAgo: number): GatewayAgentSessionDto {
  const at = (m: number): string => new Date(Date.parse("2026-11-20T10:00:00.000Z") - m * 60_000).toISOString();
  return {
    sessionId, ...(sessionId === null ? { noSessionId: true as const } : {}), app, provider, identity, startedAt: at(minutesAgo + 60), lastRequestAt: at(minutesAgo), requests: 5,
    route, pool: route === "pool" ? app : null,
    accounts: sessionId === null ? [] : [{ identity, turns: 5, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, firstSeen: at(minutesAgo + 60), lastSeen: at(minutesAgo) }],
  };
}

const GATEWAY_AGENTS: GatewayAgentsDto = {
  source: "gateway-sessions",
  rule: AGENT_ACTIVE_RULE,
  windowMinutes: 10,
  total: 5,
  noSessionId: 0,
  groups: [
    { app: "agents-claude", provider: "claude", sessions: 3, noSessionId: 0, identities: [{ identity: "alice", sessions: 2 }, { identity: "bob", sessions: 1 }], lastSeen: "2026-11-20T09:58:00.000Z" },
    { app: "agents-codex", provider: "codex", sessions: 2, noSessionId: 0, identities: [{ identity: "carol", sessions: 2 }], lastSeen: "2026-11-20T09:50:00.000Z" },
  ],
  sessions: [
    agentSession("sess-a1-synthetic", "agents-claude", "claude", "alice", "pool", 2),
    agentSession("sess-a2-synthetic", "agents-claude", "claude", "alice", "pool", 3),
    agentSession("sess-a3-synthetic", "agents-claude", "claude", "bob", "pool", 4),
    agentSession("sess-b1-synthetic", "agents-codex", "codex", "carol", "pin", 10),
    agentSession(null, "agents-codex", "codex", "carol", "unknown", 10),
  ],
  unlisted: [],
  truncated: false,
  idle: [],
  projects: [{ project: null, total: 5, working: 0, waiting: 5, idle: 0 }],
  notes: [],
  error: null,
  asOf: "2026-11-20T10:00:00.000Z",
};

function sources(overrides: Partial<WidgetSources> = {}): WidgetSources & { calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const count = <T>(name: string, value: T) => async (): Promise<T> => {
    calls[name] = (calls[name] ?? 0) + 1;
    return value;
  };
  return {
    calls,
    limits: count("limits", {
      results: [
        limitsResult("anthropic", "alice", [
          { label: "session (5h)", category: "session", usedPercent: 96 },
          { label: "week (all)", category: "week", usedPercent: 40 },
          { label: "week (Model)", category: "week", usedPercent: 85, model: "Model" },
        ]),
        limitsResult("openai", "bob", [
          { label: "session (5h)", category: "session", usedPercent: 82.5 },
          { label: "week (all)", category: "week", usedPercent: 10 },
        ]),
        limitsResult("anthropic", "pool1", [{ label: "session (5h)", category: "session", usedPercent: 99 }], { identity: { name: "pool1", swapPool: {} } }),
        limitsResult("anthropic", "old", [{ label: "session (5h)", category: "session", usedPercent: 99 }], { identity: { name: "old", retired: true } }),
        limitsResult("openai", "gina", [{ label: "month", category: "month", usedPercent: 30 }, { label: "extra", category: "other", usedPercent: 50 }]),
        limitsResult("zai", "carol", [], { status: "unavailable", error: "no access at /srv/synthetic/key for carol@example.com" }),
      ],
    }),
    auth: count("auth", {
      entries: [
        { toolName: "claude", identity: "alice", state: "ok", expiresAt: "2026-11-21T10:00:00.000Z" },
        { toolName: "claude", identity: "frank", state: "ok", expiresAt: "2026-11-19T10:00:00.000Z" },
        { toolName: "claude", identity: "bob", state: "expiring" },
        { toolName: "codex", identity: "carol", state: "expired" },
        { toolName: "kimi", identity: "dave", state: "missing" },
        { toolName: "kimi", identity: "erin", state: "retired" },
        { toolName: "claude", identity: "pool", state: "gateway" },
      ],
    }),
    gatewayAgents: count("gatewayAgents", GATEWAY_AGENTS),
    gatewayUsage: async (days) => {
      calls.gatewayUsage = (calls.gatewayUsage ?? 0) + 1;
      expect(days).toBe(7);
      return {
        configured: true,
        rows: [
          { app: "app-a", consumer: "grp", provider: "claude", days: 7, tokens: 3_000_000 },
          { app: "app-b", provider: "codex", days: 7, tokens: 1_000_000 },
        ],
      };
    },
    claudeSwap: count("claudeSwap", [
      {
        pool: "shared",
        rows: [
          { name: "m1", active: true, allowed: true, usage: { status: "live", maxUtilization: 97 } },
          { name: "m2", active: false, allowed: true, usage: { status: "unavailable" } },
          { name: "m3", active: false, allowed: true, usage: { status: "rate-limited", maxUtilization: 100 } },
        ],
      },
    ]),
    pools: count("pools", [
      {
        tool: "claude",
        name: "agent-pool",
        active: "alice",
        members: [
          { name: "alice", allowed: true },
          { name: "dana", allowed: false },
        ],
      },
      {
        tool: "codex",
        name: "agent-pool",
        active: "bob",
        members: [{ name: "bob", allowed: true }],
      },
      {
        tool: "gemini",
        name: "agent-pool",
        members: [{ name: "carol", allowed: true }],
      },
    ]),
    spendGuard: () => ({
      running: true,
      accounts: [
        { accountId: "000000000000", budgetLimitUsd: 100, effectiveUsd: 85, breached: false, degraded: false, identities: ["alice"] },
        { accountId: "000000000001", effectiveUsd: 5, breached: false, degraded: true, identities: [] },
      ],
    }),
    ...overrides,
  } as WidgetSources & { calls: Record<string, number> };
}

async function panel(id: string, src: WidgetSources = sources()): Promise<PanelModel> {
  const res = await new WidgetService(src, () => NOW, BASE).get(id);
  expect(res.status).toBe(200);
  return res.body as PanelModel;
}

describe("widget list", () => {
  test("is the versioned wrapper of PanelInfo with the AIS plugin name, and links are empty without a base", () => {
    const list = new WidgetService(sources()).list();
    expect(list.version).toBe(1);
    expect(list.panels.map((p) => p.id)).toEqual(["limits", "identities", "agents", "gateway-usage", "claude-swap", "pools", "spend-guard"]);
    for (const info of list.panels) {
      expect(Object.keys(info).sort()).toEqual(["description", "id", "link", "plugin", "refreshSeconds", "title"]);
      expect(info.plugin).toBe("AIS Console");
      expect(info.link).toBe("");
    }
    const based = new WidgetService(sources(), () => NOW, BASE).list().panels;
    expect(based.find((p) => p.id === "limits")?.link).toBe(`${BASE}/limits`);
    expect(based.find((p) => p.id === "agents")?.link).toBe(`${BASE}/dashboard`);
    expect(based.find((p) => p.id === "gateway-usage")?.link).toBe(`${BASE}/gateway-apps`);
    expect(based.find((p) => p.id === "spend-guard")?.link).toBe("");
    expect(list.panels.find((p) => p.id === "agents")?.refreshSeconds).toBe(60);
    expect(PANELS.filter((p) => p.id !== "agents").every((p) => p.refreshSeconds === 300)).toBe(true);
  });
});

describe("panel mapping", () => {
  test("limits: fractions, thresholds, unknown rows and masked errors", async () => {
    const model = await panel("limits");
    expect(model).toMatchObject({ version: 1, id: "limits", generatedAt: NOW.toISOString(), link: `${BASE}/limits`, status: "crit" });
    const find = (label: string, detail: string) => model.rows.find((r) => r.label === label && r.detail === detail)!;
    expect(find("Anthropic / alice", "5-hour")).toMatchObject({ fraction: 0.96, status: "crit", value: "96%" });
    expect(find("Anthropic / alice", "Weekly")).toMatchObject({ fraction: 0.4, status: "ok" });
    expect(find("Anthropic / alice", "Weekly (Model)")).toMatchObject({ fraction: 0.85, status: "warn" });
    expect(find("OpenAI / bob", "5-hour")).toMatchObject({ fraction: 0.825, status: "warn" });
    expect(find("Z.ai / carol", "No limit data")).toMatchObject({ status: "unknown", value: "-" });
    expect(find("Z.ai / carol", "No limit data").fraction).toBeUndefined();
    expect(find("OpenAI / gina", "Monthly")).toMatchObject({ fraction: 0.3, status: "ok" });
    expect(find("OpenAI / gina", "Other (extra)")).toMatchObject({ fraction: 0.5, status: "ok" });
    // Pools and retired identities are skipped.
    expect(model.rows.map((r) => r.label)).not.toContain("Anthropic / pool1");
    expect(model.rows.map((r) => r.label)).not.toContain("Anthropic / old");
    expect(model.rows.map((r) => r.status)).toEqual(["crit", "warn", "warn", "unknown", "ok", "ok", "ok", "ok"]);
    // The summary counts only rows with data.
    expect(model.summary).toBe("7 windows: 1 critical, 2 high, 4 ok, 1 without data");
    expect(model.stats[0]).toMatchObject({ label: "Windows", value: "7" });
    const text = JSON.stringify(model);
    expect(text).not.toContain("/srv/");
    expect(text).not.toContain("carol@");
  });

  test("limits: boundaries are warn at 0.8 and crit at 0.95", async () => {
    const src = sources({
      limits: async () => ({
        results: [limitsResult("p", "a", [{ label: "x", category: "session", usedPercent: 80 }]), limitsResult("p", "b", [{ label: "x", category: "session", usedPercent: 95 }]), limitsResult("p", "c", [{ label: "x", category: "session", usedPercent: 79.9 }])],
      }),
    });
    const model = await panel("limits", src);
    expect(Object.fromEntries(model.rows.map((r) => [r.label, r.status]))).toEqual({ "P / a": "warn", "P / b": "crit", "P / c": "ok" });
  });

  test("limits: rows carry meta.resetsAt as ISO UTC from resetsAt or resetsAtMs, and omit meta without a reset", async () => {
    const ms = Date.parse("2026-11-20T15:00:00.000Z");
    const src = sources({
      limits: async () => ({
        results: [
          limitsResult("anthropic", "a", [
            { label: "session (5h)", category: "session", usedPercent: 50, resetsAt: "2026-11-20T13:00:00+02:00" },
            { label: "week (all)", category: "week", usedPercent: 20 },
            { label: "week (Model)", category: "week", usedPercent: 30, model: "Model", resetsAtMs: ms },
          ]),
          limitsResult("openai", "b", [{ label: "month", category: "month", usedPercent: 10, resetsAtMs: ms }]),
          limitsResult("openai", "c", [{ label: "session (5h)", category: "session", usedPercent: 5, resetsAt: "not a date" }]),
        ],
      }),
    });
    const model = await panel("limits", src);
    const find = (label: string, detail: string) => model.rows.find((r) => r.label === label && r.detail === detail)!;
    expect(find("Anthropic / a", "5-hour").meta).toEqual({ resetsAt: "2026-11-20T11:00:00.000Z" });
    expect(find("Anthropic / a", "Weekly")).not.toHaveProperty("meta");
    expect(find("Anthropic / a", "Weekly (Model)").meta).toEqual({ resetsAt: "2026-11-20T15:00:00.000Z" });
    expect(find("OpenAI / b", "Monthly").meta).toEqual({ resetsAt: "2026-11-20T15:00:00.000Z" });
    expect(find("OpenAI / c", "5-hour")).not.toHaveProperty("meta");
    // Other fields stay as they were.
    expect(find("Anthropic / a", "5-hour")).toMatchObject({ fraction: 0.5, value: "50%", status: "ok" });
  });

  test("limits: a group takes the reset of its fullest window, else the earliest reset", async () => {
    const src = sources({
      limits: async () => ({
        results: [
          limitsResult("p", "a", [
            { label: "x", category: "session", usedPercent: 10, resetsAt: "2026-11-20T11:00:00.000Z" },
            { label: "y", category: "session", usedPercent: 90, resetsAt: "2026-11-20T14:00:00.000Z" },
          ]),
          limitsResult("p", "b", [
            { label: "x", category: "session", usedPercent: 10, resetsAt: "2026-11-20T16:00:00.000Z" },
            { label: "y", category: "session", usedPercent: 90 },
            { label: "z", category: "session", usedPercent: 20, resetsAt: "2026-11-20T12:00:00.000Z" },
          ]),
        ],
      }),
    });
    const model = await panel("limits", src);
    const reset = (label: string) => model.rows.find((r) => r.label === label)?.meta?.resetsAt;
    expect(reset("P / a")).toBe("2026-11-20T14:00:00.000Z");
    expect(reset("P / b")).toBe("2026-11-20T12:00:00.000Z");
  });

  test("identities: counts per state, retired and pools excluded", async () => {
    const model = await panel("identities");
    expect(model.link).toBe(`${BASE}/auth`);
    expect(model.stats).toEqual([
      { label: "Logged in", value: "2", status: "ok" },
      { label: "Expiring", value: "1", status: "warn" },
      { label: "Expired", value: "1", status: "crit" },
      { label: "Logged out", value: "1", status: "crit" },
    ]);
    expect(model.rows).toHaveLength(5);
    // A past expiry on a logged-in identity shows the state, not the date.
    expect(model.rows.find((r) => r.label === "claude / alice")?.detail).toBe("Expires 2026-11-21T10:00:00.000Z");
    expect(model.rows.find((r) => r.label === "claude / frank")?.detail).toBe("Logged in");
    expect(model.rows.map((r) => r.label)).not.toContain("kimi / erin");
    expect(model.rows.map((r) => r.label)).not.toContain("claude / pool");
    expect(model.status).toBe("crit");
  });

  test("agents: the count is the gateway sessions, with the rule as text, and no local process is shown", async () => {
    const model = await panel("agents");
    expect(model.summary).toBe("5 agents running (gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id)");
    expect(model.status).toBe("ok");
    expect(model.stats).toEqual([
      { label: "claude", value: "3", status: "ok" },
      { label: "codex", value: "2", status: "ok" },
    ]);
    // One row per running agent (so a reader that counts rows gets the total), never one per local process.
    expect(model.rows).toHaveLength(5);
    expect(model.rows.map((r) => [r.label, r.detail, r.value])).toEqual([
      ["claude", "agents-claude / alice", "1h 2m"],
      ["claude", "agents-claude / alice", "1h 3m"],
      ["claude", "agents-claude / bob", "1h 4m"],
      ["codex", "carol", "1h 10m"],
      ["codex", "carol (route unknown)", "1h 10m"],
    ]);
    // The fields the Headlamp parser reads. A pool agent carries its pool; a pinned agent has none (direct).
    expect(model.rows[0]).toMatchObject({ tool: "claude", pool: "agents-claude", identity: "alice", activeIdentity: "alice", identitySource: "gateway-session", app: "agents-claude", provider: "claude", route: "pool", lastRequest: "2m" });
    expect(model.rows[0]!.identities).toEqual([expect.objectContaining({ identity: "alice", turns: 5, inputTokens: 10 })]);
    expect(model.rows[3]).toMatchObject({ pool: null, identity: "carol", route: "pin" });
    // An unknown route names neither a pool nor an identity: never a direct login.
    expect(model.rows[4]).toMatchObject({ pool: null, identity: null, activeIdentity: null, identitySource: "gateway-ledger", route: "unknown" });
    expect(model.tables).toHaveLength(1);
    expect(model.tables![0]!.title).toBe("Agents");
    expect(model.tables![0]!.columns.map((c) => c.key)).toEqual(["app", "provider", "pool", "identity", "tool", "state", "inFlight", "identitySource", "accounts", "age", "lastSeen"]);
    expect(model.tables![0]!.rows).toHaveLength(5);
    expect(model.tables![0]!.rows[0]).toEqual({ app: "agents-claude", provider: "claude", pool: "agents-claude", identity: "alice", tool: "claude", state: "waiting", inFlight: 0, identitySource: "gateway-session", accounts: "alice 5 turns", age: "1h 2m", lastSeen: "2m" });
    // No process of the console pod is listed: the panel holds the gateway sessions only.
    expect(model.tables).toHaveLength(1);
    const text = JSON.stringify(model);
    expect(text).not.toContain("/srv/");
  });

  test("agents: one agent reads as singular, none as 'No agents running'", async () => {
    const one = await panel("agents", sources({ gatewayAgents: async () => ({ ...GATEWAY_AGENTS, total: 1, groups: [GATEWAY_AGENTS.groups[1]!].map((g) => ({ ...g, sessions: 1, identities: [{ identity: "carol", sessions: 1 }] })), sessions: [GATEWAY_AGENTS.sessions[3]!] })}));
    expect(one.rows).toHaveLength(1);
    expect(one.summary).toBe("1 agent running (gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id)");
    expect(one.tables).toHaveLength(1);
    const none = await panel("agents", sources({ gatewayAgents: async () => ({ ...GATEWAY_AGENTS, total: 0, groups: [], sessions: [] }) }));
    expect(none.summary).toBe("No agents running (gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id)");
    expect(none.stats).toEqual([{ label: "Running", value: "0", status: "ok" }]);
    expect(none.status).toBe("ok");
  });

  test("agents: a cut session list still gives one row per counted agent, and the extra rows name nothing", async () => {
    const cut = await panel("agents", sources({ gatewayAgents: async () => ({ ...GATEWAY_AGENTS, total: 8, truncated: true }) }));
    expect(cut.rows).toHaveLength(8);
    expect(cut.tables![0]!.rows).toHaveLength(8);
    const extra = cut.rows.slice(5);
    expect(extra.every((r) => r.pool === null && r.identity === null && r.activeIdentity === null && r.identitySource === "gateway-truncated")).toBe(true);
  });

  test("agents: an unreadable ledger is an error row, never 0", async () => {
    const down = await panel("agents", sources({ gatewayAgents: async () => ({ ...GATEWAY_AGENTS, total: null, groups: [], error: "admin unreachable" }) }));
    expect(down.status).toBe("crit");
    expect(down.summary).toBe("Agent count unavailable: admin unreachable");
    expect(down.summary).not.toMatch(/\b0\b/);
    expect(down.stats).toEqual([]);
    expect(down.rows).toEqual([expect.objectContaining({ label: "Gateway sessions", detail: "admin unreachable", value: "error", status: "crit" })]);
    expect(down.tables).toBeUndefined();
    // A source that throws is the same error row.
    const thrown = await panel("agents", sources({ gatewayAgents: async () => { throw new Error("boom with /srv/synthetic/path"); } }));
    expect(thrown.status).toBe("crit");
    expect(thrown.summary).toBe("Agent count unavailable: gateway sessions unreadable");
  });

  test("gateway-usage: rows per app with token share, and honest unknown when not configured", async () => {
    const model = await panel("gateway-usage");
    expect(model.rows.map((r) => [r.label, r.value, r.fraction])).toEqual([["app-a", "3M", 0.75], ["app-b", "1M", 0.25]]);
    expect(model.stats).toEqual([{ label: "Apps", value: "2", status: "ok" }, { label: "Tokens", value: "4M", status: "ok" }]);
    expect(model.series).toBeUndefined();
    // The row label stays the key; the optional group carries the consumer, and a row without one has no group.
    expect(model.rows.map((r) => r.group)).toEqual(["grp", undefined]);
    expect(model.rows.map((r) => r.label)).toEqual(["app-a", "app-b"]);
    const off = await panel("gateway-usage", sources({ gatewayUsage: async () => ({ configured: false, rows: [] }) }));
    expect(off).toMatchObject({ status: "unknown", summary: "Gateway not configured", rows: [] });
  });

  test("no top-N cut and no Other bucket", async () => {
    const pairs = Array.from({ length: 60 }, (_, i) => ({ app: `app-${i}`, provider: "claude", days: 7, tokens: 1000 + i }));
    const usage = await panel("gateway-usage", sources({ gatewayUsage: async () => ({ configured: true, rows: pairs }) }));
    expect(usage.rows).toHaveLength(60);

    const groups = Array.from({ length: 70 }, (_, i) => ({ app: `app-${i}`, provider: `prov-${i % 6}`, sessions: 1, noSessionId: 0, identities: [{ identity: `id-${i}`, sessions: 1 }], lastSeen: NOW.toISOString() }));
    const listed = Array.from({ length: 70 }, (_, i) => agentSession(`sess-${i}-synthetic`, `app-${i}`, `prov-${i % 6}`, `id-${i}`, "pool", 1));
    const agents = await panel("agents", sources({ gatewayAgents: async () => ({ ...GATEWAY_AGENTS, total: 70, groups, sessions: listed }) }));
    expect(agents.rows).toHaveLength(70);
    expect(agents.stats).toHaveLength(6);
    expect(agents.stats.map((s) => s.label)).not.toContain("Other");
    expect(agents.stats.reduce((sum, s) => sum + Number(s.value), 0)).toBe(70);

    const spend = await panel(
      "spend-guard",
      sources({ spendGuard: () => ({ running: true, accounts: [{ accountId: "x", budgetLimitUsd: 100, effectiveUsd: 1, breached: false, degraded: false, identities: ["a", "b", "c", "d"] }] }) as never }),
    );
    expect(spend.rows[0]?.label).toBe("a, b, c, d");
  });

  test("claude-swap and spend-guard: unknown rows stay unknown, no ids leave", async () => {
    const swap = await panel("claude-swap");
    expect(swap.rows.map((r) => [r.label, r.status, r.fraction])).toEqual([["shared / m1", "crit", 0.97], ["shared / m3", "crit", 1], ["shared / m2", "unknown", undefined]]);
    const spend = await panel("spend-guard");
    expect(spend.rows.map((r) => [r.label, r.status, r.fraction])).toEqual([["alice", "warn", 0.85], ["Account 2", "unknown", undefined]]);
    expect(JSON.stringify(spend)).not.toContain("0000000000");
    const none = await panel("spend-guard", sources({ spendGuard: () => undefined }));
    expect(none).toMatchObject({ status: "unknown", summary: "Spend guard not running" });
  });

  test("claude-swap: members without direct usage take the limits fraction", async () => {
    const pool = (rows: Array<{ name: string; usage?: { status: string; maxUtilization?: number } }>) => async () => [{ pool: "shared", rows: rows.map((r) => ({ ...r, active: false, allowed: true })) }];
    const claude = (name: string, windows: unknown[], extra: object = {}) => limitsResult("anthropic", name, windows, { toolName: "claude", ...extra });
    const src = sources({
      limits: async () => ({
        results: [
          claude("alice", [
            { category: "session", usedPercent: 30 },
            { category: "week", usedPercent: 60 },
            { category: "week", usedPercent: 99, model: "Model" },
          ]),
          claude("bob", [{ category: "session", usedPercent: 82 }, { category: "week", usedPercent: 10 }]),
          claude("dora", [{ category: "session", usedPercent: 5 }]),
          limitsResult("openai", "erin", [{ category: "session", usedPercent: 90 }], { toolName: "codex" }),
        ],
      }),
      claudeSwap: pool([
        { name: "alice", usage: { status: "unavailable" } },
        { name: "bob", usage: { status: "unavailable" } },
        { name: "dora", usage: { status: "live", maxUtilization: 20 } },
        { name: "erin", usage: { status: "unavailable" } },
        { name: "frank" },
      ]),
    });
    const model = await panel("claude-swap", src);
    const byLabel = Object.fromEntries(model.rows.map((r) => [r.label, r]));
    expect(byLabel["shared / alice"]).toMatchObject({ detail: "Standby, weekly", fraction: 0.6, status: "ok" });
    expect(byLabel["shared / bob"]).toMatchObject({ detail: "Standby, 5-hour", fraction: 0.82, status: "warn" });
    expect(byLabel["shared / dora"]).toMatchObject({ detail: "Standby", fraction: 0.2 });
    expect(byLabel["shared / erin"]).toMatchObject({ detail: "Standby, usage unavailable", status: "unknown" });
    expect(byLabel["shared / frank"]).toMatchObject({ detail: "Standby, usage unavailable", status: "unknown" });
    const full = await panel("claude-swap", sources({ limits: src.limits, claudeSwap: pool([{ name: "alice" }, { name: "bob" }]) }));
    expect(full.status).toBe("warn");
  });

  test("pools: exposes multi-provider pools sharing the same name with structured meta and limits join", async () => {
    const src = sources({
      limits: async () => ({
        results: [
          limitsResult("anthropic", "alice", [
            { label: "session (5h)", category: "session", usedPercent: 96 },
            { label: "week (all)", category: "week", usedPercent: 40 },
          ], { toolName: "claude" }),
          limitsResult("openai", "bob", [
            { label: "session (5h)", category: "session", usedPercent: 82.5 },
            { label: "week (all)", category: "week", usedPercent: 10 },
          ], { toolName: "codex" }),
          limitsResult("google", "carol", [
            { label: "session (5h)", category: "session", usedPercent: 35 },
          ], { toolName: "gemini" }),
          limitsResult("zai", "erin", [], { toolName: "zai", status: "unavailable" }),
        ],
      }),
      pools: async () => [
        {
          tool: "claude",
          name: "agent-pool",
          active: "alice",
          members: [
            { name: "alice", allowed: true },
            { name: "dana", allowed: false },
          ],
        },
        {
          tool: "codex",
          name: "agent-pool",
          active: "bob",
          members: [{ name: "bob", allowed: true }],
        },
        {
          tool: "gemini",
          name: "agent-pool",
          members: [{ name: "carol", allowed: true }],
        },
        {
          tool: "zai",
          name: "zai-pool",
          members: [{ name: "erin", allowed: true }],
        },
      ],
    });
    const model = await panel("pools", src);
    expect(model).toMatchObject({ version: 1, id: "pools", title: "Pools", link: `${BASE}/limits`, status: "crit" });
    expect(model.stats).toEqual([
      { label: "Pools", value: "4", status: "ok" },
      { label: "Providers", value: "4", status: "ok" },
      { label: "Members", value: "5", status: "ok" },
      { label: "Active", value: "2", status: "ok" },
    ]);
    expect(model.summary).toBe("4 pools across 4 providers, 5 members, 2 active");
    const byLabel = Object.fromEntries(model.rows.map((r) => [r.label, r]));
    expect(byLabel["agent-pool / Anthropic / alice"]).toMatchObject({
      detail: "Active, 5-hour",
      value: "96%",
      fraction: 0.96,
      status: "crit",
      meta: { pool: "agent-pool", provider: "Anthropic", tool: "claude", identity: "alice", active: true, allowed: true },
    });
    expect(byLabel["agent-pool / OpenAI / bob"]).toMatchObject({
      detail: "Active, 5-hour",
      value: "82.5%",
      fraction: 0.825,
      status: "warn",
      meta: { pool: "agent-pool", provider: "OpenAI", tool: "codex", identity: "bob", active: true, allowed: true },
    });
    expect(byLabel["agent-pool / Google One AI / carol"]).toMatchObject({
      detail: "Standby, 5-hour",
      value: "35%",
      fraction: 0.35,
      status: "ok",
      meta: { pool: "agent-pool", provider: "Google One AI", tool: "gemini", identity: "carol", active: false, allowed: true },
    });
    expect(byLabel["agent-pool / Anthropic / dana"]).toMatchObject({
      detail: "Not allowed",
      value: "-",
      status: "unknown",
      meta: { pool: "agent-pool", provider: "Anthropic", tool: "claude", identity: "dana", active: false, allowed: false },
    });
    expect(byLabel["agent-pool / Anthropic / dana"]!.fraction).toBeUndefined();
    expect(byLabel["zai-pool / Z.ai / erin"]).toMatchObject({
      detail: "Standby",
      value: "-",
      status: "unknown",
      meta: { pool: "zai-pool", provider: "Z.ai", tool: "zai", identity: "erin", active: false, allowed: true },
    });
    expect(model.rows.map((r) => r.status)).toEqual(["crit", "warn", "unknown", "unknown", "ok"]);
  });

  test("pools: empty pools state returns unknown and keeps claude-swap intact", async () => {
    const empty = await panel("pools", sources({ pools: async () => [] }));
    expect(empty).toMatchObject({ status: "unknown", summary: "No pools", stats: [], rows: [] });
    const unset = await panel("pools", sources({ pools: undefined }));
    expect(unset).toMatchObject({ status: "unknown", summary: "No pools", stats: [], rows: [] });
    const swap = await panel("claude-swap");
    expect(swap.id).toBe("claude-swap");
    expect(swap.rows).toHaveLength(3);
  });

  test("pools: gateway mode reads all provider pools from the gateway store without local disk registries", async () => {
    const rows = [
      {
        path: ".claude/identities.json",
        kind: "registry" as const,
        account: null,
        sha256: "0".repeat(64),
        version: 1,
        content: Buffer.from(
          JSON.stringify({
            version: 1,
            identities: [
              { name: "alice", label: "Alice", configDir: "~/.claude-alice" },
              { name: "agent-pool", label: "Agent pool", configDir: "~/.claude-pool", swapPool: { accounts: ["alice"], active: "alice" } },
            ],
          }),
        ),
      },
      {
        path: ".codex/identities.json",
        kind: "registry" as const,
        account: null,
        sha256: "0".repeat(64),
        version: 1,
        content: Buffer.from(
          JSON.stringify({
            version: 1,
            identities: [
              { name: "bob", label: "Bob", configDir: "~/.codex-bob" },
              { name: "agent-pool", label: "Agent pool", configDir: "~/.codex-pool", swapPool: { accounts: ["bob"], active: "bob" } },
            ],
          }),
        ),
      },
    ];
    const store = {
      list: async () => rows.map(({ content: _c, ...meta }) => meta),
      get: async (paths: string[]) => rows.filter((r) => paths.includes(r.path)),
      put: async () => ({ ok: true as const, version: 1 }),
      close: async () => {},
    };
    const loaded = await loadGatewayPoolRefs(
      { store },
      async () => [{ tool: "gemini", name: "agent-pool", members: [{ name: "carol", allowed: true }] }],
    );
    expect(loaded).toEqual([
      { tool: "claude", name: "agent-pool", active: "alice", members: [{ name: "alice", allowed: true }] },
      { tool: "codex", name: "agent-pool", active: "bob", members: [{ name: "bob", allowed: true }] },
      { tool: "gemini", name: "agent-pool", members: [{ name: "carol", allowed: true }] },
    ]);

    const body = await panel(
      "pools",
      sources({
        pools: async () => loaded,
        limits: async () => ({
          results: [
            limitsResult("anthropic", "alice", [{ category: "session", usedPercent: 50 }], { toolName: "claude" }),
            limitsResult("openai", "bob", [{ category: "session", usedPercent: 90 }], { toolName: "codex" }),
          ],
        }),
      }),
    );
    expect(body.rows.map((r) => r.meta?.provider).sort()).toEqual(["Anthropic", "Google One AI", "OpenAI"]);
  });

  test("pools: gateway mode and poolsPanel exclude retired pools, retired members and deleted members", async () => {
    const rows = [
      {
        path: ".kimi-code/identities.json",
        kind: "registry" as const,
        account: null,
        sha256: "0".repeat(64),
        version: 1,
        content: Buffer.from(
          JSON.stringify({
            version: 1,
            identities: [
              { name: "work", label: "Work", configDir: "~/.kimi-work" },
              { name: "personal", label: "Personal", configDir: "~/.kimi-personal", retired: true },
              {
                name: "kimi-pool",
                label: "Kimi pool",
                configDir: "~/.kimi-pool",
                swapPool: { accounts: ["work", "personal", "deleted-account"], active: "personal" },
              },
              {
                name: "old-pool",
                label: "Old pool",
                configDir: "~/.kimi-old-pool",
                retired: true,
                swapPool: { accounts: ["work"], active: "work" },
              },
            ],
          }),
        ),
      },
    ];
    const store = {
      list: async () => rows.map(({ content: _c, ...meta }) => meta),
      get: async (paths: string[]) => rows.filter((r) => paths.includes(r.path)),
      put: async () => ({ ok: true as const, version: 1 }),
      close: async () => {},
    };
    const loaded = await loadGatewayPoolRefs({ store }, async () => []);
    expect(loaded).toEqual([{ tool: "kimi", name: "kimi-pool", members: [{ name: "work", allowed: true }] }]);
    expect(loaded[0]!.active).toBeUndefined();

    const body = await panel(
      "pools",
      sources({
        pools: async () => loaded,
        limits: async () => ({
          results: [
            limitsResult("kimi", "work", [{ category: "session", usedPercent: 40 }], { toolName: "kimi" }),
            limitsResult("kimi", "personal", [{ category: "session", usedPercent: 95 }], { toolName: "kimi", identity: { name: "personal", retired: true } }),
          ],
        }),
      }),
    );
    expect(body.rows.map((r) => r.label)).toEqual(["kimi-pool / Kimi / work"]);
    expect(body.summary).toBe("1 pool across 1 provider, 1 member, 0 active");
  });

  test("claude-swap: excludes retired and missing pool members", async () => {
    const src = sources({
      claudeSwap: async () => [
        {
          pool: "shared",
          rows: [
            { name: "alice", active: true, allowed: true, usage: { status: "live", maxUtilization: 45 } },
            { name: "retired-member", active: false, allowed: true, retired: true },
            { name: "deleted-member", active: false, allowed: true, missing: true },
          ],
        },
      ],
    });
    const model = await panel("claude-swap", src);
    expect(model.rows.map((r) => r.label)).toEqual(["shared / alice"]);
    expect(model.summary).toBe("1 pools, 1 members, 1 active");
  });

  test("masks email-shaped values in every string", async () => {
    const src = sources({ auth: async () => ({ entries: [{ toolName: "claude", identity: "who@example.com", state: "ok" }] }) });
    const model = await panel("identities", src);
    expect(JSON.stringify(model)).not.toContain("@");
  });
});

describe("service behaviour", () => {
  test("404 for an unknown id and a generic 502 for an unknown backend error", async () => {
    const logged = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      const service = new WidgetService(sources({ auth: async () => { throw new Error("boom for carol@example.com at /srv/synthetic/x"); } }), () => NOW);
      expect(await service.get("nope")).toEqual({ status: 404, body: { error: "unknown panel" } });
      const failed = await service.get("identities");
      expect(failed).toEqual({ status: 502, body: { error: "identities backend unavailable" } });
      expect(lines.join("\n")).toContain("boom for");
    } finally {
      console.error = logged;
    }
  });

  test("passes the message of a PanelError through (masked)", async () => {
    const off = sources({ gatewayUsage: async () => ({ configured: true, error: "admin unreachable", rows: [] }) });
    const failed = await new WidgetService(off, () => NOW).get("gateway-usage");
    expect(failed).toEqual({ status: 502, body: { error: "gateway usage unavailable" } });
  });

  test("remembers a failure briefly and serves the last good model while a refresh fails", async () => {
    let now = NOW.getTime();
    const realDateNow = Date.now;
    Date.now = () => now;
    const logged = console.error;
    console.error = () => {};
    try {
      let fail = true;
      let calls = 0;
      const src = sources({ limits: async () => { calls += 1; if (fail) throw new Error("down"); return { results: [] }; } });
      const service = new WidgetService(src, () => new Date(now));
      expect((await service.get("limits")).status).toBe(502);
      expect((await service.get("limits")).status).toBe(502);
      expect(calls).toBe(1);
      now += 61_000;
      fail = false;
      const good = await service.get("limits");
      expect(good.status).toBe(200);
      expect(calls).toBe(2);
      fail = true;
      now += 61_000;
      const stale = await service.get("limits");
      expect(stale).toEqual({ status: 200, body: good.body });
      const callsAfter = calls;
      await service.get("limits");
      expect(calls).toBe(callsAfter);
    } finally {
      Date.now = realDateNow;
      console.error = logged;
    }
  });

  test("caches a panel for its refreshSeconds and shares one in-flight build", async () => {
    let now = NOW.getTime();
    const src = sources();
    const realDateNow = Date.now;
    Date.now = () => now;
    try {
      const service = new WidgetService(src, () => new Date(now));
      await Promise.all([service.get("agents"), service.get("agents"), service.get("agents")]);
      expect(src.calls.gatewayAgents).toBe(1);
      now += 59_000;
      await service.get("agents");
      expect(src.calls.gatewayAgents).toBe(1);
      now += 2_000;
      await service.get("agents");
      expect(src.calls.gatewayAgents).toBe(2);
      await service.get("limits");
      now += 200_000;
      await service.get("limits");
      expect(src.calls.limits).toBe(1);
    } finally {
      Date.now = realDateNow;
    }
  });
});

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const headers = { Host: "127.0.0.1:47129" };
const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, widgets: new WidgetService(sources(), () => NOW), ...extra });

describe("main listener routes", () => {
  test("serve the list and one panel, and keep the console guard", async () => {
    const app = appWith({});
    const list = await app.request("/api/widgets", { headers });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { panels: unknown[] }).panels).toHaveLength(7);
    const one = await app.request("/api/widgets/agents", { headers });
    expect(one.status).toBe(200);
    expect(((await one.json()) as PanelModel).id).toBe("agents");
    expect((await app.request("/api/widgets/nope", { headers })).status).toBe(404);
    const guarded = appWith({ peerAddress: "203.0.113.9" });
    expect((await guarded.request("/api/widgets", { headers })).status).toBe(401);
    expect((await guarded.request("/api/widgets/agents", { headers })).status).toBe(401);
    expect((await app.request("/api/widgets", { headers: { Host: "evil.example" } })).status).not.toBe(200);
  });

  test("answer 502 when a backend fails", async () => {
    const app = appWith({ widgets: new WidgetService(sources({ limits: async () => { throw new Error("down"); } }), () => NOW) });
    expect((await app.request("/api/widgets/limits", { headers })).status).toBe(502);
  });
});

describe("widgets-only listener", () => {
  const service = new WidgetService(sources(), () => NOW);
  const call = (path: string, method = "GET", host = "192.0.2.7:8080") =>
    widgetsListenerFetch(service, new Request(`http://synthetic.invalid${path}`, { method, headers: { Host: host } }), new Set(["console.example.com"]));

  test("serves the widget routes and health without auth or CORS headers", async () => {
    expect((await call("/api/widgets")).status).toBe(200);
    expect((await call("/api/widgets/limits")).status).toBe(200);
    expect((await call("/api/widgets/nope")).status).toBe(404);
    const health = await call("/api/widgets-health");
    expect(await health.json()).toEqual({ ok: true });
    const res = await call("/api/widgets/limits");
    expect([...res.headers.keys()].filter((k) => k.startsWith("access-control"))).toEqual([]);
    const head = await call("/api/widgets", "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("answers 404 for every other path and 405 for other methods", async () => {
    for (const path of ["/api/status", "/api/limits", "/api/auth", "/api/widgets/a/b", "/", "/api/widgets-health/x", "/metrics"]) {
      expect((await call(path)).status).toBe(404);
    }
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      expect((await call("/api/widgets", method)).status).toBe(405);
      expect((await call("/api/widgets/limits", method)).status).toBe(405);
      expect((await call("/api/widgets-health", method)).status).toBe(405);
    }
    expect((await call("/api/status", "POST")).status).toBe(404);
  });

  test("checks the Host header: IP literals, loopback names and allowed vhosts only", async () => {
    for (const host of ["192.0.2.7:8080", "127.0.0.1", "localhost:9", "[::1]:8080", "[fd00::5]", "console.example.com"]) {
      expect((await call("/api/widgets-health", "GET", host)).status).toBe(200);
    }
    for (const host of ["rebind.example.net", "rebind.example.net:8080", "192.0.2.7.example.net", "[not-an-ip]", "fd00::5", ""]) {
      const res = await call("/api/widgets-health", "GET", host);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "host not allowed" });
    }
    expect(widgetsHostAllowed(null)).toBe(false);
    expect((await widgetsListenerFetch(service, new Request("http://synthetic.invalid/api/widgets"))).status).toBe(403);
  });

  test("shares the panel cache with the main listener", async () => {
    const src = sources();
    const shared = new WidgetService(src, () => NOW);
    await appWith({ widgets: shared }).request("/api/widgets/agents", { headers });
    await widgetsListenerFetch(shared, new Request("http://synthetic.invalid/api/widgets/agents", { headers: { Host: "192.0.2.7" } }));
    expect(src.calls.gatewayAgents).toBe(1);
  });
});

describe("parseWidgetsLinkBase", () => {
  test("is empty when unset, strips a trailing slash and rejects bad values", () => {
    expect(parseWidgetsLinkBase(undefined)).toEqual({});
    expect(parseWidgetsLinkBase(" ")).toEqual({});
    expect(parseWidgetsLinkBase("https://console.example.com/")).toEqual({ base: "https://console.example.com" });
    expect(parseWidgetsLinkBase("http://console.example.com:8080/ais")).toEqual({ base: "http://console.example.com:8080/ais" });
    for (const bad of ["/relative", "console.example.com", "ftp://console.example.com", "https://u:p@console.example.com", "https://console.example.com/?q=1", "javascript:alert(1)"]) {
      expect(parseWidgetsLinkBase(bad).error).toBeTruthy();
    }
  });
});

describe("parseWidgetsPort", () => {
  test("is off when unset and strict otherwise", () => {
    expect(parseWidgetsPort(undefined, 47129)).toEqual({});
    expect(parseWidgetsPort("  ", 47129)).toEqual({});
    expect(parseWidgetsPort("8080", 47129)).toEqual({ port: 8080 });
    for (const bad of ["0", "65536", "-1", "80a", "1.5", "0x50", "47129"]) expect(parseWidgetsPort(bad, 47129).error).toBeTruthy();
  });
});

describe("startWidgetsListener", () => {
  const freePort = (): number => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port!;
    void probe.stop(true);
    return port;
  };

  test("an invalid port logs an error and starts nothing", () => {
    const lines: string[] = [];
    const server = startWidgetsListener("99999", 47129, "127.0.0.1", new WidgetService(sources()), new ServerLifecycle(), (l) => lines.push(l));
    expect(server).toBeUndefined();
    expect(lines.join("\n")).toContain("AIS_WIDGETS_PORT");
  });

  test("is off when the variable is unset", () => {
    expect(startWidgetsListener(undefined, 47129, "127.0.0.1", new WidgetService(sources()), new ServerLifecycle())).toBeUndefined();
  });

  test("serves over HTTP, answers 503 while draining and stops accepting on stop", async () => {
    const port = freePort();
    const lifecycle = new ServerLifecycle();
    const server = startWidgetsListener(String(port), 47129, "127.0.0.1", new WidgetService(sources(), () => NOW), lifecycle)!;
    expect(server).toBeDefined();
    try {
      expect((await fetch(`http://127.0.0.1:${port}/api/widgets-health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/api/widgets/agents`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/api/limits`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/api/widgets`, { method: "POST" })).status).toBe(405);
      lifecycle.beginDrain();
      expect((await fetch(`http://127.0.0.1:${port}/api/widgets`)).status).toBe(503);
    } finally {
      await server.stop(true);
    }
    await expect(fetch(`http://127.0.0.1:${port}/api/widgets-health`)).rejects.toBeDefined();
  });
});
