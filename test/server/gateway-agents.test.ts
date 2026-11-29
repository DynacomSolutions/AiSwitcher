import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { loadGatewaySessions, type GatewayRecentUsageView, type GatewaySessionsView } from "../../src/gateway/usage-view.ts";
import type { ModelUsageRow, SessionUsage } from "../../src/gateway/types.ts";
import { AGENT_ACTIVE_RULE, AGENT_ACTIVE_WINDOW_MS, createGatewayAgentsSource, summariseGatewayAgents } from "../../src/server/gateway-agents.ts";
import { WidgetService, type PanelModel } from "../../src/server/widgets.ts";
import type { AgentInfoDto, GatewayAgentsDto } from "../../src/server/types.ts";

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
    expect(AGENT_ACTIVE_RULE).toBe("gateway sessions active in the last 10 min, plus one per app and account with requests but no session id");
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
    expect(dto.rule).toContain("plus one per app and account with requests but no session id");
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

  test("a cut session list: a group counts as no-id only when no listed session names it", () => {
    const cut = summariseGatewayAgents({ ...sessions, truncated: true, totalSessions: 300 }, NOW, reqView([reqRow("agents-claude", "claude", "personal", 900, 6, 0), reqRow("t3-codex-a", "codex", "carol", 3, 6, 0)]));
    expect(cut.noSessionId).toBe(1);
    expect(cut.total).toBe(301);
    expect(cut.truncated).toBe(true);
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
    const broken = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => { throw new Error("boom at /srv/synthetic/path"); } });
    const dto = await broken();
    expect(dto.total).toBeNull();
    expect(dto.error).toBe("request ledger: admin unreachable");
    expect(JSON.stringify(dto)).not.toContain("/srv/");
  });

  test("the API and the widget give the same number and say how many have no session id", async () => {
    const gatewayAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => requests });
    const widgets = new WidgetService({
      limits: async () => ({ results: [] }),
      auth: async () => ({ entries: [] }),
      gatewayAgents,
      gatewayUsage: async () => ({ configured: false, rows: [] }),
    }, () => NOW);
    const app = createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), widgets, scanAgents: async () => ({ processes: [], scannedAt: NOW.toISOString() }), gatewayAgents });
    const res = await app.request("/api/processes", { headers: { Host: "127.0.0.1:47129" } });
    const api = (await res.json()) as { gateway: GatewayAgentsDto };
    const panel = (await widgets.get("agents")).body as PanelModel;
    expect(api.gateway.total).toBe(7);
    expect(api.gateway.noSessionId).toBe(5);
    expect(panel.summary).toBe(`7 agents running (${AGENT_ACTIVE_RULE})`);
    expect(panel.rows.reduce((n, r) => n + (r.sessions ?? 0), 0)).toBe(7);
    const codex = panel.rows.find((r) => r.app === "t3-codex-a")!;
    expect(codex).toMatchObject({ value: "2", sessions: 2 });
    expect(codex.detail).toBe("carol 1, dave 1 (2 with no session id)");
    const claude = panel.rows.find((r) => r.app === "agents-claude")!;
    expect(claude.detail).toBe("personal 2");
    // The ledger error shows as an error in both.
    const downAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => ({ configured: true, rows: [], error: "admin answered 503" }) });
    const down = new WidgetService({ limits: async () => ({ results: [] }), auth: async () => ({ entries: [] }), gatewayAgents: downAgents, gatewayUsage: async () => ({ configured: false, rows: [] }) }, () => NOW);
    const bad = (await down.get("agents")).body as PanelModel;
    expect(bad.status).toBe("crit");
    expect(bad.summary).toBe("Agent count unavailable: request ledger: admin answered 503");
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const localAgent = (pid: number): AgentInfoDto => ({
  pid, tool: "claude", identity: "alice", cwd: null, startedAt: null, command: "claude", pool: null, identitySource: "session-marker", sessionId: null, activeIdentity: null, identities: [], sessionIdentity: "alice",
});

describe("console API and widget give one number", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  // Seven local processes in the console pod: they must never move the count.
  const locals = Array.from({ length: 7 }, (_, i) => localAgent(100 + i));
  const scanAgents = async () => ({ processes: locals, scannedAt: NOW.toISOString() });

  async function both(ledger: GatewaySessionsView, requests: GatewayRecentUsageView = NO_REQUESTS): Promise<{ api: { processes: unknown[]; gateway: GatewayAgentsDto }; panel: PanelModel }> {
    const gatewayAgents = createGatewayAgentsSource({ now: () => NOW, sessions: async () => ledger, requests: async () => requests });
    const widgets = new WidgetService({
      limits: async () => ({ results: [] }),
      auth: async () => ({ entries: [] }),
      gatewayAgents,
      gatewayUsage: async () => ({ configured: false, rows: [] }),
    }, () => NOW);
    const app = createApp({ ...base, widgets, scanAgents, gatewayAgents });
    const res = await app.request("/api/processes", { headers });
    expect(res.status).toBe(200);
    const panel = await widgets.get("agents");
    expect(panel.status).toBe(200);
    return { api: (await res.json()) as { processes: unknown[]; gateway: GatewayAgentsDto }, panel: panel.body as PanelModel };
  }

  test("the API keeps the local processes and adds the gateway count; the widget summary says the same number", async () => {
    const { api, panel } = await both(view(LEDGER));
    // Old field: the local rows stay, all seven, and are not in the total.
    expect(api.processes).toHaveLength(7);
    expect(api.gateway.total).toBe(5);
    expect(api.gateway.total).not.toBe(api.processes.length);
    expect(panel.summary).toBe(`5 agents running (${AGENT_ACTIVE_RULE})`);
    expect(panel.rows.reduce((n, r) => n + (r.sessions ?? 0), 0)).toBe(api.gateway.total as number);
    expect(panel.tables).toHaveLength(1);
    expect(JSON.stringify(panel)).not.toContain("pid");
  });

  test("a gateway with no active session says none, with the local processes still not counted", async () => {
    const { api, panel } = await both(view([session("sess-old-synthetic", "agents-claude", "claude", "alice", 300)]));
    expect(api.gateway.total).toBe(0);
    expect(api.processes).toHaveLength(7);
    expect(panel.summary).toBe(`No agents running (${AGENT_ACTIVE_RULE})`);
  });

  test("an unreadable ledger is an error in both, never 0, and never the local count", async () => {
    const { api, panel } = await both({ configured: true, sessions: [], error: "admin answered 503" });
    expect(api.gateway.total).toBeNull();
    expect(api.gateway.error).toBe("admin answered 503");
    expect(api.processes).toHaveLength(7);
    expect(panel.status).toBe("crit");
    expect(panel.summary).toBe("Agent count unavailable: admin answered 503");
    expect(panel.summary).not.toMatch(/\b(0|7)\b/);
    expect(panel.rows[0]).toMatchObject({ value: "error", status: "crit" });
  });
});
