import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionUsage } from "../../src/gateway/types.ts";
import type { GatewaySessionsView } from "../../src/gateway/usage-view.ts";
import { buildTranscriptIndex, readIndexedTranscript, transcriptRoots, transcriptStatusFor, TRANSCRIPT_ROOTS_ENV } from "../../src/server/agent-transcripts.ts";
import { createApp } from "../../src/server/app.ts";
import { createGatewaySessionsSource, summariseGatewaySessions } from "../../src/server/gateway-sessions.ts";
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
const noIndex = { index: undefined, rootsConfigured: false, roots: 0 };

describe("Sessions list from the gateway ledger", () => {
  test("lists active and historical sessions of every app, newest request first, with start, last request and request count", () => {
    const dto = summariseGatewaySessions(view(LEDGER), NOW, { days: 7 }, noIndex);
    expect(dto.error).toBeNull();
    expect(dto.sessions.map((s) => [s.sessionId, s.active])).toEqual([[ID_A, true], [ID_B, true], [ID_C, false]]);
    expect(dto.total).toBe(3);
    expect(dto.activeCount).toBe(2);
    expect(dto.sessions[0]).toMatchObject({ app: "agents-claude", provider: "claude", identity: "alice", requests: 4, failedRequests: 1, startedAt: ago(32), lastRequestAt: ago(2), client: "claude-cli" });
    expect(dto.sessions[0]!.identities).toEqual([{ identity: "alice", requests: 4, firstSeen: ago(32), lastSeen: ago(2) }]);
  });

  test("the window, the active filter, the provider and the identity narrow the list", () => {
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 30 }, noIndex).total).toBe(4);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 7, active: true }, noIndex).sessions.map((s) => s.sessionId)).toEqual([ID_A, ID_B]);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { provider: "codex" }, noIndex).sessions.map((s) => s.sessionId)).toEqual([ID_B]);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { identity: "bob" }, noIndex).sessions.map((s) => s.sessionId)).toEqual([ID_C]);
    // An out-of-range window is clamped, never refused.
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: 9999 }, noIndex).days).toBe(30);
    expect(summariseGatewaySessions(view(LEDGER), NOW, { days: -3 }, noIndex).days).toBe(1);
  });

  test("an unreadable ledger is an error with a null total, never an empty list", () => {
    const failed = summariseGatewaySessions({ configured: true, sessions: [], error: "admin answered 503" }, NOW, {}, noIndex);
    expect(failed).toMatchObject({ error: "admin answered 503", total: null, activeCount: null, sessions: [] });
    expect(summariseGatewaySessions({ configured: false, sessions: [] }, NOW, {}, noIndex).error).toBe("gateway admin is not configured");
  });

  test("the loader turns a throw into the same error", async () => {
    const source = createGatewaySessionsSource({ now: () => NOW, sessions: async () => { throw new Error("boom"); } });
    expect(await source({})).toMatchObject({ error: "admin unreachable", total: null });
  });
});

