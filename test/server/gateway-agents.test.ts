import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { loadGatewayAppRoutes, loadGatewayInflight, loadGatewayRecentUsage, loadGatewaySessions, mapGatewayAppProviders, mapGatewayAppRoutes, type GatewayAppRoutesView, type GatewayInflightView, type GatewayRecentUsageView, type GatewaySessionsView } from "../../src/gateway/usage-view.ts";
import { TOOL_CONFIGS, type LoadedFile } from "../../src/cli/identities/resolve-tool.ts";
import type { InflightRequestRow, ModelUsageRow, SessionUsage } from "../../src/gateway/types.ts";
import { AGENT_ACTIVE_RULE, AGENT_ACTIVE_WINDOW_MS, INFLIGHT_UNSUPPORTED_NOTE, LEDGER_SETTLE_MS, POOL_NAMES_UNREADABLE_NOTE, buildAgentProjectBreakdown, createGatewayAgentsSource, mergeAgentPods, poolNameUnknownNote, summariseGatewayAgents, withAppPoolNames } from "../../src/server/gateway-agents.ts";
import { loadPoolsByProvider, poolRefsWithRetired, poolsByProvider, type PoolRefWithRetired } from "../../src/server/pools-usage.ts";
import { WidgetService, type PanelModel } from "../../src/server/widgets.ts";
import type { GatewayAgentsDto } from "../../src/server/types.ts";

const NOW = new Date("2026-11-30T02:00:00.000Z");
const ago = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const session = (key: string, app: string, provider: string, identity: string, minutesAgo: number): SessionUsage => ({
  sessionKey: key,
  provider,
  app,
  client: null,
  activeIdentity: identity,
  identities: [],
  turns: 1,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estCostUsd: 0,
  unpricedRequests: 0,
  failedRequests: 0,
  toolCalls: 0,
  toolErrors: 0,
  models: [],
  firstTs: ago(minutesAgo + 60),
  lastTs: ago(minutesAgo),
});

const NO_REQUESTS: GatewayRecentUsageView = { configured: true, rows: [] };

/** One request ledger row (admin `/usage/models`): the requests of one account on one app and model, with first and last time. */
const reqRow = (app: string, provider: string, identity: string, requests: number, firstAgo: number, lastAgo: number, model: string | null = "synthetic-model"): ModelUsageRow => ({
  provider, identity, app, model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests, firstTs: ago(firstAgo), lastTs: ago(lastAgo),
});
const reqView = (rows: ModelUsageRow[], over: Partial<GatewayRecentUsageView> = {}): GatewayRecentUsageView => ({ configured: true, rows, ...over });

const view = (sessions: SessionUsage[], over: Partial<GatewaySessionsView> = {}): GatewaySessionsView => ({ configured: true, sessions, ...over });

/** A synthetic ledger: five active sessions in two apps, and two sessions that stopped. */
const LEDGER = [
  session("sess-0001-synthetic", "agents-claude", "claude", "alice", 0),
  session("sess-0002-synthetic", "agents-claude", "claude", "alice", 3),
  session("sess-0003-synthetic", "agents-claude", "claude", "bob", 9),
  session("sess-0004-synthetic", "agents-codex", "codex", "carol", 5),
  session("sess-0005-synthetic", "agents-codex", "codex", "carol", 1),
  session("sess-0006-synthetic", "agents-claude", "claude", "alice", 11),
  session("sess-0007-synthetic", "agents-claude", "claude", "alice", 600),
];

describe("running agents from the gateway session ledger", () => {
  test("the rule: a session counts when its newest request is inside the window", () => {
    expect(AGENT_ACTIVE_WINDOW_MS).toBe(10 * 60_000);
    expect(AGENT_ACTIVE_RULE).toBe("gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id");
    const dto = summariseGatewayAgents(view(LEDGER), NOW, NO_REQUESTS);
    expect(dto.total).toBe(5);
    expect(dto.error).toBeNull();
    expect(dto.rule).toBe(AGENT_ACTIVE_RULE);
    expect(dto.windowMinutes).toBe(10);
    // Exactly at the edge counts; one second older does not.
    const edge = summariseGatewayAgents(view([session("sess-edge-synthetic", "a", "claude", "x", 10)]), NOW, NO_REQUESTS);
    expect(edge.total).toBe(1);
    const past = summariseGatewayAgents(view([{ ...session("sess-past-synthetic", "a", "claude", "x", 10), lastTs: new Date(NOW.getTime() - AGENT_ACTIVE_WINDOW_MS - 1000).toISOString() }]), NOW, NO_REQUESTS);
    expect(past.total).toBe(0);
    expect(past.error).toBeNull();
    // A session with an unreadable time never counts.
    expect(summariseGatewayAgents(view([{ ...LEDGER[0]!, lastTs: "not a date" }]), NOW, NO_REQUESTS).total).toBe(0);
  });

  test("groups per app and provider, with the account that serves each session, busiest first", () => {
    const dto = summariseGatewayAgents(view(LEDGER), NOW, NO_REQUESTS);
    expect(dto.groups).toEqual([
      { app: "agents-claude", provider: "claude", sessions: 3, noSessionId: 0, identities: [{ identity: "alice", sessions: 2 }, { identity: "bob", sessions: 1 }], lastSeen: ago(0) },
      { app: "agents-codex", provider: "codex", sessions: 2, noSessionId: 0, identities: [{ identity: "carol", sessions: 2 }], lastSeen: ago(1) },
    ]);
    expect(dto.groups.reduce((n, g) => n + g.sessions, 0)).toBe(dto.total as number);
    // The same app under two providers is two groups.
    const two = summariseGatewayAgents(view([session("sess-a-synthetic", "shared", "claude", "x", 1), session("sess-b-synthetic", "shared", "codex", "y", 1)]), NOW, NO_REQUESTS);
    expect(two.groups.map((g) => [g.app, g.provider, g.sessions])).toEqual([["shared", "claude", 1], ["shared", "codex", 1]]);
  });

  test("the list holds every running session, newest request first, with its account and request count", () => {
    const dto = summariseGatewayAgents(view(LEDGER), NOW, NO_REQUESTS);
    expect(dto.sessions.map((s) => s.sessionId)).toEqual(["sess-0001-synthetic", "sess-0005-synthetic", "sess-0002-synthetic", "sess-0004-synthetic", "sess-0003-synthetic"]);
    expect(dto.sessions[0]).toMatchObject({ app: "agents-claude", provider: "claude", identity: "alice", requests: 1, lastRequestAt: ago(0) });
    expect(dto.sessions).toHaveLength(dto.total as number);
    // An unreadable ledger lists nothing and says why.
    expect(summariseGatewayAgents({ configured: true, sessions: [], error: "admin unreachable" }, NOW, NO_REQUESTS).sessions).toEqual([]);
  });

  test("an admin that cut its list: the total comes from the admin totals and the flag says so", () => {
    const cut = summariseGatewayAgents(view(LEDGER.slice(0, 3), { truncated: true, totalSessions: 1500 }), NOW, NO_REQUESTS);
    expect(cut.truncated).toBe(true);
    expect(cut.total).toBe(1500);
    expect(cut.groups.reduce((n, g) => n + g.sessions, 0)).toBe(3);
    expect(summariseGatewayAgents(view(LEDGER, { truncated: false, totalSessions: 99 }), NOW, NO_REQUESTS).total).toBe(5);
  });

  test("an unreadable ledger gives an error and a null total, never 0", () => {
    const failed = summariseGatewayAgents({ configured: true, sessions: [], error: "admin unreachable" }, NOW, NO_REQUESTS);
    expect(failed).toMatchObject({ total: null, error: "admin unreachable", groups: [], truncated: false });
    const off = summariseGatewayAgents({ configured: false, sessions: [] }, NOW, NO_REQUESTS);
    expect(off.total).toBeNull();
    expect(off.error).toBe("gateway admin is not configured");
  });

  test("the shared source reads once inside its cache time and turns a throw into an error", async () => {
    let now = NOW.getTime();
    let reads = 0;
    const since: Date[] = [];
    const source = createGatewayAgentsSource({
      now: () => new Date(now),
      sessions: async (s) => {
        reads += 1;
        since.push(s);
        return view(LEDGER);
      },
      requests: async () => NO_REQUESTS,
    });
    const [a, b] = await Promise.all([source(), source()]);
    expect(reads).toBe(1);
    expect(a.total).toBe(5);
    expect(b).toEqual(a);
    // The read asks only for the window.
    expect(since[0]!.toISOString()).toBe(ago(10));
    now += 11_000;
    await source();
    expect(reads).toBe(2);

    const broken = createGatewayAgentsSource({ now: () => NOW, sessions: async () => { throw new Error("boom at /srv/synthetic/path"); }, requests: async () => NO_REQUESTS });
    const dto = await broken();
    expect(dto.total).toBeNull();
    expect(dto.error).toBe("admin unreachable");
    expect(JSON.stringify(dto)).not.toContain("/srv/");
  });
});

