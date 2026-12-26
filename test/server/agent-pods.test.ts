import { describe, expect, test } from "bun:test";
import { agentPodSelector, createAgentPodsReader, podsFromMetadataList } from "../../src/server/agent-pods.ts";
import { AGENT_ACTIVE_RULE, AGENT_POD_RULE_SUFFIX, APPS_UNREADABLE_NOTE, createGatewayAgentsSource, mergeAgentPods, summariseGatewayAgents, withAppPoolNames } from "../../src/server/gateway-agents.ts";
import type { AgentPodsView } from "../../src/server/agent-pods.ts";
import type { GatewayAppRoutesView, GatewayRecentUsageView, GatewaySessionsView } from "../../src/gateway/usage-view.ts";
import type { ModelUsageRow, SessionUsage } from "../../src/gateway/types.ts";
import { WidgetService, type PanelModel } from "../../src/server/widgets.ts";

const NOW = new Date("2026-12-01T02:00:00.000Z");
const ago = (m: number): string => new Date(NOW.getTime() - m * 60_000).toISOString();

/** A synthetic label group (RFC 6761 reserved name). The real group comes from deployment config. */
const GROUP = "pods.example.test";

/** One synthetic item of a Kubernetes PartialObjectMetadataList. */
const item = (name: string, provider: string, app: string, identity: string, created: string, extra: Record<string, unknown> = {}) => ({
  metadata: { name, creationTimestamp: created, labels: { "app.kubernetes.io/name": "agent", [`${GROUP}/provider`]: provider }, annotations: { [`${GROUP}/gateway-app`]: app, [`${GROUP}/identity`]: identity }, ...extra },
});

describe("podsFromMetadataList", () => {
  test("reads the provider label and the app and identity annotations, oldest pod first, and skips a pod that is leaving", () => {
    const { pods, cut } = podsFromMetadataList({
      kind: "PartialObjectMetadataList",
      metadata: {},
      items: [
        item("pod-b", "gemini", "agents-gemini", "pool", ago(30)),
        item("pod-a", "claude", "agents-claude", "swap", ago(90)),
        item("pod-gone", "claude", "agents-claude", "swap", ago(5), { deletionTimestamp: ago(1) }),
        { metadata: { labels: {} } },
        null,
      ],
    }, GROUP);
    expect(cut).toBe(false);
    expect(pods).toEqual([
      { app: "agents-claude", provider: "claude", identity: "swap", startedAt: ago(90) },
      { app: "agents-gemini", provider: "gemini", identity: "pool", startedAt: ago(30) },
    ]);
  });

  test("a pod with no annotations still counts, with empty fields; a continue token marks the list as cut", () => {
    const { pods, cut } = podsFromMetadataList({ metadata: { continue: "next-synthetic" }, items: [{ metadata: { name: "pod-x", creationTimestamp: ago(1) } }] }, GROUP);
    expect(pods).toEqual([{ app: "", provider: "", identity: "", startedAt: ago(1) }]);
    expect(cut).toBe(true);
    expect(podsFromMetadataList(undefined, GROUP)).toEqual({ pods: [], cut: false });
  });
});

