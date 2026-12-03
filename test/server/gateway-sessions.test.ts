import { describe, expect, test } from "bun:test";
import type { SessionUsage } from "../../src/gateway/types.ts";
import { mapGatewaySessions, type GatewaySessionsView } from "../../src/gateway/usage-view.ts";
import { createApp } from "../../src/server/app.ts";
import { createGatewaySessionsSource, summariseGatewaySessions, transcriptNote } from "../../src/server/gateway-sessions.ts";
import type { GatewaySessionsDto } from "../../src/server/types.ts";

const NOW = new Date("2026-11-30T02:00:00.000Z");
const ago = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const ID_A = "6cc07c23-4501-42cb-ba6e-3c14d864219e";
const ID_B = "01a1ff70-ad7f-7a20-9516-b226a8f39380";
const ID_C = "9f3a0001-aaaa-4bbb-8ccc-000000000003";

const session = (key: string, provider: string, app: string, identity: string, minutesAgo: number, over: Partial<SessionUsage> = {}): SessionUsage => ({
  sessionKey: key,
  provider,
  app,
  client: "claude-cli",
  activeIdentity: identity,
  identities: [{ identity, turns: 4, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: [], firstTs: ago(minutesAgo + 30), lastTs: ago(minutesAgo) }],
  turns: 4,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estCostUsd: 0,
  unpricedRequests: 0,
  failedRequests: 1,
  toolCalls: 0,
  toolErrors: 0,
  models: [],
  firstTs: ago(minutesAgo + 30),
  lastTs: ago(minutesAgo),
  ...over,
});

const LEDGER: SessionUsage[] = [
  session(ID_A, "claude", "agents-claude", "alice", 2),
  session(ID_B, "codex", "agents-codex", "carol", 4),
  session(ID_C, "claude", "agents-claude", "bob", 60 * 30),
  session("sess-old-synthetic", "claude", "agents-claude", "alice", 60 * 24 * 20),
];
const view = (sessions: SessionUsage[], over: Partial<GatewaySessionsView> = {}): GatewaySessionsView => ({ configured: true, sessions, ...over });

describe("the truncated flag follows the view, not the whole window", () => {
  // The admin cut its list: the kept prefix reaches back 3 hours. A cut hides only sessions older than that.
  const cut = view([session(ID_A, "claude", "agents-claude", "alice", 2), session(ID_B, "codex", "agents-codex", "carol", 180)], { truncated: true });
  test("Active only (the last 10 minutes) is complete: the kept list reaches back past it", () => {
    expect(summariseGatewaySessions(cut, NOW, { days: 7, active: true }).truncated).toBe(false);
  });
  test("a window that reaches past the oldest kept session stays flagged", () => {
    expect(summariseGatewaySessions(cut, NOW, { days: 7 }).truncated).toBe(true);
    expect(summariseGatewaySessions(cut, NOW, { days: 7, provider: "codex" }).truncated).toBe(true);
  });
  test("a window that ends inside the kept list is complete", () => {
    expect(summariseGatewaySessions(view(cut.sessions, { truncated: true }), NOW, { days: 1 }).truncated).toBe(true);
    const wide = view([session(ID_A, "claude", "agents-claude", "alice", 2), session(ID_B, "codex", "agents-codex", "carol", 60 * 30)], { truncated: true });
    expect(summariseGatewaySessions(wide, NOW, { days: 1 }).truncated).toBe(false);
  });
  test("an uncut list is never flagged", () => {
    expect(summariseGatewaySessions(view(cut.sessions), NOW, { days: 7, active: true }).truncated).toBe(false);
  });
});

describe("Sessions list from the gateway ledger", () => {
  test("lists active and historical sessions of every app, newest request first, with start, last request and request count", () => {
    const dto = summariseGatewaySessions(view(LEDGER), NOW, { days: 7 });
    expect(dto.error).toBeNull();
    expect(dto.sessions.map((s) => [s.sessionId, s.active])).toEqual([[ID_A, true], [ID_B, true], [ID_C, false]]);
    expect(dto.total).toBe(3);
    expect(dto.activeCount).toBe(2);
    expect(dto.sessions[0]).toMatchObject({ app: "agents-claude", provider: "claude", identity: "alice", requests: 4, failedRequests: 1, startedAt: ago(32), lastRequestAt: ago(2), client: "claude-cli" });
    expect(dto.sessions[0]!.identities).toEqual([{ identity: "alice", requests: 4, firstSeen: ago(32), lastSeen: ago(2) }]);
  });

  test("the window, the active filter, the provider and the identity narrow the list", () => {
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 30 }).total).toBe(4);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 7, active: true }).sessions.map((s) => s.sessionId)).toEqual([ID_A, ID_B]);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { provider: "codex" }).sessions.map((s) => s.sessionId)).toEqual([ID_B]);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { identity: "bob" }).sessions.map((s) => s.sessionId)).toEqual([ID_C]);
    // Lists: several providers, several accounts as bare names or as tree tokens.
    const ids = (q: Parameters<typeof summariseGatewaySessions>[2]) => summariseGatewaySessions(view(LEDGER), NOW, { days: 7, ...q }).sessions.map((s) => s.sessionId);
    expect(ids({ providers: ["codex", "claude"] })).toEqual([ID_A, ID_B, ID_C]);
    expect(ids({ identities: ["alice", "bob"] })).toEqual([ID_A, ID_C]);
    expect(ids({ identities: ["claude.alice", "codex.carol"] })).toEqual([ID_A, ID_B]);
    expect(ids({ identities: ["codex.alice"] })).toEqual([]);
    expect(ids({ providers: ["claude"], identities: ["alice", "carol"] })).toEqual([ID_A]);
    expect(ids({ providers: [], identities: [] })).toEqual([ID_A, ID_B, ID_C]);
    // An out-of-range window is clamped, never refused.
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 9999 }).days).toBe(30);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: -3 }).days).toBe(1);
  });

  test("an unreadable ledger is an error with a null total, never an empty list", () => {
    const failed = summariseGatewaySessions({ configured: true, sessions: [], error: "admin answered 503" }, NOW, {});
    expect(failed).toMatchObject({ error: "admin answered 503", total: null, activeCount: null, sessions: [] });
    expect(summariseGatewaySessions({ configured: false, sessions: [] }, NOW, {}).error).toBe("gateway admin is not configured");
  });

  test("the loader turns a throw into the same error", async () => {
    const source = createGatewaySessionsSource({ now: () => NOW, sessions: async () => { throw new Error("boom"); } });
    expect(await source({})).toMatchObject({ error: "admin unreachable", total: null });
  });
});