/** A claude session with its per-account entry filled, so the request ledger can be matched against it. */
const claudeSession = (key: string, identity: string, minutesAgo: number, turns: number, failed = 0): SessionUsage => ({
  ...session(key, "agents-claude", "claude", identity, minutesAgo),
  turns,
  identities: [{ identity, turns, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: failed, toolCalls: 0, toolErrors: 0, models: [], firstTs: ago(minutesAgo + 5), lastTs: ago(minutesAgo) }],
});

describe("agents with no session id", () => {
  // The fault of 30 Nov: nineteen claude sessions had ids, and codex, grok, kimi and zai apps sent requests with none.
  const sessions = view([claudeSession("sess-c001-synthetic", "personal", 1, 4), claudeSession("sess-c002-synthetic", "personal", 2, 3, 1)]);
  const requests = reqView([
    // Claude: 4 + 3 served and 1 failed turn are all explained by the two sessions.
    reqRow("agents-claude", "claude", "personal", 5, 6, 1, "synthetic-model-a"),
    reqRow("agents-claude", "claude", "personal", 3, 6, 2, "synthetic-model-b"),
    // No session id in the ledger: counted once per app and account, however many requests.
    reqRow("t3-codex-a", "codex", "carol", 40, 9, 0),
    reqRow("t3-codex-a", "codex", "carol", 7, 8, 3, "synthetic-model-b"),
    reqRow("t3-codex-a", "codex", "dave", 2, 4, 4),
    reqRow("t3-grok-synthetic", "grok", "erin", 12, 7, 2),
    reqRow("t3-kimi-pool", "kimi", "frank", 1, 1, 1),
    reqRow("agents-zai", "zai", "gina", 6, 5, 5, null),
    // Older than the window: not counted. Account "-" (refused before an account was chosen): not counted.
    reqRow("t3-old", "codex", "hana", 9, 90, 80),
    reqRow("t3-refused", "codex", "-", 9, 2, 1),
  ]);

  test("claude sessions plus codex, grok, kimi and zai with no session id: each app and account counts once", () => {
    const dto = summariseGatewayAgents(sessions, NOW, requests);
    expect(dto.error).toBeNull();
    // Two claude sessions, plus codex carol, codex dave, grok erin, kimi frank, zai gina.
    expect(dto.total).toBe(7);
    expect(dto.noSessionId).toBe(5);
    expect(dto.groups.map((g) => [g.app, g.provider, g.sessions, g.noSessionId])).toEqual([
      ["agents-claude", "claude", 2, 0],
      ["t3-codex-a", "codex", 2, 2],
      ["agents-zai", "zai", 1, 1],
      ["t3-grok-synthetic", "grok", 1, 1],
      ["t3-kimi-pool", "kimi", 1, 1],
    ]);
    expect(dto.groups.find((g) => g.app === "t3-codex-a")!.identities).toEqual([{ identity: "carol", sessions: 1 }, { identity: "dave", sessions: 1 }]);
    expect(dto.groups.reduce((n, g) => n + g.sessions, 0)).toBe(dto.total as number);
    expect(dto.sessions).toHaveLength(dto.total as number);
    expect(dto.sessions.filter((s) => s.noSessionId)).toHaveLength(5);
    // The entry says what it is: no id, the request count the sessions do not explain, and the first and last request of the group.
    const carol = dto.sessions.find((s) => s.identity === "carol")!;
    expect(carol).toMatchObject({ sessionId: null, noSessionId: true, app: "t3-codex-a", provider: "codex", requests: 47, startedAt: ago(9), lastRequestAt: ago(0) });
    // A session with an id has no such flag.
    expect(dto.sessions.find((s) => s.sessionId === "sess-c001-synthetic")).not.toHaveProperty("noSessionId");
    expect(dto.rule).toContain("plus one per app and account with model requests but no session id");
  });

  // An account call (usage, limits, billing, profile), a model list and a served pool answer write a ledger row with no model and no tokens.
  const probeRow = (app: string, provider: string, identity: string, requests: number, lastAgo: number): ModelUsageRow => ({
    ...reqRow(app, provider, identity, requests, lastAgo + 1, lastAgo, null),
    inputTokens: 0,
    outputTokens: 0,
  });

  test("probe-only apps are not agents; an app with model requests counts once; claude sessions are unchanged", () => {
    const rows = reqView([
      // Claude sessions with ids: the same rows as above.
      reqRow("agents-claude", "claude", "personal", 5, 6, 1, "synthetic-model-a"),
      reqRow("agents-claude", "claude", "personal", 3, 6, 2, "synthetic-model-b"),
      // Probes of the same claude app and account (no model, no tokens) must not look like a client with no id.
      probeRow("agents-claude", "claude", "personal", 4, 1),
      // Probe-only apps: one request each, no model turn.
      probeRow("probe-agent-claude-a", "claude", "alice", 1, 2),
      probeRow("probe-agent-codex-a", "codex", "carol", 1, 3),
      probeRow("probe-agent-grok-a", "grok", "erin", 2, 3),
      probeRow("probe-agent-kimi-a", "kimi", "frank", 1, 4),
      // An app with model turns and probes: one agent with no session id.
      reqRow("t3-codex-a", "codex", "carol", 4, 9, 0),
      probeRow("t3-codex-a", "codex", "carol", 6, 0),
    ]);
    const dto = summariseGatewayAgents(sessions, NOW, rows);
    expect(dto.error).toBeNull();
    expect(dto.total).toBe(3);
    expect(dto.noSessionId).toBe(1);
    expect(dto.sessions.map((s) => s.app).sort()).toEqual(["agents-claude", "agents-claude", "t3-codex-a"]);
    const codex = dto.sessions.find((s) => s.app === "t3-codex-a")!;
    expect(codex).toMatchObject({ sessionId: null, noSessionId: true, requests: 4 });
    expect(dto.groups.some((g) => g.app.startsWith("probe-agent"))).toBe(false);
  });

  test("a row with tokens but no model, and a failed model request, still count", () => {
    const rows = reqView([
      reqRow("t3-tokens-only", "grok", "erin", 3, 5, 1, null),
      { ...probeRow("t3-failed-turn", "codex", "carol", 2, 1), model: "synthetic-model-a" },
      probeRow("t3-probe-only", "kimi", "frank", 9, 1),
    ]);
    const dto = summariseGatewayAgents(view([]), NOW, rows);
    expect(dto.total).toBe(2);
    expect(dto.sessions.map((s) => s.app).sort()).toEqual(["t3-failed-turn", "t3-tokens-only"]);
  });

  test("a probe-only window is no agent, and an unreadable request ledger is still an error, never 0", () => {
    const probes = summariseGatewayAgents(view([]), NOW, reqView([probeRow("probe-agent-opencode-a", "opencode", "ivan", 1, 1)]));
    expect(probes).toMatchObject({ total: 0, noSessionId: 0, error: null });
    const down = summariseGatewayAgents(view([]), NOW, { configured: true, rows: [], error: "admin answered 503" });
    expect(down.total).toBeNull();
  });

  test("routeKind counts model-route refusals with no model, skips account/side probes, and falls back on legacy rows", () => {
    const rows = reqView([
      // Model-route refusal with no model and no tokens (e.g. daily_cap before body read): IS counted.
      { ...probeRow("t3-daily-cap", "claude", "alice", 2, 1), routeKind: "model" },
      // Account and side/probe calls with no model: NOT counted.
      { ...probeRow("probe-models-list", "codex", "carol", 3, 1), routeKind: "side" },
      { ...probeRow("probe-account-usage", "claude", "bob", 4, 1), routeKind: "account" },
      // Legacy row (routeKind = null, model = null, 0 tokens): NOT counted.
      { ...probeRow("legacy-probe", "grok", "erin", 5, 1), routeKind: null },
      // Legacy row (routeKind = null, model present): IS counted via fallback.
      { ...probeRow("legacy-model-fail", "kimi", "frank", 1, 1), model: "synthetic-model-a", routeKind: null },
      // Side probe on the same app/account as a model-route refusal does not inflate request count.
      { ...probeRow("t3-daily-cap", "claude", "alice", 7, 1), routeKind: "side" },
    ]);
    const dto = summariseGatewayAgents(view([]), NOW, rows);
    expect(dto.error).toBeNull();
    expect(dto.total).toBe(2);
    expect(dto.noSessionId).toBe(2);
    expect(dto.sessions.map((s) => s.app).sort()).toEqual(["legacy-model-fail", "t3-daily-cap"]);
    expect(dto.sessions.find((s) => s.app === "t3-daily-cap")?.requests).toBe(2);
  });

  test("requests that carry a session id never count a second time", () => {
    const dto = summariseGatewayAgents(sessions, NOW, reqView([reqRow("agents-claude", "claude", "personal", 8, 6, 1)]));
    expect(dto.total).toBe(2);
    expect(dto.noSessionId).toBe(0);
    // Requests beyond what the sessions explain in one account are a client with no id, once.
    const more = summariseGatewayAgents(sessions, NOW, reqView([reqRow("agents-claude", "claude", "personal", 20, 6, 0)]));
    expect(more.total).toBe(3);
    expect(more.noSessionId).toBe(1);
    expect(more.groups).toEqual([expect.objectContaining({ app: "agents-claude", sessions: 3, noSessionId: 1 })]);
  });

  test("a cut session list: a group no listed session names is reported apart and stays out of the total", () => {
    const cut = summariseGatewayAgents({ ...sessions, truncated: true, totalSessions: 300 }, NOW, reqView([reqRow("agents-claude", "claude", "personal", 900, 6, 0), reqRow("t3-codex-a", "codex", "carol", 3, 6, 2)]));
    // The codex group may be a session the cut removed, so it is not guessed to be an agent with no id.
    expect(cut.noSessionId).toBe(0);
    expect(cut.total).toBe(300);
    expect(cut.truncated).toBe(true);
    expect(cut.unlisted).toEqual([{ app: "t3-codex-a", provider: "codex", identity: "carol", requests: 3, lastRequestAt: ago(2) }]);
    expect(cut.sessions.some((s) => s.noSessionId)).toBe(false);
    // A list that is not cut has none.
    expect(summariseGatewayAgents(sessions, NOW, reqView([reqRow("t3-codex-a", "codex", "carol", 3, 6, 2)])).unlisted).toEqual([]);
  });

  test("a session whose requests all failed explains its failed requests and is not read as a client with no id", () => {
    const failedOnly = (key: string, identity: string, failed: number, firstAgo: number, lastAgo: number, app = "agents-claude") => ({ sessionKey: key, provider: "claude", app, identity, failedRequests: failed, firstTs: ago(firstAgo), lastTs: ago(lastAgo) });
    const withFailed = view(sessions.sessions, { failedOnly: [failedOnly("sess-f001-synthetic", "personal", 3, 5, 2)] });
    // The request ledger holds the 7 served and 1 failed turns of the two sessions, plus the 3 failed requests of the third session.
    const dto = summariseGatewayAgents(withFailed, NOW, reqView([reqRow("agents-claude", "claude", "personal", 11, 6, 1)]));
    expect(dto.noSessionId).toBe(0);
    expect(dto.total).toBe(3);
    expect(dto.sessions.find((s) => s.sessionId === "sess-f001-synthetic")).toMatchObject({ identity: "personal", requests: 3, startedAt: ago(5), lastRequestAt: ago(2) });
    expect(dto.sessions.find((s) => s.sessionId === "sess-f001-synthetic")).not.toHaveProperty("noSessionId");
    // The same requests without the failed-only list show the false agent (the fault of the review).
    expect(summariseGatewayAgents(sessions, NOW, reqView([reqRow("agents-claude", "claude", "personal", 11, 6, 1)])).noSessionId).toBe(1);
    // A session on two accounts that failed on both is one agent, on the account of its newest failed request.
    const two = summariseGatewayAgents(view([], { failedOnly: [failedOnly("sess-f002-synthetic", "personal", 2, 6, 4), failedOnly("sess-f002-synthetic", "spare", 1, 3, 1)] }), NOW, reqView([reqRow("agents-claude", "claude", "personal", 2, 6, 4), reqRow("agents-claude", "claude", "spare", 1, 3, 1)]));
    expect(two.total).toBe(1);
    expect(two.noSessionId).toBe(0);
    expect(two.sessions[0]).toMatchObject({ sessionId: "sess-f002-synthetic", identity: "spare", requests: 3, lastRequestAt: ago(1) });
    // The failed-only account of a session that also has served turns on another account is not a new agent, and its requests are explained.
    const mixed = summariseGatewayAgents(view(sessions.sessions, { failedOnly: [failedOnly("sess-c001-synthetic", "spare", 2, 4, 3)] }), NOW, reqView([reqRow("agents-claude", "claude", "personal", 8, 6, 1), reqRow("agents-claude", "claude", "spare", 2, 4, 3)]));
    expect(mixed.total).toBe(2);
    expect(mixed.noSessionId).toBe(0);
    // Failed requests older than the window do not make a session.
    expect(summariseGatewayAgents(view([], { failedOnly: [failedOnly("sess-f003-synthetic", "personal", 2, 40, 30)] }), NOW, NO_REQUESTS).total).toBe(0);
  });

  test("an unreadable request ledger is an error and a null total, never a smaller count", () => {
    const down = summariseGatewayAgents(sessions, NOW, { configured: true, rows: [], error: "admin answered 503" });
    expect(down).toMatchObject({ total: null, noSessionId: 0, error: "request ledger: admin answered 503", groups: [], sessions: [] });
    const off = summariseGatewayAgents(sessions, NOW, { configured: false, rows: [] });
    expect(off.total).toBeNull();
    // A failed session read keeps its own reason.
    expect(summariseGatewayAgents({ configured: true, sessions: [], error: "admin answered 500" }, NOW, requests)).toMatchObject({ total: null, error: "admin answered 500" });
  });

  test("the shared source reads both ledgers for the same window and turns a request read that throws into an error", async () => {
    const asked: string[] = [];
    const source = createGatewayAgentsSource({
      now: () => NOW,
      sessions: async (s) => {
        asked.push(`sessions ${s.toISOString()}`);
        return sessions;
      },
      requests: async (s) => {
        asked.push(`requests ${s.toISOString()}`);
        return requests;
      },
    });
    expect((await source()).total).toBe(7);
    expect(asked).toEqual([`sessions ${ago(10)}`, `requests ${ago(10)}`]);
    // Both reads also get one shared upper bound, set back from now by the settle time (more than twice the 2 s flush of the gateway buffer).
    expect(LEDGER_SETTLE_MS).toBeGreaterThanOrEqual(2 * 2_000);
    const bounds: Date[] = [];
    const bounded = createGatewayAgentsSource({ now: () => NOW, sessions: async (_s, until) => { bounds.push(until); return sessions; }, requests: async (_s, until) => { bounds.push(until); return requests; } });
    await bounded();
    expect(bounds).toHaveLength(2);
    expect(bounds[0]!.getTime()).toBe(bounds[1]!.getTime());
    expect(bounds[0]!.getTime()).toBe(NOW.getTime() - LEDGER_SETTLE_MS);
    const broken = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => { throw new Error("boom at /srv/synthetic/path"); } });
    const dto = await broken();
    expect(dto.total).toBeNull();
    expect(dto.error).toBe("request ledger: admin unreachable");
    expect(JSON.stringify(dto)).not.toContain("/srv/");
  });

  test("a flush between the two reads does not make a false agent or hide a real one", async () => {
    // A synthetic gateway: rows wait in a buffer and the buffer writes them to the ledger on a timer (the flush). A read sees the ledger only.
    // One claude session answers a request now. The flush happens between the session read and the request read.
    type Row = { ts: number; app: string; identity: string };
    const ledger: Row[] = [{ ts: NOW.getTime() - 3 * 60_000, app: "agents-claude", identity: "personal" }];
    const buffer: Row[] = [{ ts: NOW.getTime() - 1_000, app: "agents-claude", identity: "personal" }];
    const flush = (): void => void ledger.push(...buffer.splice(0));
    const inWindow = (since: Date, until: Date): Row[] => ledger.filter((r) => r.ts >= since.getTime() && r.ts < until.getTime());
    const readSessions = async (since: Date, until: Date): Promise<GatewaySessionsView> => {
      const rows = inWindow(since, until);
      const last = Math.max(...rows.map((r) => r.ts));
      flush();
      return view([{ ...claudeSession("sess-r001-synthetic", "personal", (NOW.getTime() - last) / 60_000, rows.length), lastTs: new Date(last).toISOString() }]);
    };
    const readRequests = async (since: Date, until: Date): Promise<GatewayRecentUsageView> => {
      const rows = inWindow(since, until);
      return reqView([{ ...reqRow("agents-claude", "claude", "personal", rows.length, 5, 0), lastTs: new Date(Math.max(...rows.map((r) => r.ts))).toISOString() }]);
    };
    const dto = await createGatewayAgentsSource({ now: () => NOW, sessions: readSessions, requests: readRequests })();
    // The request of one second ago is in neither read, so the two ledgers agree: one session, no agent with no id.
    expect(dto.noSessionId).toBe(0);
    expect(dto.total).toBe(1);
    expect(dto.sessions[0]).toMatchObject({ sessionId: "sess-r001-synthetic", requests: 1 });
    // Without the shared bound (the fault), the same flush shows the request in the second read only: a false agent.
    ledger.length = 1;
    buffer.push({ ts: NOW.getTime() - 1_000, app: "agents-claude", identity: "personal" });
    const far = new Date(NOW.getTime() + 60_000);
    const sessionsRead = await readSessions(new Date(NOW.getTime() - AGENT_ACTIVE_WINDOW_MS), new Date(NOW.getTime() - 500));
    const requestsRead = await readRequests(new Date(NOW.getTime() - AGENT_ACTIVE_WINDOW_MS), far);
    expect(summariseGatewayAgents(sessionsRead, NOW, requestsRead).noSessionId).toBe(1);
  });

  test("the API and the widget give the same number and say how many have no session id", async () => {
    const apps = async () => ({ configured: true, routes: new Map<string, "pool" | "pin">([["agents-claude", "pool"], ["t3-codex-a", "pin"]]), providers: new Map([["agents-claude", "claude"], ["t3-codex-a", "codex"]]) });
    const gatewayAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => requests, apps, poolNames: async () => new Map([["claude", [{ name: "agent-pool", members: ["personal"] }]]]) });
    const widgets = new WidgetService({
      limits: async () => ({ results: [] }),
      auth: async () => ({ entries: [] }),
      gatewayAgents,
      gatewayUsage: async () => ({ configured: false, rows: [] }),
    }, () => NOW);
    const app = createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), widgets, gatewayAgents });
    const res = await app.request("/api/processes", { headers: { Host: "127.0.0.1:47129" } });
    const api = (await res.json()) as { gateway: GatewayAgentsDto };
    const panel = (await widgets.get("agents")).body as PanelModel;
    expect(api.gateway.total).toBe(7);
    expect(api.gateway.noSessionId).toBe(5);
    expect(panel.summary).toBe(`7 agents running (${AGENT_ACTIVE_RULE})`);
    // One row per agent: the row count is the total.
    expect(panel.rows).toHaveLength(7);
    expect(panel.tables![0]!.rows).toHaveLength(7);
    const codex = panel.rows.filter((r) => r.app === "t3-codex-a");
    expect(codex).toHaveLength(2);
    expect(codex.every((r) => r.identitySource === "gateway-ledger")).toBe(true);
    expect(codex.map((r) => r.identity).sort()).toEqual(["carol", "dave"]);
    // The pool comes from the app route: a pool app gives the name of its AIS pool (not the app name), a pinned app gives none.
    expect(codex.map((r) => [r.pool, r.route])).toEqual([[null, "pin"], [null, "pin"]]);
    const claude = panel.rows.filter((r) => r.app === "agents-claude");
    expect(claude.map((r) => [r.pool, r.identity, r.route])).toEqual([["agent-pool", "personal", "pool"], ["agent-pool", "personal", "pool"]]);
    // The ledger error shows as an error in both.
    const downAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => ({ configured: true, rows: [], error: "admin answered 503" }) });
    const down = new WidgetService({ limits: async () => ({ results: [] }), auth: async () => ({ entries: [] }), gatewayAgents: downAgents, gatewayUsage: async () => ({ configured: false, rows: [] }) }, () => NOW);
    const bad = (await down.get("agents")).body as PanelModel;
    expect(bad.status).toBe("crit");
    expect(bad.summary).toBe("Agent count unavailable: request ledger: admin answered 503");
  });
});