describe("createAgentPodsReader", () => {
  const env = { KUBERNETES_SERVICE_HOST: "192.0.2.1", KUBERNETES_SERVICE_PORT: "443", AIS_AGENT_PODS_GROUP: GROUP };
  const files = (p: string): string => (p.endsWith("/token") ? "SYNTHETIC_FIXTURE-token" : "SYNTHETIC_FIXTURE-ca");

  test("outside a cluster, or with no label group, it makes no request", async () => {
    let calls = 0;
    const read = createAgentPodsReader({ env: {}, readFile: files, fetch: async () => { calls += 1; return new Response("{}"); } });
    expect(await read()).toEqual({ configured: false, reason: "not-in-cluster" });
    // In a cluster with no label group: no read, and a reason that the panel notes.
    const { AIS_AGENT_PODS_GROUP: _unused, ...noGroupEnv } = env;
    const noGroup = createAgentPodsReader({ env: noGroupEnv, readFile: files, fetch: async () => { calls += 1; return new Response("{}"); } });
    expect(await noGroup()).toEqual({ configured: false, reason: "no-group" });
    // The service account files are missing too.
    const noFiles = createAgentPodsReader({ env, readFile: () => { throw new Error("ENOENT"); }, fetch: async () => { calls += 1; return new Response("{}"); } });
    expect(await noFiles()).toEqual({ configured: false, reason: "not-in-cluster" });
    expect(calls).toBe(0);
  });

  test("it asks for metadata of Running agent-runtime pods in the agents namespace and leaves exec pods out", async () => {
    const seen: Array<{ url: string; accept: string; auth: string }> = [];
    const read = createAgentPodsReader({
      env,
      readFile: files,
      fetch: async (url, init) => {
        const h = init.headers as Record<string, string>;
        seen.push({ url, accept: h.Accept!, auth: h.Authorization! });
        return Response.json({ items: [item("pod-a", "codex", "agents-codex", "codex-pool", ago(3))], metadata: {} });
      },
    });
    const view = await read();
    expect(view).toEqual({ configured: true, cut: false, pods: [{ app: "agents-codex", provider: "codex", identity: "codex-pool", startedAt: ago(3) }] });
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe("/api/v1/namespaces/agents/pods");
    expect(url.searchParams.get("labelSelector")).toBe(agentPodSelector(GROUP));
    expect(url.searchParams.get("labelSelector")).toBe(`app.kubernetes.io/name=agent,app.kubernetes.io/managed-by=agent-runtime,${GROUP}/provider!=exec`);
    expect(url.searchParams.get("fieldSelector")).toBe("status.phase=Running");
    expect(seen[0]!.accept).toContain("as=PartialObjectMetadataList;g=meta.k8s.io;v=v1");
    expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE-token");
  });

  test("a refusal or a network error is an error view with a short reason, never a throw or a leak", async () => {
    const denied = createAgentPodsReader({ env, readFile: files, fetch: async () => new Response('{"message":"forbidden for 192.0.2.9"}', { status: 403 }) });
    expect(await denied()).toEqual({ configured: true, cut: false, pods: [], error: "access denied by the cluster" });
    const down = createAgentPodsReader({ env, readFile: files, fetch: async () => { throw new Error("connect ECONNREFUSED 192.0.2.9:443"); } });
    const view = await down();
    expect(view).toEqual({ configured: true, cut: false, pods: [], error: "unreachable" });
    expect(JSON.stringify(view)).not.toContain("192.0.2.9");
    const broken = createAgentPodsReader({ env, readFile: files, fetch: async () => new Response("not json") });
    expect(await broken()).toMatchObject({ error: "unreachable" });
  });
});

const sessionRow = (key: string, app: string, provider: string, identity: string, minutesAgo: number): SessionUsage => ({
  sessionKey: key, provider, app, client: null, activeIdentity: identity, identities: [], turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
  estCostUsd: 0, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, toolErrorsByTool: undefined, models: [], firstTs: ago(minutesAgo + 60), lastTs: ago(minutesAgo),
} as unknown as SessionUsage);
const sessionsView = (sessions: SessionUsage[], over: Partial<GatewaySessionsView> = {}): GatewaySessionsView => ({ configured: true, sessions, ...over });
const NO_REQUESTS: GatewayRecentUsageView = { configured: true, rows: [] };
const BASE_APPS: GatewayAppRoutesView = {
  configured: true,
  routes: new Map([["agents-claude", "pool"], ["agents-codex", "pool"], ["agents-gemini", "pool"], ["t3-claude-solo", "pin"], ["t3-zai-synthetic", "pin"], ["t3-claude-kimi-synthetic", "pin"]]),
  // The provider of each app is the provider of its ledger rows. It can differ from the provider label of a pod.
  providers: new Map([["agents-claude", "claude"], ["agents-codex", "codex"], ["agents-gemini", "gemini"], ["t3-claude-solo", "claude"], ["t3-zai-synthetic", "zai"], ["t3-claude-kimi-synthetic", "kimi"]]),
};
// The pool name is the AIS pool of the provider, never the app name: every provider here serves the one pool "agent-pool".
const APPS: GatewayAppRoutesView = withAppPoolNames(BASE_APPS, new Map([["claude", [{ name: "agent-pool", members: ["alice", "swap"] }]], ["codex", [{ name: "agent-pool", members: [] }]], ["gemini", [{ name: "agent-pool", members: [] }]]]));
const podsOf = (...p: Array<[string, string, string, string]>): AgentPodsView => ({ configured: true, cut: false, pods: p.map(([provider, app, identity, startedAt]) => ({ provider, app, identity, startedAt })) });