describe("transcripts of sessions on other nodes", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ais-agent-roots-"));
    // A whole config folder of one login, and a projects folder kept apart from its config folder.
    mkdirSync(join(root, "claude", "alice", "projects", "-srv-synthetic-proj"), { recursive: true });
    mkdirSync(join(root, "claude", "pool.projects", "-srv-synthetic-other"), { recursive: true });
    const user = { type: "user", message: { role: "user", content: "SYNTHETIC_FIXTURE hello agent" }, timestamp: ago(31), cwd: "/srv/synthetic/proj" };
    const assistant = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "SYNTHETIC_FIXTURE hello user" }] }, timestamp: ago(30) };
    writeFileSync(join(root, "claude", "alice", "projects", "-srv-synthetic-proj", `${ID_A}.jsonl`), [user, assistant].map((l) => JSON.stringify(l)).join("\n") + "\n");
    writeFileSync(join(root, "claude", "pool.projects", "-srv-synthetic-other", `${ID_C}.jsonl`), JSON.stringify(user) + "\n");
    writeFileSync(join(root, "claude", "pool.projects", "-srv-synthetic-other", "notes.txt"), "not a transcript");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("roots come from the environment: absolute paths only, colon separated, no duplicates", () => {
    expect(transcriptRoots({ [TRANSCRIPT_ROOTS_ENV]: `/a/one:relative:/b/two::/a/one` })).toEqual(["/a/one", "/b/two"]);
    expect(transcriptRoots({})).toEqual([]);
  });

  test("the index finds a session by id in both layouts and ignores other files", async () => {
    const index = await buildTranscriptIndex({ roots: [root, join(root, "missing")] });
    expect([...index.files.keys()].sort()).toEqual([ID_A, ID_C].sort());
    expect(index.roots).toBe(2);
    // The own homes are read in addition to the roots.
    const own = join(root, "own", "projects", "-srv-synthetic-own");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, `${ID_B}.jsonl`), "{}\n");
    const both = await buildTranscriptIndex({ roots: [root], ownProjectsDirs: async () => [join(root, "own", "projects")] });
    expect(both.files.has(ID_B)).toBe(true);
    expect(both.files.has(ID_A)).toBe(true);
  });

  test("a transcript is read by session id; an unknown or path-shaped id finds nothing", async () => {
    const index = await buildTranscriptIndex({ roots: [root] });
    const t = await readIndexedTranscript(index, "alice", ID_A, 50);
    expect(t?.session).toMatchObject({ id: ID_A, tool: "claude", identity: "alice", cwd: "/srv/synthetic/proj" });
    expect(t?.turns.map((x) => [x.role, x.text])).toEqual([["user", "SYNTHETIC_FIXTURE hello agent"], ["assistant", "SYNTHETIC_FIXTURE hello user"]]);
    expect(await readIndexedTranscript(index, "alice", "../../etc/passwd", 50)).toBeUndefined();
    expect(await readIndexedTranscript(index, "alice", "no-such-session", 50)).toBeUndefined();
  });

  test("a row says why it has no transcript, never empty", async () => {
    const index = await buildTranscriptIndex({ roots: [root] });
    expect(transcriptStatusFor("claude", ID_A, index, true)).toEqual({ status: "available" });
    const missing = transcriptStatusFor("claude", "no-such-session", index, true);
    expect(missing.status).toBe("not-mounted");
    expect((missing as { note: string }).note).toContain("not under the mounted roots");
    const unmounted = transcriptStatusFor("claude", ID_A, undefined, false);
    expect(unmounted.status).toBe("not-mounted");
    expect((unmounted as { note: string }).note).toContain(TRANSCRIPT_ROOTS_ENV);
    expect(transcriptStatusFor("codex", ID_B, index, true).status).toBe("unsupported");
  });

  test("the list marks each row with its transcript status", async () => {
    const source = createGatewaySessionsSource({ now: () => NOW, sessions: async () => view(LEDGER), index: () => buildTranscriptIndex({ roots: [root] }) });
    const dto = await source({ days: 7 });
    expect(dto.transcriptRoots).toBe(1);
    const by = new Map(dto.sessions.map((s) => [s.sessionId, s.transcript.status]));
    expect(by.get(ID_A)).toBe("available");
    expect(by.get(ID_C)).toBe("available");
    expect(by.get(ID_B)).toBe("unsupported");
    const bare = await createGatewaySessionsSource({ now: () => NOW, sessions: async () => view(LEDGER), index: () => buildTranscriptIndex({ roots: [] }) })({ days: 7 });
    expect(bare.sessions.find((s) => s.sessionId === ID_A)?.transcript.status).toBe("not-mounted");
    expect(bare.transcriptRoots).toBe(0);
  });
});

describe("GET /api/sessions/gateway", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };

  test("passes the filters to the source and answers its payload", async () => {
    const seen: unknown[] = [];
    const dto: GatewaySessionsDto = summariseGatewaySessions(view(LEDGER), NOW, { days: 7 }, noIndex);
    const app = createApp({ ...base, gatewaySessions: async (q) => (seen.push(q), dto) });
    const res = await app.request("/api/sessions/gateway?days=3&active=1&provider=claude&identity=alice", { headers });
    expect(res.status).toBe(200);
    expect(((await res.json()) as GatewaySessionsDto).total).toBe(3);
    expect(seen).toEqual([{ days: 3, active: true, provider: "claude", identity: "alice" }]);
  });

  test("an unreadable ledger answers 200 with the error, so the page can show it", async () => {
    const dto = summariseGatewaySessions({ configured: true, sessions: [], error: "admin unreachable" }, NOW, {}, noIndex);
    const res = await createApp({ ...base, gatewaySessions: async () => dto }).request("/api/sessions/gateway", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ error: "admin unreachable", total: null, sessions: [] });
  });
});