describe("the ledger read cache", () => {
  test("two calls inside 10 s with different filters and the same days make one read", async () => {
    let reads = 0;
    let clock = NOW;
    const source = createGatewaySessionsSource({ now: () => clock, sessions: async () => { reads += 1; return view(LEDGER); } });
    const all = await source({ days: 7 });
    clock = new Date(NOW.getTime() + 5_000);
    const filtered = await source({ days: 7, identity: "bob" });
    expect(reads).toBe(1);
    expect(filtered.sessions.map((s) => s.sessionId)).toEqual([ID_C]);
    expect(all.sessions.length).toBeGreaterThan(filtered.sessions.length);
    // Another day range is another read; an expired entry is read again.
    await source({ days: 3 });
    expect(reads).toBe(2);
    clock = new Date(NOW.getTime() + 11_000);
    await source({ days: 7 });
    expect(reads).toBe(3);
  });

  test("callers that arrive during a read share it", async () => {
    let reads = 0;
    const source = createGatewaySessionsSource({ now: () => NOW, sessions: async () => { reads += 1; await Promise.resolve(); return view(LEDGER); } });
    await Promise.all([source({}), source({ active: true }), source({ provider: "claude" })]);
    expect(reads).toBe(1);
  });
});

describe("the transcript cell", () => {
  test("says where the transcript is and that it is not served yet; the node comes from the ledger", () => {
    const named = summariseGatewaySessions(view([session(ID_A, "claude", "agents-claude", "alice", 2, { node: "node-synthetic-1" })]), NOW, {});
    expect(named.sessions[0]!.transcript).toEqual({ status: "not-served", node: "node-synthetic-1", note: "transcript on node node-synthetic-1: not served yet" });
    // A ledger that names no node says so. It never leaves the cell empty.
    const unnamed = summariseGatewaySessions(view(LEDGER), NOW, {});
    for (const row of unnamed.sessions) expect(row.transcript).toEqual({ status: "not-served", node: null, note: "transcript on node unknown node: not served yet" });
    expect(transcriptNote(undefined).note).toBe("transcript on node unknown node: not served yet");
  });

  test("the admin node field is read when the admin sends one", () => {
    const body = { sessions: [{ sessionKey: ID_A, provider: "claude", app: "agents-claude", node: "node-synthetic-2", turns: 1, identities: [{ identity: "alice", turns: 1, firstTs: ago(2), lastTs: ago(1) }] }] };
    expect(mapGatewaySessions(body)[0]!.node).toBe("node-synthetic-2");
    expect(mapGatewaySessions({ sessions: [{ ...body.sessions[0], node: 5 }] })[0]!.node).toBeUndefined();
  });
});

describe("GET /api/sessions/gateway", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };

  test("passes the filters to the source and answers its payload", async () => {
    const seen: unknown[] = [];
    const dto: GatewaySessionsDto = summariseGatewaySessions(view(LEDGER), NOW, { days: 7 });
    const app = createApp({ ...base, gatewaySessions: async (q) => (seen.push(q), dto) });
    const res = await app.request("/api/sessions/gateway?days=3&active=1&provider=claude,codex&identity=claude.alice,%20bob,,bob", { headers });
    expect(res.status).toBe(200);
    expect(((await res.json()) as GatewaySessionsDto).total).toBe(3);
    expect(seen).toEqual([{ days: 3, active: true, providers: ["claude", "codex"], identities: ["claude.alice", "bob"] }]);
    // An old single-value address still reads as a list of one.
    await app.request("/api/sessions/gateway?provider=claude&identity=alice", { headers });
    expect(seen[1]).toMatchObject({ providers: ["claude"], identities: ["alice"] });
  });

  test("an unreadable ledger answers 200 with the error, so the page can show it", async () => {
    const dto = summariseGatewaySessions({ configured: true, sessions: [], error: "admin unreachable" }, NOW, {});
    const res = await createApp({ ...base, gatewaySessions: async () => dto }).request("/api/sessions/gateway", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ error: "admin unreachable", total: null, sessions: [] });
  });
});