describe("mergeAgentPods: every running pod is an agent", () => {
  // Two claude sessions with traffic, plus one host session of the pinned app that runs in no pod.
  const ledger = summariseGatewayAgents(
    sessionsView([sessionRow("sess-1-synthetic", "agents-claude", "claude", "alice", 1), sessionRow("sess-2-synthetic", "agents-claude", "claude", "alice", 2), sessionRow("sess-host-synthetic", "t3-claude-solo", "claude", "solo", 3)]),
    NOW,
    NO_REQUESTS,
    APPS,
  );

  test("a pod with traffic keeps its ledger row and adds nothing; a pod with none is one idle row with its pool and identity", () => {
    const pods = podsOf(
      ["claude", "agents-claude", "swap", ago(300)],
      ["claude", "agents-claude", "swap", ago(200)],
      ["claude", "agents-claude", "swap", ago(100)],
      ["gemini", "agents-gemini", "pool", ago(50)],
      ["gemini", "agents-gemini", "pool", ago(40)],
    );
    const merged = mergeAgentPods(ledger, pods, APPS);
    expect(ledger.total).toBe(3);
    // 3 claude pods - 2 claude ledger agents = 1 idle; 2 gemini pods, no ledger agent = 2 idle. The host session stays.
    expect(merged.total).toBe(6);
    expect(merged.sessions).toHaveLength(3);
    // The pods are read oldest first, so the newest pod of a key is the idle one.
    expect(merged.idle).toEqual([
      { app: "agents-claude", provider: "claude", identity: "swap", route: "pool", pool: "agent-pool", startedAt: ago(100), state: "idle", inFlight: 0, project: null },
      { app: "agents-gemini", provider: "gemini", identity: "pool", route: "pool", pool: "agent-pool", startedAt: ago(50), state: "idle", inFlight: 0, project: null },
      { app: "agents-gemini", provider: "gemini", identity: "pool", route: "pool", pool: "agent-pool", startedAt: ago(40), state: "idle", inFlight: 0, project: null },
    ]);
    expect(merged.rule).toBe(AGENT_ACTIVE_RULE + AGENT_POD_RULE_SUFFIX);
    // The groups add up to the total. An idle pod adds no identity and no last-seen time to its group.
    expect(merged.groups.reduce((n, g) => n + g.sessions, 0)).toBe(merged.total as number);
    expect(merged.groups.find((g) => g.app === "agents-gemini")).toEqual({ app: "agents-gemini", provider: "gemini", sessions: 2, noSessionId: 0, identities: [], lastSeen: null });
    expect(merged.groups.find((g) => g.app === "agents-claude")?.identities).toEqual([{ identity: "alice", sessions: 2 }]);
    expect(merged.groups.find((g) => g.app === "agents-claude")?.lastSeen).toBe(ago(1));
    expect(merged.groups.find((g) => g.app === "agents-claude")).toMatchObject({ sessions: 3 });
  });

  test("no double count: as many pods as ledger agents of an app add nothing, and fewer pods never remove a ledger agent", () => {
    const same = mergeAgentPods(ledger, podsOf(["claude", "agents-claude", "swap", ago(9)], ["claude", "agents-claude", "swap", ago(8)]), APPS);
    expect(same.total).toBe(3);
    expect(same.idle).toEqual([]);
    const fewer = mergeAgentPods(ledger, podsOf(["claude", "agents-claude", "swap", ago(9)]), APPS);
    expect(fewer.total).toBe(3);
    expect(fewer.sessions).toHaveLength(3);
    // The match is by app: another provider label on a pod of the same app is still that app's pod.
    expect(mergeAgentPods(ledger, podsOf(["codex", "agents-claude", "x", ago(9)], ["codex", "agents-claude", "x", ago(8)]), APPS).total).toBe(3);
  });

  test("a zcode pod on a Z.ai app and a pi pod on a Claude style app match their ledger agents by app, whatever the pod provider label says", () => {
    // The ledger names the provider of the app (zai, kimi). The pods carry the provider of the tool (zcode, pi).
    const l = summariseGatewayAgents(sessionsView([sessionRow("sess-z-synthetic", "t3-zai-synthetic", "zai", "zed", 1), sessionRow("sess-k-synthetic", "t3-claude-kimi-synthetic", "kimi", "kay", 2)]), NOW, NO_REQUESTS, APPS);
    expect(l.total).toBe(2);
    const matched = mergeAgentPods(l, podsOf(["zcode", "t3-zai-synthetic", "zed", ago(9)], ["pi", "t3-claude-kimi-synthetic", "kay", ago(8)]), APPS);
    expect(matched.total).toBe(2);
    expect(matched.idle).toEqual([]);
    // A second zcode pod on the same app is idle, and it takes the provider of the app (zai), so its group is the ledger group.
    const more = mergeAgentPods(l, podsOf(["zcode", "t3-zai-synthetic", "zed", ago(9)], ["zcode", "t3-zai-synthetic", "zed", ago(7)]), APPS);
    expect(more.total).toBe(3);
    expect(more.idle).toEqual([{ app: "t3-zai-synthetic", provider: "zai", identity: "zed", route: "pin", pool: null, startedAt: ago(7), state: "idle", inFlight: 0, project: null }]);
    expect(more.groups.filter((g) => g.app === "t3-zai-synthetic")).toHaveLength(1);
    expect(more.groups.find((g) => g.app === "t3-zai-synthetic")).toMatchObject({ provider: "zai", sessions: 2 });
    // An app that the list does not hold: the pod label gives the provider.
    expect(mergeAgentPods(l, podsOf(["zcode", "t3-other-synthetic", "x", ago(7)]), APPS).idle[0]).toMatchObject({ provider: "zcode", route: "unknown" });
    // Without a readable app list the provider also comes from the pod label.
    expect(mergeAgentPods(l, podsOf(["pi", "t3-claude-kimi-synthetic", "kay", ago(9)], ["pi", "t3-claude-kimi-synthetic", "kay", ago(8)]), { configured: true, routes: new Map(), error: "admin unreachable" }).idle[0]).toMatchObject({ provider: "pi" });
  });

  test("an idle pod of a pinned app is direct; with no readable app list it is never shown as direct; a pod with no annotations is idle with no route", () => {
    const pinned = mergeAgentPods(ledger, podsOf(["claude", "t3-claude-solo", "solo", ago(9)], ["claude", "t3-claude-solo", "solo", ago(8)]), APPS);
    expect(pinned.idle).toEqual([{ app: "t3-claude-solo", provider: "claude", identity: "solo", route: "pin", pool: null, startedAt: ago(8), state: "idle", inFlight: 0, project: null }]);
    const unknown = mergeAgentPods(ledger, podsOf(["gemini", "agents-gemini", "pool", ago(9)]), { configured: true, routes: new Map(), error: "admin unreachable" });
    expect(unknown.idle[0]).toMatchObject({ route: "unknown", pool: null });
    const bare = mergeAgentPods(ledger, podsOf(["", "", "", ago(9)]), APPS);
    expect(bare.total).toBe(4);
    expect(bare.idle[0]).toMatchObject({ app: "", route: "unknown" });
  });

  test("a failed or missing pod list keeps the ledger count and adds a note", () => {
    const failed = mergeAgentPods(ledger, { configured: true, pods: [], cut: false, error: "access denied by the cluster" }, APPS);
    expect(failed).toMatchObject({ total: 3, idle: [], notes: ["agent pods not read: access denied by the cluster"] });
    // Outside a cluster the console says nothing. In a cluster with no label group it says so.
    expect(mergeAgentPods(ledger, { configured: false, reason: "not-in-cluster" }, APPS)).toMatchObject({ total: 3, notes: [] });
    expect(mergeAgentPods(ledger, { configured: false, reason: "no-group" }, APPS)).toMatchObject({ total: 3, notes: ["agent pods not read: no pod label group configured"] });
    const cut = mergeAgentPods(ledger, { configured: true, cut: true, pods: [] }, APPS);
    expect(cut.notes).toEqual(["agent pod list cut: some pods are not counted"]);
  });

  test("a cut session list is not matched against pods, because the listed sessions are only some of the ledger agents", () => {
    const truncated = summariseGatewayAgents(sessionsView([sessionRow("sess-1-synthetic", "agents-claude", "claude", "alice", 1)], { truncated: true, totalSessions: 30 }), NOW, NO_REQUESTS, APPS);
    const merged = mergeAgentPods(truncated, podsOf(["claude", "agents-claude", "swap", ago(9)], ["claude", "agents-claude", "swap", ago(8)]), APPS);
    expect(merged.total).toBe(30);
    expect(merged.idle).toEqual([]);
    expect(merged.notes).toEqual(["agent pods not matched: the gateway cut its session list"]);
  });

  test("an unreadable ledger stays an error, never a pod count", () => {
    const down = summariseGatewayAgents({ configured: true, sessions: [], error: "admin unreachable" }, NOW, NO_REQUESTS, APPS);
    expect(mergeAgentPods(down, podsOf(["claude", "agents-claude", "swap", ago(9)]), APPS)).toBe(down);
  });
});