describe("the pool of each running agent", () => {
  const sessions = view([session("sess-p1-synthetic", "pool-app", "claude", "alice", 1), session("sess-p2-synthetic", "pin-app", "codex", "bob", 2), session("sess-p3-synthetic", "gone-app", "claude", "carol", 3)]);
  const routes = (map: Array<[string, "pool" | "pin"]>, over: Partial<GatewayAppRoutesView> = {}): GatewayAppRoutesView => ({ configured: true, routes: new Map(map), ...over });

  const named = (map: Array<[string, "pool" | "pin"]>, providers: Array<[string, string]>, poolNames: Array<[string, string]>): GatewayAppRoutesView => ({ ...routes(map), providers: new Map(providers), poolNames: new Map(poolNames) });

  test("a pool app gives the name of its pool, never the app name; a pinned app gives none; an unlisted app is unknown", () => {
    const dto = summariseGatewayAgents(sessions, NOW, NO_REQUESTS, named([["pool-app", "pool"], ["pin-app", "pin"]], [["pool-app", "claude"], ["pin-app", "codex"]], [["pool-app", "synthetic-pool"]]));
    const by = (id: string) => dto.sessions.find((s) => s.sessionId === id)!;
    expect(by("sess-p1-synthetic")).toMatchObject({ app: "pool-app", route: "pool", pool: "synthetic-pool" });
    expect(by("sess-p2-synthetic")).toMatchObject({ route: "pin", pool: null });
    expect(by("sess-p3-synthetic")).toMatchObject({ route: "unknown", pool: null });
  });

  test("a pool app whose pool name is not known keeps the route pool and has no pool name", () => {
    const dto = summariseGatewayAgents(sessions, NOW, NO_REQUESTS, routes([["pool-app", "pool"]]));
    expect(dto.sessions.find((s) => s.sessionId === "sess-p1-synthetic")).toMatchObject({ route: "pool", pool: null });
  });

  test("two apps of different providers that serve one pool give one pool name", () => {
    const two = view([session("sess-c1-synthetic", "agents-claude", "claude", "alice", 1), session("sess-x1-synthetic", "agents-codex", "codex", "bob", 2)]);
    const apps = withAppPoolNames(
      { ...routes([["agents-claude", "pool"], ["agents-codex", "pool"]]), providers: new Map([["agents-claude", "claude"], ["agents-codex", "codex"]]) },
      new Map([["claude", [{ name: "shared-pool", members: ["alice"] }]], ["codex", [{ name: "shared-pool", members: ["bob"] }]]]),
    );
    const dto = summariseGatewayAgents(two, NOW, NO_REQUESTS, apps);
    expect(dto.sessions.map((s) => [s.app, s.pool]).sort()).toEqual([["agents-claude", "shared-pool"], ["agents-codex", "shared-pool"]]);
  });

  test("withAppPoolNames names pool apps only, by provider, and leaves a provider with no pool name unnamed", () => {
    const apps = withAppPoolNames(
      { ...routes([["a", "pool"], ["b", "pin"], ["c", "pool"], ["d", "pool"]]), providers: new Map([["a", "claude"], ["b", "claude"], ["c", "grok"]]) },
      new Map([["claude", [{ name: "p1", members: ["m"] }]]]),
    );
    expect([...apps.poolNames!]).toEqual([["a", "p1"]]);
  });

  test("poolsByProvider lists the live pools of each tool with their allowed, not retired members; a pool with none is ignored", () => {
    const m = (name: string, allowed = true, retired = false) => ({ name, allowed, retired });
    const refs: PoolRefWithRetired[] = [
      { tool: "claude", name: "synthetic-pool", members: [m("a"), m("b")] },
      { tool: "kimi", name: "z-pool", members: [m("d")] },
      { tool: "kimi", name: "off-pool", members: [m("f", false)] },
      { tool: "kimi", name: "gone-pool", members: [m("h", true, true)] },
      { tool: "zai", name: "only-off", members: [m("g", false)] },
      { tool: "grok", name: "only-retired", members: [m("i", true, true)] },
    ];
    expect([...poolsByProvider(refs)]).toEqual([
      ["claude", [{ name: "synthetic-pool", members: ["a", "b"] }]],
      ["kimi", [{ name: "z-pool", members: ["d"] }]],
      ["zai", [{ name: "only-off", members: [] }]],
      ["grok", [{ name: "only-retired", members: [] }]],
    ]);
    expect(poolsByProvider([]).size).toBe(0);
  });

  test("poolRefsWithRetired resolves an alias member, marks a retired and a deleted member, and matches disallowed by the raw name", async () => {
    const id = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: `/synthetic/${name}`, ...extra });
    const files: LoadedFile[] = [
      {
        cfg: TOOL_CONFIGS.claude,
        file: {
          version: 1,
          identities: [
            id("alice", { aliases: ["al"] }),
            id("bob", { retired: true }),
            id("carol"),
            id("synthetic-pool", { swapPool: { accounts: ["al", "bob", "carol", "ghost"], disallowed: ["carol"] } }),
          ],
        },
      },
    ];
    expect(poolRefsWithRetired(files)).toEqual([
      {
        tool: "claude",
        name: "synthetic-pool",
        members: [
          { name: "alice", allowed: true, retired: false },
          { name: "bob", allowed: true, retired: true },
          { name: "carol", allowed: false, retired: false },
          { name: "ghost", allowed: true, retired: true },
        ],
      },
    ]);
    const pools = await loadPoolsByProvider(async () => files);
    expect(pools.get("claude")).toEqual([{ name: "synthetic-pool", members: ["alice"] }]);
  });

  describe("a provider with several live pools", () => {
    const claudePools = [{ name: "x-pool", members: ["xena"] }, { name: "agent-pool", members: ["alice", "shared"] }, { name: "y-pool", members: ["shared"] }];
    const apps = withAppPoolNames(
      { ...routes([["agents-claude", "pool"], ["agents-codex", "pool"]]), providers: new Map([["agents-claude", "claude"], ["agents-codex", "codex"]]) },
      new Map([["claude", claudePools], ["codex", [{ name: "agent-pool", members: ["alice"] }]]]),
    );

    test("a row takes the single pool that holds the account that served it, so Claude and Codex group by one name", () => {
      const dto = summariseGatewayAgents(view([session("sess-c1-synthetic", "agents-claude", "claude", "alice", 1), session("sess-x1-synthetic", "agents-codex", "codex", "alice", 2), session("sess-c2-synthetic", "agents-claude", "claude", "xena", 3)]), NOW, NO_REQUESTS, apps);
      const by = (id: string) => dto.sessions.find((s) => s.sessionId === id)!.pool;
      expect(by("sess-c1-synthetic")).toBe("agent-pool");
      expect(by("sess-x1-synthetic")).toBe("agent-pool");
      expect(by("sess-c2-synthetic")).toBe("x-pool");
    });

    test("an account in several pools, an account in none, and an idle pod row (no account) give the joined names", () => {
      const dto = summariseGatewayAgents(view([session("sess-c3-synthetic", "agents-claude", "claude", "shared", 1), session("sess-c4-synthetic", "agents-claude", "claude", "nobody", 2)]), NOW, NO_REQUESTS, apps);
      expect(dto.sessions.map((s) => s.pool)).toEqual(["agent-pool, x-pool, y-pool", "agent-pool, x-pool, y-pool"]);
      const merged = mergeAgentPods(dto, { configured: true, cut: false, pods: [{ provider: "claude", app: "agents-codex", identity: "pool", startedAt: ago(9) }, { provider: "claude", app: "agents-claude", identity: "pool", startedAt: ago(8) }, { provider: "claude", app: "agents-claude", identity: "pool", startedAt: ago(7) }, { provider: "claude", app: "agents-claude", identity: "pool", startedAt: ago(6) }] }, apps);
      expect(merged.idle.map((r) => [r.app, r.pool])).toEqual([["agents-codex", "agent-pool"], ["agents-claude", "agent-pool, x-pool, y-pool"]]);
    });
  });

  test("a pool app with no known pool name adds one note per app, keeps route pool, and a named app adds none", () => {
    const two = view([session("sess-n1-synthetic", "unnamed-app", "claude", "alice", 1), session("sess-n2-synthetic", "unnamed-app", "claude", "bob", 2), session("sess-n3-synthetic", "named-app", "codex", "carol", 3)]);
    const apps: GatewayAppRoutesView = { ...routes([["unnamed-app", "pool"], ["named-app", "pool"]]), providers: new Map([["unnamed-app", "claude"], ["named-app", "codex"]]) };
    // The claude provider has no pool record (a missing registry): its pool app has no name. Codex has one.
    const source = createGatewayAgentsSource({ now: () => NOW, sessions: async () => two, requests: async () => NO_REQUESTS, apps: async () => apps, poolNames: async () => new Map([["codex", [{ name: "agent-pool", members: ["carol"] }]]]) });
    return source().then((dto) => {
      expect(dto.sessions.filter((s) => s.app === "unnamed-app").every((s) => s.route === "pool" && s.pool === null)).toBe(true);
      expect(dto.notes).toEqual([poolNameUnknownNote("unnamed-app")]);
      expect(dto.notes[0]).toBe("pool name unknown for unnamed-app");
      expect(dto.total).toBe(3);
    });
  });

  test("an app list that fails or is not configured gives unknown for every agent, and the count stays", () => {
    for (const apps of [routes([["pool-app", "pool"]], { error: "admin unreachable" }), routes([], { configured: false }), undefined]) {
      const dto = summariseGatewayAgents(sessions, NOW, NO_REQUESTS, apps);
      expect(dto.total).toBe(3);
      expect(dto.sessions.every((s) => s.route === "unknown" && s.pool === null)).toBe(true);
    }
  });

  test("an agent with no session id takes the route of its app too", () => {
    const dto = summariseGatewayAgents(view([]), NOW, reqView([reqRow("pool-app", "gemini", "alice", 3, 5, 1)]), named([["pool-app", "pool"]], [["pool-app", "gemini"]], [["pool-app", "synthetic-pool"]]));
    expect(dto.sessions).toEqual([expect.objectContaining({ sessionId: null, noSessionId: true, route: "pool", pool: "synthetic-pool", accounts: [] })]);
  });

  test("the source reads the app routes with the ledgers, and a failed app read never fails the count", async () => {
    const ok = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => ({ ...routes([["pool-app", "pool"]]), providers: new Map([["pool-app", "claude"]]) }), poolNames: async () => new Map([["claude", [{ name: "synthetic-pool", members: ["alice"] }]]]) });
    expect((await ok()).sessions.find((s) => s.app === "pool-app")).toMatchObject({ route: "pool", pool: "synthetic-pool" });
    // A pool registry that cannot be read leaves the pool name out, adds a note, and never fails the count.
    const noPools = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => ({ ...routes([["pool-app", "pool"]]), providers: new Map([["pool-app", "claude"]]) }), poolNames: async () => { throw new Error("boom at /srv/synthetic/path"); } });
    const noPoolsDto = await noPools();
    expect(noPoolsDto.total).toBe(3);
    expect(noPoolsDto.sessions.find((s) => s.app === "pool-app")).toMatchObject({ route: "pool", pool: null });
    expect(noPoolsDto.notes).toEqual([POOL_NAMES_UNREADABLE_NOTE]);
    const down = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => { throw new Error("boom"); } });
    const dto = await down();
    expect(dto.total).toBe(3);
    expect(dto.error).toBeNull();
    expect(dto.sessions.every((s) => s.route === "unknown")).toBe(true);
  });
});