describe("the shared source with pods", () => {
  const sessions = sessionsView([sessionRow("sess-1-synthetic", "agents-claude", "claude", "alice", 1)]);
  test("it merges the pods, and a pod list that throws never fails the count", async () => {
    const source = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => APPS, pods: async () => podsOf(["claude", "agents-claude", "swap", ago(9)], ["claude", "agents-claude", "swap", ago(8)]) });
    expect((await source()).total).toBe(2);
    const broken = createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => APPS, pods: async () => { throw new Error("boom at /srv/synthetic/path"); } });
    const dto = await broken();
    expect(dto.total).toBe(1);
    expect(dto.notes).toEqual(["agent pods not read: unreachable"]);
    expect(JSON.stringify(dto)).not.toContain("/srv/");
  });

  test("without a pod reader the count is the ledgers only, with no note", async () => {
    const dto = await createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => APPS })();
    expect(dto).toMatchObject({ total: 1, idle: [], notes: [], rule: AGENT_ACTIVE_RULE });
  });

  test("an app list that cannot be read adds a note, and the count stays", async () => {
    const dto = await createGatewayAgentsSource({ now: () => NOW, sessions: async () => sessions, requests: async () => NO_REQUESTS, apps: async () => ({ configured: true, routes: new Map(), error: "admin unreachable" }) })();
    expect(dto.total).toBe(1);
    expect(dto.notes).toEqual([APPS_UNREADABLE_NOTE]);
    expect(dto.sessions[0]).toMatchObject({ route: "unknown", pool: null });
  });
});

describe("the agents panel with pods", () => {
  async function panelOf(dto: Awaited<ReturnType<ReturnType<typeof createGatewayAgentsSource>>>): Promise<PanelModel> {
    const res = await new WidgetService({
      limits: async () => ({ results: [] }),
      auth: async () => ({ entries: [] }),
      gatewayAgents: async () => dto,
      gatewayUsage: async () => ({ configured: false, rows: [] }),
    }, () => NOW).get("agents");
    expect(res.status).toBe(200);
    return res.body as PanelModel;
  }
  const sessions = sessionsView([sessionRow("sess-1-synthetic", "agents-claude", "claude", "alice", 1)]);

  test("one row per agent: the ledger row keeps its account, an idle pod shows its pool, identity and the source pod-idle", async () => {
    const dto = mergeAgentPods(summariseGatewayAgents(sessions, NOW, NO_REQUESTS, APPS), podsOf(["claude", "agents-claude", "swap", ago(9)], ["claude", "agents-claude", "swap", ago(8)]), APPS);
    const model = await panelOf(dto);
    expect(model.summary).toBe(`2 agents running (${AGENT_ACTIVE_RULE}${AGENT_POD_RULE_SUFFIX})`);
    expect(model.rows).toHaveLength(2);
    expect(model.rows[0]).toMatchObject({ pool: "agent-pool", identity: "alice", identitySource: "gateway-session" });
    expect(model.rows[1]).toMatchObject({ tool: "claude", pool: "agent-pool", identity: null, activeIdentity: null, sessionIdentity: "swap", identitySource: "pod-idle", app: "agents-claude", provider: "claude", route: "pool", value: "8m", lastRequest: "-", detail: "agent-pool / swap (idle)" });
    expect(model.tables![0]!.rows).toHaveLength(2);
    expect(model.stats).toEqual([{ label: "claude", value: "2", status: "ok" }]);
  });

  test("an idle pinned pod keeps its login as identity; the active account is never set for an idle pod", async () => {
    const dto = mergeAgentPods(summariseGatewayAgents(sessionsView([]), NOW, NO_REQUESTS, APPS), podsOf(["claude", "t3-claude-solo", "solo", ago(8)], ["gemini", "agents-gemini", "pool", ago(7)]), APPS);
    const model = await panelOf(dto);
    expect(model.rows.find((r) => r.app === "t3-claude-solo")).toMatchObject({ pool: null, identity: "solo", activeIdentity: null, sessionIdentity: null, route: "pin", detail: "solo (idle)" });
    expect(model.rows.find((r) => r.app === "agents-gemini")).toMatchObject({ pool: "agent-pool", identity: null, activeIdentity: null, sessionIdentity: "pool" });
  });

  test("notes follow the summary: a failed pod list and an unreadable app list", async () => {
    const dto = mergeAgentPods(summariseGatewayAgents(sessions, NOW, NO_REQUESTS, { configured: true, routes: new Map(), error: "admin unreachable" }), { configured: true, pods: [], cut: false, error: "access denied by the cluster" });
    const model = await panelOf(dto);
    expect(model.summary).toBe(`1 agent running (${AGENT_ACTIVE_RULE}); ${APPS_UNREADABLE_NOTE}; agent pods not read: access denied by the cluster`);
    expect(model.status).toBe("ok");
    expect(model.rows[0]).toMatchObject({ pool: null, identity: null });
  });

  test("a cut session list pads at most 200 rows, says so, and keeps the true total", async () => {
    const truncated = summariseGatewayAgents(sessionsView([sessionRow("sess-1-synthetic", "agents-claude", "claude", "alice", 1)], { truncated: true, totalSessions: 5000 }), NOW, NO_REQUESTS, APPS);
    const model = await panelOf(truncated);
    expect(truncated.total).toBe(5000);
    // The listed session plus 200 padding rows.
    expect(model.rows).toHaveLength(201);
    expect(model.summary).toContain("5000 agents running");
    expect(model.summary).toContain("rows capped: 200 of 5000 agents listed");
  });
});