describe("mapGatewayAppRoutes and loadGatewayAppRoutes", () => {
  test("keeps the pool and pin targets and drops malformed apps", () => {
    const map = mapGatewayAppRoutes({ apps: [{ name: "a", target: { kind: "pool" } }, { name: "b", target: { kind: "pin", identity: "x" } }, { name: "c", target: { kind: "other" } }, { target: { kind: "pool" } }, null] });
    expect([...map.entries()]).toEqual([["a", "pool"], ["b", "pin"]]);
    expect(mapGatewayAppRoutes(null).size).toBe(0);
  });

  test("maps each app to its provider and drops entries with none", () => {
    const map = mapGatewayAppProviders({ apps: [{ name: "a", provider: "zai", target: { kind: "pin" } }, { name: "b", target: { kind: "pool" } }, { provider: "claude" }, null] });
    expect([...map.entries()]).toEqual([["a", "zai"]]);
    expect(mapGatewayAppProviders(undefined).size).toBe(0);
  });

  test("reads GET /apps with the bearer token and reports a failure as an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-routes-"));
    try {
      const secrets = join(dir, "secrets");
      writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.invalid\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_admin_token\n");
      const seen: Array<{ url: string; auth: string | null }> = [];
      const good = await loadGatewayAppRoutes({ secretsPath: secrets, fetch: (async (url: string, init?: RequestInit) => { seen.push({ url, auth: new Headers(init?.headers).get("authorization") }); return Response.json({ apps: [{ name: "a", target: { kind: "pool" } }] }); }) as unknown as typeof fetch });
      expect(seen).toEqual([{ url: "http://admin.invalid/apps", auth: "Bearer SYNTHETIC_FIXTURE_admin_token" }]);
      expect(good.routes.get("a")).toBe("pool");
      const bad = await loadGatewayAppRoutes({ secretsPath: secrets, fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch });
      expect(bad).toMatchObject({ configured: true, error: "admin answered 503" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loadGatewaySessions reads the cut flag and the total", () => {
  test("from an unfiltered read; a read by id leaves them out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-gw-agents-"));
    try {
      const secrets = join(dir, "secrets");
      writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=tok-SYNTHETIC_FIXTURE\n");
      const asked: string[] = [];
      const body = {
        sessions: [{ sessionKey: "sess-0001-synthetic", provider: "claude", app: "agents-claude", turns: 1, identities: [{ identity: "alice", turns: 1, firstTs: ago(2), lastTs: ago(1) }] }],
        truncated: true,
        totals: { all: { sessions: 1200 } },
      };
      const fake = (async (input: string | URL | Request) => {
        asked.push(String(input));
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch;
      const open = await loadGatewaySessions(new Date(ago(10)), [], { fetch: fake, secretsPath: secrets });
      expect(open).toMatchObject({ configured: true, truncated: true, totalSessions: 1200 });
      expect(open.sessions).toHaveLength(1);
      const byId = await loadGatewaySessions(new Date(ago(10)), ["sess-0001-synthetic"], { fetch: fake, secretsPath: secrets });
      expect(byId.truncated).toBeUndefined();
      expect(byId.totalSessions).toBeUndefined();
      expect(asked).toHaveLength(2);
      // The upper bound goes to both ledger reads, and the failed-only list is read.
      const until = new Date(ago(0));
      const failedBody = { ...body, failedOnly: [{ sessionKey: "sess-f001-synthetic", provider: "claude", app: "agents-claude", identity: "alice", failedRequests: 2, firstTs: ago(3), lastTs: ago(2) }, { sessionKey: "", provider: "claude", identity: "alice", failedRequests: 1, lastTs: ago(1) }] };
      const fakeFailed = (async (input: string | URL | Request) => {
        asked.push(String(input));
        return new Response(JSON.stringify(failedBody), { status: 200 });
      }) as unknown as typeof fetch;
      const bounded = await loadGatewaySessions(new Date(ago(10)), [], { fetch: fakeFailed, secretsPath: secrets, until });
      expect(bounded.failedOnly).toEqual([{ sessionKey: "sess-f001-synthetic", provider: "claude", app: "agents-claude", identity: "alice", failedRequests: 2, firstTs: ago(3), lastTs: ago(2) }]);
      await loadGatewayRecentUsage(new Date(ago(10)), { fetch: fakeFailed, secretsPath: secrets, until });
      expect(asked.at(-2)).toContain(`&until=${encodeURIComponent(until.toISOString())}`);
      expect(asked.at(-1)).toContain(`/usage/models?since=`);
      expect(asked.at(-1)).toContain(`&until=${encodeURIComponent(until.toISOString())}`);
      await loadGatewayRecentUsage(new Date(ago(10)), { fetch: fakeFailed, secretsPath: secrets, until, byRouteKind: true });
      expect(asked.at(-1)).toContain("&by=route_kind");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("console API and widget give one number", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };

  async function both(ledger: GatewaySessionsView, requests: GatewayRecentUsageView = NO_REQUESTS): Promise<{ api: { gateway: GatewayAgentsDto }; panel: PanelModel }> {
    const gatewayAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => ledger, requests: async () => requests, apps: async () => ({ configured: true, routes: new Map() }) });
    const widgets = new WidgetService({
      limits: async () => ({ results: [] }),
      auth: async () => ({ entries: [] }),
      gatewayAgents,
      gatewayUsage: async () => ({ configured: false, rows: [] }),
    }, () => NOW);
    const app = createApp({ ...base, widgets, gatewayAgents });
    const res = await app.request("/api/processes", { headers });
    expect(res.status).toBe(200);
    const panel = await widgets.get("agents");
    expect(panel.status).toBe(200);
    return { api: (await res.json()) as { gateway: GatewayAgentsDto }, panel: panel.body as PanelModel };
  }

  test("the API answers with the gateway count only; the widget summary says the same number", async () => {
    const { api, panel } = await both(view(LEDGER));
    // The console reads no process table: the answer holds `gateway` and nothing else.
    expect(Object.keys(api)).toEqual(["gateway"]);
    expect(api.gateway.total).toBe(5);
    expect(panel.summary).toBe(`5 agents running (${AGENT_ACTIVE_RULE})`);
    expect(panel.rows).toHaveLength(api.gateway.total as number);
    expect(panel.tables).toHaveLength(1);
    expect(JSON.stringify(panel)).not.toContain("pid");
  });

  test("a gateway with no active session says none", async () => {
    const { api, panel } = await both(view([session("sess-old-synthetic", "agents-claude", "claude", "alice", 300)]));
    expect(api.gateway.total).toBe(0);
    expect(panel.summary).toBe(`No agents running (${AGENT_ACTIVE_RULE})`);
  });

  test("an unreadable ledger is an error in both, never 0", async () => {
    const { api, panel } = await both({ configured: true, sessions: [], error: "admin answered 503" });
    expect(api.gateway.total).toBeNull();
    expect(api.gateway.error).toBe("admin answered 503");
    expect(panel.status).toBe("crit");
    expect(panel.summary).toBe("Agent count unavailable: admin answered 503");
    expect(panel.summary).not.toMatch(/\b0\b/);
    expect(panel.rows[0]).toMatchObject({ value: "error", status: "crit" });
  });
});

describe("live in-flight request tracking (mo-frnft9)", () => {
  const inflightRow = (over: Partial<InflightRequestRow> & Pick<InflightRequestRow, "requestId" | "app" | "provider" | "identity">): InflightRequestRow => ({
    replicaId: "gw-replica-1-synthetic",
    sessionKey: null,
    model: "claude-sonnet-4-5",
    startedAt: ago(0.2),
    heartbeatAt: ago(0.1),
    ...over,
  });

  const APPS: GatewayAppRoutesView = withAppPoolNames(
    {
      configured: true,
      routes: new Map<string, "pool" | "pin">([["agents-claude", "pool"], ["agents-subq", "pool"], ["t3-claude-solo", "pin"]]),
      providers: new Map([["agents-claude", "claude"], ["agents-subq", "subq"], ["t3-claude-solo", "claude"]]),
    },
    new Map([
      ["claude", [{ name: "agent-pool", members: ["alice", "bob"] }]],
      ["subq", [{ name: "subq-pool", members: ["subq-a"] }]],
    ]),
  );

  test("brand-new in-flight request is counted immediately as working before any ledger row exists", () => {
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [inflightRow({ requestId: "req-new-1-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-brand-new-synthetic" })],
    };
    const dto = summariseGatewayAgents(view([]), NOW, NO_REQUESTS, APPS, inflight);
    expect(dto.total).toBe(1);
    expect(dto.noSessionId).toBe(0);
    expect(dto.sessions).toHaveLength(1);
    expect(dto.sessions[0]).toMatchObject({
      sessionId: "sess-brand-new-synthetic",
      app: "agents-claude",
      provider: "claude",
      identity: "alice",
      route: "pool",
      pool: "agent-pool",
      state: "working",
      inFlight: 1,
      requests: 1,
    });
  });

  test("completed ledger sessions without in-flight report waiting; a session with in-flight reports working without double-counting", () => {
    const ledger = view([
      session("sess-working-synthetic", "agents-claude", "claude", "alice", 2),
      session("sess-waiting-synthetic", "agents-claude", "claude", "bob", 5),
    ]);
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [inflightRow({ requestId: "req-live-1-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-working-synthetic" })],
    };
    const dto = summariseGatewayAgents(ledger, NOW, NO_REQUESTS, APPS, inflight);
    expect(dto.total).toBe(2);
    const working = dto.sessions.find((s) => s.sessionId === "sess-working-synthetic");
    const waiting = dto.sessions.find((s) => s.sessionId === "sess-waiting-synthetic");
    expect(working).toMatchObject({ state: "working", inFlight: 1, requests: 2 });
    expect(waiting).toMatchObject({ state: "waiting", inFlight: 0, requests: 1 });
  });

  test("multiple concurrent in-flight requests without sessionKey on the same (app, provider, identity) each count individually", () => {
    const requests = {
      configured: true,
      rows: [
        { provider: "subq", identity: "subq-a", app: "agents-subq", model: "subq-model", requests: 4, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, firstTs: ago(4), lastTs: ago(1), routeKind: "model" as const },
      ],
    };
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [
        inflightRow({ requestId: "req-no-sess-1-synthetic", app: "agents-subq", provider: "subq", identity: "subq-a", sessionKey: null, startedAt: ago(0.5) }),
        inflightRow({ requestId: "req-no-sess-2-synthetic", app: "agents-subq", provider: "subq", identity: "subq-a", sessionKey: null, startedAt: ago(0.3) }),
        inflightRow({ requestId: "req-no-sess-3-synthetic", app: "agents-subq", provider: "subq", identity: "subq-a", sessionKey: null, startedAt: ago(0.1) }),
      ],
    };
    const dto = summariseGatewayAgents(view([]), NOW, requests, APPS, inflight);
    // 3 concurrent no-session-id requests = 3 working agents, not collapsed to 1, and no duplicate waiting floor row.
    expect(dto.total).toBe(3);
    expect(dto.noSessionId).toBe(3);
    expect(dto.sessions).toHaveLength(3);
    expect(dto.sessions.every((s) => s.noSessionId === true && s.state === "working" && s.inFlight === 1 && s.pool === "subq-pool")).toBe(true);
    expect(dto.groups).toEqual([
      { app: "agents-subq", provider: "subq", sessions: 3, noSessionId: 3, identities: [{ identity: "subq-a", sessions: 3 }], lastSeen: ago(0.1) },
    ]);
  });

  test("mergeAgentPods matches running pods against all ledger sessions (working and waiting) without double-counting (mo-lea07g)", () => {
    const ledger = view([
      session("sess-working-synthetic", "agents-claude", "claude", "alice", 1),
      session("sess-old-1-synthetic", "agents-claude", "claude", "bob", 8),
      session("sess-old-2-synthetic", "agents-claude", "claude", "bob", 9),
    ]);
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [inflightRow({ requestId: "req-w-1-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-working-synthetic" })],
    };
    const summarised = summariseGatewayAgents(ledger, NOW, NO_REQUESTS, APPS, inflight);
    expect(summarised.total).toBe(3);
    const pods = {
      configured: true as const,
      cut: false,
      pods: [
        { provider: "claude", app: "agents-claude", identity: "alice", startedAt: ago(20) },
        { provider: "claude", app: "agents-claude", identity: "bob", startedAt: ago(15) },
        { provider: "claude", app: "agents-claude", identity: "bob", startedAt: ago(10) },
      ],
    };
    const merged = mergeAgentPods(summarised, pods, APPS);
    // Previously this asserted idle=2 and total=5 because matchedCap ignored waiting sessions when >=1 session was working,
    // double-counting the 2 waiting pods as both waiting and idle. All 3 pods match the 3 ledger sessions (1 working + 2 waiting).
    expect(merged.idle).toHaveLength(0);
    expect(merged.total).toBe(3);
  });

  test("mergeAgentPods handles mixed working + waiting sessions with extra idle pods (mo-lea07g)", () => {
    const ledger = view([
      session("sess-w1-synthetic", "agents-claude", "claude", "alice", 1),
      session("sess-w2-synthetic", "agents-claude", "claude", "alice", 1),
      session("sess-wait1-synthetic", "agents-claude", "claude", "bob", 3),
      session("sess-wait2-synthetic", "agents-claude", "claude", "bob", 4),
      session("sess-wait3-synthetic", "agents-claude", "claude", "bob", 5),
      session("sess-wait4-synthetic", "agents-claude", "claude", "bob", 6),
      session("sess-wait5-synthetic", "agents-claude", "claude", "bob", 7),
    ]);
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [
        inflightRow({ requestId: "req-mix-1-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-w1-synthetic" }),
        inflightRow({ requestId: "req-mix-2-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-w2-synthetic" }),
      ],
    };
    const summarised = summariseGatewayAgents(ledger, NOW, NO_REQUESTS, APPS, inflight);
    expect(summarised.total).toBe(7);
    const pods = {
      configured: true as const,
      cut: false,
      pods: Array.from({ length: 10 }, (_, i) => ({ provider: "claude", app: "agents-claude", identity: i < 2 ? "alice" : "bob", startedAt: ago(30 - i) })),
    };
    const merged = mergeAgentPods(summarised, pods, APPS);
    // 10 pods, 2 working + 5 waiting sessions => 3 idle pods, total === 10.
    expect(merged.idle).toHaveLength(3);
    expect(merged.idle.every((p) => p.state === "idle" && p.inFlight === 0 && p.pool === "agent-pool")).toBe(true);
    expect(merged.total).toBe(10);
  });

  test("mergeAgentPods keeps host/recently-finished sessions when working + waiting sessions exceed pods (mo-lea07g)", () => {
    const ledger = view([
      session("sess-mw1-synthetic", "agents-claude", "claude", "alice", 1),
      session("sess-mw2-synthetic", "agents-claude", "claude", "alice", 1),
      ...Array.from({ length: 6 }, (_, i) => session(`sess-mwait${i + 1}-synthetic`, "agents-claude", "claude", "bob", 2 + i)),
    ]);
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [
        inflightRow({ requestId: "req-ex-1-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-mw1-synthetic" }),
        inflightRow({ requestId: "req-ex-2-synthetic", app: "agents-claude", provider: "claude", identity: "alice", sessionKey: "sess-mw2-synthetic" }),
      ],
    };
    const summarised = summariseGatewayAgents(ledger, NOW, NO_REQUESTS, APPS, inflight);
    expect(summarised.total).toBe(8);
    const pods = {
      configured: true as const,
      cut: false,
      pods: Array.from({ length: 5 }, (_, i) => ({ provider: "claude", app: "agents-claude", identity: i < 2 ? "alice" : "bob", startedAt: ago(20 - i) })),
    };
    const merged = mergeAgentPods(summarised, pods, APPS);
    // 5 pods, 2 working + 6 waiting sessions => 0 idle pods, total === 8.
    expect(merged.idle).toHaveLength(0);
    expect(merged.total).toBe(8);
  });

  test("mergeAgentPods matches pure waiting sessions against running pods (mo-lea07g)", () => {
    const ledger = view(Array.from({ length: 4 }, (_, i) => session(`sess-pw${i + 1}-synthetic`, "agents-claude", "claude", "bob", 2 + i)));
    const inflight: GatewayInflightView = { configured: true, inflight: [] };
    const summarised = summariseGatewayAgents(ledger, NOW, NO_REQUESTS, APPS, inflight);
    expect(summarised.total).toBe(4);
    const pods = {
      configured: true as const,
      cut: false,
      pods: Array.from({ length: 6 }, (_, i) => ({ provider: "claude", app: "agents-claude", identity: "bob", startedAt: ago(20 - i) })),
    };
    const merged = mergeAgentPods(summarised, pods, APPS);
    // 0 working, 4 waiting, 6 pods => 2 idle pods, total === 6.
    expect(merged.idle).toHaveLength(2);
    expect(merged.idle.every((p) => p.state === "idle" && p.inFlight === 0 && p.pool === "agent-pool")).toBe(true);
    expect(merged.total).toBe(6);
  });

  test("older gateway returning 404 on /usage/inflight degrades gracefully without failing /api/processes or /api/widgets/agents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-inflight-404-"));
    try {
      const secrets = join(dir, "secrets");
      writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=tok-SYNTHETIC_FIXTURE\n");
      const fetch404 = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
      const loaded = await loadGatewayInflight({ fetch: fetch404, secretsPath: secrets });
      expect(loaded).toEqual({ configured: true, inflight: [], unsupported: true });

      const gatewayAgents = createGatewayAgentsSource({
        now: () => NOW,
        sessions: async () => view([session("sess-1-synthetic", "agents-claude", "claude", "alice", 2)]),
        requests: async () => NO_REQUESTS,
        inflight: async () => loaded,
        apps: async () => APPS,
      });
      const widgets = new WidgetService({
        limits: async () => ({ results: [] }),
        auth: async () => ({ entries: [] }),
        gatewayAgents,
        gatewayUsage: async () => ({ configured: false, rows: [] }),
      }, () => NOW);
      const app = createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), widgets, gatewayAgents });
      const res = await app.request("/api/processes", { headers: { Host: "127.0.0.1:47129" } });
      expect(res.status).toBe(200);
      const api = (await res.json()) as { gateway: GatewayAgentsDto };
      expect(api.gateway.total).toBe(1);
      expect(api.gateway.error).toBeNull();
      expect(api.gateway.notes).toContain(INFLIGHT_UNSUPPORTED_NOTE);
      expect(api.gateway.sessions[0]).toMatchObject({ state: "waiting", inFlight: 0 });

      const widgetRes = await widgets.get("agents");
      expect(widgetRes.status).toBe(200);
      const panel = widgetRes.body as PanelModel;
      expect(panel.status).toBe("ok");
      expect(panel.rows).toHaveLength(1);
      expect(panel.rows[0]).toMatchObject({ state: "waiting", inFlight: 0, identitySource: "gateway-session" });
      expect(panel.tables![0]!.rows[0]).toMatchObject({ state: "waiting", inFlight: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("per-project breakdown sums exactly to total, lists every project individually without an Other bucket, and tracks unattributed agents honestly", () => {
    const manySessions: SessionUsage[] = Array.from({ length: 18 }, (_, i) => ({
      ...session(`sess-proj-${i}-SYNTHETIC_FIXTURE`, "agents-claude", "claude", "alice", 1),
      project: `example-org/project-${String(i + 1).padStart(2, "0")}`,
    }));
    const unattributedSessions: SessionUsage[] = [
      session("sess-unattr-1-synthetic", "agents-codex", "codex", "bob", 2),
      { ...session("sess-unattr-2-synthetic", "agents-codex", "codex", "bob", 3), project: "   " },
    ];
    const inflight: GatewayInflightView = {
      configured: true,
      inflight: [
        {
          requestId: "req-1-synthetic",
          replicaId: "rep-1",
          app: "agents-claude",
          provider: "claude",
          identity: "alice",
          sessionKey: "sess-proj-0-SYNTHETIC_FIXTURE",
          model: "synthetic-model",
          project: "example-org/live-override",
          startedAt: ago(0),
          heartbeatAt: ago(0),
        },
        {
          requestId: "req-2-synthetic",
          replicaId: "rep-1",
          app: "agents-claude",
          provider: "claude",
          identity: "carol",
          sessionKey: "sess-brand-new-SYNTHETIC_FIXTURE",
          model: "synthetic-model",
          project: "example-org/project-02",
          startedAt: ago(0),
          heartbeatAt: ago(0),
        },
      ],
    };
    const dto = summariseGatewayAgents(view([...manySessions, ...unattributedSessions]), NOW, NO_REQUESTS, APPS, inflight);
    const sum = dto.projects.reduce((n, p) => n + p.total, 0);
    expect(dto.total).toBe(21);
    expect(sum).toBe(dto.total!);
    // No "Other" catch-all bucket.
    expect(dto.projects.some((p) => (p.project ?? "").toLowerCase() === "other")).toBe(false);
    // 17 remaining original projects + live-override = 18 distinct named projects + 1 unattributed row = 19 rows.
    expect(dto.projects).toHaveLength(19);
    // project-02 has 1 waiting session + 1 working in-flight session.
    expect(dto.projects[0]).toEqual({ project: "example-org/project-02", total: 2, working: 1, waiting: 1, idle: 0 });
    // Live in-flight project overrides sess-proj-0's ledger project.
    expect(dto.projects.find((p) => p.project === "example-org/live-override")).toEqual({ project: "example-org/live-override", total: 1, working: 1, waiting: 0, idle: 0 });
    expect(dto.projects.find((p) => p.project === "example-org/project-01")).toBeUndefined();
    // Unattributed agents sort last with project: null.
    expect(dto.projects[dto.projects.length - 1]).toEqual({ project: null, total: 2, working: 0, waiting: 2, idle: 0 });

    // Merging idle pods adds them honestly under project: null so sum still equals total.
    const merged = mergeAgentPods(dto, {
      configured: true,
      cut: false,
      pods: [
        ...Array.from({ length: 19 }, (_, i) => ({ app: "agents-claude", provider: "claude", identity: "alice", startedAt: ago(10 + i) })),
        { app: "agents-claude", provider: "claude", identity: "dave", startedAt: ago(1) },
        { app: "agents-claude", provider: "claude", identity: "eve", startedAt: ago(0) },
      ],
    }, APPS);
    expect(merged.idle).toHaveLength(2);
    expect(merged.total).toBe(23);
    expect(merged.projects.reduce((n, p) => n + p.total, 0)).toBe(merged.total!);
    expect(merged.projects[merged.projects.length - 1]).toEqual({ project: null, total: 4, working: 0, waiting: 2, idle: 2 });

    // Non-truncated remainder is accounted under project: null waiting so sum === total.
    const remainder = buildAgentProjectBreakdown(10, [
      { project: "example-org/alpha", state: "working" },
      { project: "example-org/beta", state: "waiting" },
    ], []);
    expect(remainder.reduce((n, p) => n + p.total, 0)).toBe(10);
    expect(remainder[remainder.length - 1]).toEqual({ project: null, total: 8, working: 0, waiting: 8, idle: 0 });

    // Truncated session list remainder uses a separate unlisted row with unknown project and state.
    const truncated = buildAgentProjectBreakdown(10, [
      { project: "example-org/alpha", state: "working" },
      { project: null, state: "waiting" },
    ], [], true);
    expect(truncated.reduce((n, p) => n + p.total, 0)).toBe(10);
    expect(truncated).toEqual([
      { project: "example-org/alpha", total: 1, working: 1, waiting: 0, idle: 0 },
      { project: null, total: 1, working: 0, waiting: 1, idle: 0 },
      { project: null, unlisted: true, total: 8, working: 0, waiting: 0, idle: 0 },
    ]);

    // Error / zero states return empty arrays.
    expect(buildAgentProjectBreakdown(null, [], [])).toEqual([]);
    expect(buildAgentProjectBreakdown(0, [], [])).toEqual([]);
  });
});
