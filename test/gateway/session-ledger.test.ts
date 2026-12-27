import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { BODY_TAIL_BYTES, clientFamily, sessionKeyFromBodyTail, sessionKeyFromHeaders } from "../../src/gateway/session-key.ts";
import { aggregateSessionProviders, foldSessionUsage, sessionUsageTotals } from "../../src/gateway/session-usage.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { mapGatewaySessions } from "../../src/gateway/usage-view.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";

const SID = "6cc07c23-4501-42cb-ba6e-3c14d864219e";
const CODEX_SID = "01a1ff70-ad7f-7a20-9516-b226a8f39380";
const TASK_A = "task-9f3a-0001-synthetic";
const TASK_B = "task-9f3a-0002-synthetic";

describe("session key", () => {
  test("Claude Code header, Codex header and a plain request", () => {
    expect(sessionKeyFromHeaders(new Headers({ "x-claude-code-session-id": SID }))).toBe(SID);
    expect(sessionKeyFromHeaders(new Headers({ "session-id": CODEX_SID, "thread-id": CODEX_SID }))).toBe(CODEX_SID);
    expect(sessionKeyFromHeaders(new Headers({ "user-agent": "x" }))).toBeUndefined();
  });

  test("a value that is not shaped like an id never reaches the ledger", () => {
    expect(sessionKeyFromHeaders(new Headers({ "x-claude-code-session-id": "short" }))).toBeUndefined();
    expect(sessionKeyFromHeaders(new Headers({ "x-claude-code-session-id": "a b c d e f g h i" }))).toBeUndefined();
    expect(sessionKeyFromHeaders(new Headers({ "x-claude-code-session-id": "x".repeat(200) }))).toBeUndefined();
  });

  test("the body tail holds metadata.user_id with the session id, current and older shape", () => {
    const enc = new TextEncoder();
    const current = JSON.stringify({ model: "m", metadata: { user_id: JSON.stringify({ device_id: "d", account_uuid: "", session_id: SID }) }, max_tokens: 1 });
    expect(sessionKeyFromBodyTail(enc.encode(current))).toBe(SID);
    const older = JSON.stringify({ model: "m", metadata: { user_id: `user_abc_account_${CODEX_SID}_session_${SID}` } });
    expect(sessionKeyFromBodyTail(enc.encode(older))).toBe(SID);
    expect(sessionKeyFromBodyTail(enc.encode(JSON.stringify({ model: "m" })))).toBeUndefined();
    expect(sessionKeyFromBodyTail(new Uint8Array())).toBeUndefined();
  });

  const bodyKey = (body: unknown) => sessionKeyFromBodyTail(new TextEncoder().encode(JSON.stringify(body)));

  test("Claude needs the direct user_id field of the top-level metadata object", () => {
    const userId = JSON.stringify({ session_id: SID });
    expect(bodyKey({ metadata: {}, other: { user_id: userId } })).toBeUndefined();
    expect(bodyKey({ other: { metadata: { user_id: userId } } })).toBeUndefined();
    expect(bodyKey({ metadata: { other: { user_id: userId } } })).toBeUndefined();
    expect(bodyKey({ metadata: { other: userId } })).toBeUndefined();
    expect(bodyKey({ metadata: { user_id: { session_id: SID } } })).toBeUndefined();
  });

  test("Claude reads only a session-shaped string in user_id", () => {
    const key = (user_id: string) => bodyKey({ metadata: { user_id } });
    expect(key(JSON.stringify({ nested: { session_id: SID } }))).toBeUndefined();
    expect(key(JSON.stringify({ note: JSON.stringify({ session_id: SID }) }))).toBeUndefined();
    expect(key(JSON.stringify({ session_id: SID + '"suffix' }))).toBeUndefined();
    expect(key(JSON.stringify({ note: 'a "quote" with {braces}', session_id: SID }))).toBe(SID);
    expect(key(`user_fixture_session_${SID}suffix`)).toBeUndefined();
    expect(bodyKey({ other: `user_fixture_session_${SID}` })).toBeUndefined();
  });

  test("Claude reads only the final 4 KiB of an oversized body", () => {
    const metadata = { user_id: JSON.stringify({ session_id: SID }) };
    const padding = "é".repeat(BODY_TAIL_BYTES / 2);
    expect(bodyKey({ metadata, padding })).toBeUndefined();
    expect(bodyKey({ metadata: { padding, ...metadata } })).toBeUndefined();
    expect(bodyKey({ metadata: { user_id: JSON.stringify({ padding, session_id: SID }) } })).toBeUndefined();
    expect(bodyKey({ padding, metadata })).toBe(SID);
  });

  test("OpenCode header and the prompt cache key of a Responses or chat body are read as the session id", () => {
    const enc = new TextEncoder();
    expect(sessionKeyFromHeaders(new Headers({ "x-opencode-session": CODEX_SID }))).toBe(CODEX_SID);
    const responses = JSON.stringify({ model: "m", input: [], stream: true, prompt_cache_key: CODEX_SID, text: { verbosity: "low" } });
    expect(sessionKeyFromBodyTail(enc.encode(responses))).toBe(CODEX_SID);
    // A Claude Code session id keeps priority when both are present, and a key that is not shaped like an id is ignored.
    const both = JSON.stringify({ prompt_cache_key: CODEX_SID, metadata: { user_id: JSON.stringify({ session_id: SID }) } });
    expect(sessionKeyFromBodyTail(enc.encode(both))).toBe(SID);
    expect(sessionKeyFromBodyTail(enc.encode(JSON.stringify({ prompt_cache_key: "short" })))).toBeUndefined();
  });

  test("the prompt cache key is the last plain top-level field of the tail, never text inside a message", () => {
    const enc = new TextEncoder();
    const REAL = "top-level-key-0001";
    const INNER = "inside-message-0002";
    // An escaped copy inside a message (a quoted request) comes before the real top-level field.
    const quoted = JSON.stringify({ input: [{ role: "user", content: JSON.stringify({ prompt_cache_key: INNER }) }], prompt_cache_key: REAL, stream: true });
    expect(quoted).toContain(`\\"prompt_cache_key\\":\\"${INNER}\\"`);
    expect(sessionKeyFromBodyTail(enc.encode(quoted))).toBe(REAL);
    // Only the escaped copy: it is not the field of the request, so there is no id.
    const onlyInner = JSON.stringify({ input: [{ role: "user", content: JSON.stringify({ prompt_cache_key: INNER }) }], stream: true });
    expect(sessionKeyFromBodyTail(enc.encode(onlyInner))).toBeUndefined();
    // Two plain fields in the tail: the later one wins.
    const twice = `{"a":{"prompt_cache_key":"${INNER}"},"prompt_cache_key":"${REAL}","stream":true}`;
    expect(sessionKeyFromBodyTail(enc.encode(twice))).toBe(REAL);
  });

  test("Grok conversation header and the agy request.sessionId are read; a copy quoted inside a message is not", () => {
    const enc = new TextEncoder();
    expect(sessionKeyFromHeaders(new Headers({ "x-grok-conv-id": CODEX_SID }))).toBe(CODEX_SID);
    const agy = JSON.stringify({ project: "p", request: { contents: [], sessionId: CODEX_SID }, model: "m", requestType: "agent" });
    expect(sessionKeyFromBodyTail(enc.encode(agy))).toBe(CODEX_SID);
    const quoted = JSON.stringify({ request: { contents: [{ parts: [{ text: JSON.stringify({ sessionId: "inside-message-0002" }) }] }] } });
    expect(sessionKeyFromBodyTail(enc.encode(quoted))).toBeUndefined();
  });

  test("client family from the user agent", () => {
    expect(clientFamily("claude-cli/2.1.321 (external, sdk-cli)")).toBe("claude-cli");
    expect(clientFamily("codex_exec/0.167.0 (Linux)")).toBe("codex_exec");
    expect(clientFamily(null)).toBeUndefined();
  });
});

const at = (min: number): string => new Date(Date.UTC(2026, 10, 22, 3, min)).toISOString();
const base = { app: "pool-app", provider: "claude" as const, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, status: "ok", model: "m", client: "claude-cli" };

describe("session ledger: the split over accounts", () => {
  let store: MemoryGatewayStore;
  beforeEach(() => {
    store = new MemoryGatewayStore();
  });
  const sessions = async () => foldSessionUsage(await store.usageBySession(new Date(Date.UTC(2026, 10, 22)), undefined, {}));

  test("one session on one member", async () => {
    await store.appendUsage([
      { ...base, ts: at(1), identity: "alice", sessionKey: SID, inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 },
      { ...base, ts: at(2), identity: "alice", sessionKey: SID, inputTokens: 20, outputTokens: 7, cacheWriteTokens: 3 },
    ]);
    const [s] = await sessions();
    expect(s).toMatchObject({ sessionKey: SID, provider: "claude", client: "claude-cli", activeIdentity: "alice", turns: 2, firstTs: at(1), lastTs: at(2) });
    expect(s!.identities).toEqual([{ identity: "alice", turns: 2, inputTokens: 30, outputTokens: 12, cacheReadTokens: 100, cacheWriteTokens: 3, estCostUsd: 0, unpricedRequests: 2, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["m"], firstTs: at(1), lastTs: at(2) }]);
  });

  test("a swap in mid-session: two accounts, each with its own share, the latest one active", async () => {
    await store.appendUsage([
      { ...base, ts: at(1), identity: "alice", sessionKey: SID, inputTokens: 10, outputTokens: 1 },
      { ...base, ts: at(2), identity: "alice", sessionKey: SID, inputTokens: 10, outputTokens: 1 },
      { ...base, ts: at(3), identity: "bob", sessionKey: SID, inputTokens: 5, outputTokens: 2, cacheReadTokens: 50 },
      // another session, never mixed in
      { ...base, ts: at(4), identity: "carol", sessionKey: CODEX_SID, inputTokens: 99, outputTokens: 99 },
    ]);
    const list = await sessions();
    const s = list.find((x) => x.sessionKey === SID)!;
    expect(s.activeIdentity).toBe("bob");
    expect(s.turns).toBe(3);
    expect(s.identities.map((i) => [i.identity, i.turns, i.inputTokens, i.outputTokens, i.cacheReadTokens])).toEqual([
      ["bob", 1, 5, 2, 50],
      ["alice", 2, 20, 2, 0],
    ]);
    expect(list.find((x) => x.sessionKey === CODEX_SID)!.activeIdentity).toBe("carol");
  });

  test("swapping back: the account of the latest request is active, and keeps one entry with all its turns", async () => {
    await store.appendUsage([
      { ...base, ts: at(1), identity: "alice", sessionKey: SID, inputTokens: 1, outputTokens: 1 },
      { ...base, ts: at(2), identity: "bob", sessionKey: SID, inputTokens: 1, outputTokens: 1 },
      { ...base, ts: at(3), identity: "alice", sessionKey: SID, inputTokens: 1, outputTokens: 1 },
    ]);
    const [s] = await sessions();
    expect(s!.activeIdentity).toBe("alice");
    expect(s!.identities.map((i) => [i.identity, i.turns, i.firstTs, i.lastTs])).toEqual([
      ["alice", 2, at(1), at(3)],
      ["bob", 1, at(2), at(2)],
    ]);
  });

  test("rows without a key, rejected rows and the '-' identity never count; a key filter narrows", async () => {
    await store.appendUsage([
      { ...base, ts: at(1), identity: "alice", inputTokens: 1, outputTokens: 1 },
      { ...base, ts: at(2), identity: "-", sessionKey: SID, status: "rejected", inputTokens: 0, outputTokens: 0 },
      { ...base, ts: at(3), identity: "alice", sessionKey: SID, status: "rejected", inputTokens: 0, outputTokens: 0 },
      { ...base, ts: at(4), identity: "bob", sessionKey: CODEX_SID, inputTokens: 1, outputTokens: 1 },
    ]);
    expect((await sessions()).map((s) => s.sessionKey)).toEqual([CODEX_SID]);
    expect(await store.usageBySession(new Date(0), undefined, { sessionKeys: [SID] })).toEqual([]);
    expect((await store.usageBySession(new Date(0), undefined, { sessionKeys: [CODEX_SID] })).length).toBe(1);
  });

  test("a session with no gateway traffic is simply absent", async () => {
    expect(await sessions()).toEqual([]);
  });
});

describe("admin GET /usage/sessions", () => {
  const ADMIN = "adm-test-value-0001-0123456789abcdef";
  let inner: MemoryGatewayStore;
  let store: CachedGatewayStore;
  let admin: ReturnType<typeof createAdminApp>;
  const now = new Date("2026-11-22T04:00:00.000Z");
  const call = (path: string, token: string | null = ADMIN) => admin.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  beforeEach(async () => {
    inner = new MemoryGatewayStore();
    store = new CachedGatewayStore(inner);
    await store.warm();
    admin = createAdminApp({ store, adminToken: ADMIN, now: () => now });
    await inner.appendUsage([
      { ...base, ts: at(1), identity: "alice", sessionKey: SID, inputTokens: 10, outputTokens: 1 },
      { ...base, ts: at(2), identity: "bob", sessionKey: SID, inputTokens: 4, outputTokens: 2 },
      { ...base, ts: at(3), identity: "carol", provider: "codex", sessionKey: CODEX_SID, inputTokens: 1, outputTokens: 1 },
    ]);
  });
  afterEach(() => store.stop());

  test("401 without the admin token", async () => {
    expect((await call("/usage/sessions", null)).status).toBe(401);
  });

  test("answers each session with its active account and the split", async () => {
    const body = (await (await call("/usage/sessions?days=1")).json()) as { sessions: Array<Record<string, any>> };
    expect(body.sessions.map((s) => s.sessionKey)).toEqual([CODEX_SID, SID]);
    const s = body.sessions.find((x) => x.sessionKey === SID)!;
    expect(s.activeIdentity).toBe("bob");
    expect(s.identities.map((i: any) => i.identity)).toEqual(["bob", "alice"]);
    expect(Object.keys(s.identities[0]).sort()).toEqual(["cacheReadTokens", "cacheWriteTokens", "estCostUsd", "failedRequests", "firstTs", "identity", "inputTokens", "lastTs", "models", "outputTokens", "toolCalls", "toolErrors", "turns", "unpricedRequests"]);
  });

  test("cost, tool counts, failed requests and models of a session, never a prompt", async () => {
    await inner.appendUsage([
      { ...base, ts: at(5), identity: "bob", sessionKey: TASK_A, model: "ma", inputTokens: 100, outputTokens: 10, estCostUsd: 0.5, toolCalls: 3, toolErrors: 1, toolNames: ["Bash"] },
      { ...base, ts: at(6), identity: "bob", sessionKey: TASK_A, model: "mb", inputTokens: 50, outputTokens: 5, estCostUsd: 0.25, toolCalls: 1 },
      { ...base, ts: at(7), identity: "bob", sessionKey: TASK_A, status: "upstream_error", httpStatus: 502, inputTokens: 0, outputTokens: 0 },
      { ...base, ts: at(8), identity: "dave", sessionKey: TASK_A, model: "ma", inputTokens: 10, outputTokens: 1, estCostUsd: 0.125 },
    ]);
    const body = (await (await call(`/usage/sessions?days=1&session=${TASK_A}`)).json()) as { sessions: Array<Record<string, any>> };
    const s = body.sessions[0]!;
    expect(s).toMatchObject({ sessionKey: TASK_A, turns: 3, inputTokens: 160, outputTokens: 16, estCostUsd: 0.875, unpricedRequests: 0, failedRequests: 1, toolCalls: 4, toolErrors: 1, models: ["ma", "mb"] });
    const bob = s.identities.find((i: any) => i.identity === "bob");
    expect(bob).toMatchObject({ turns: 2, estCostUsd: 0.75, failedRequests: 1, toolCalls: 4, toolErrors: 1, models: ["ma", "mb"] });
    expect(JSON.stringify(body)).not.toContain("Bash");
  });

  test("a session with failed requests only is no session, and comes apart as failedOnly with the times of its failures", async () => {
    await inner.appendUsage([
      { ...base, ts: at(5), identity: "bob", sessionKey: TASK_A, status: "rejected", httpStatus: 429, inputTokens: 0, outputTokens: 0 },
      { ...base, ts: at(6), identity: "bob", sessionKey: TASK_A, status: "upstream_error", httpStatus: 502, inputTokens: 0, outputTokens: 0 },
    ]);
    const body = (await (await call("/usage/sessions?days=1")).json()) as { sessions: Array<Record<string, any>>; totals: { all: { sessions: number } }; failedOnly: Array<Record<string, any>> };
    expect(body.sessions.map((s) => s.sessionKey)).toEqual([CODEX_SID, SID]);
    expect(body.totals.all.sessions).toBe(2);
    expect(body.failedOnly).toEqual([{ sessionKey: TASK_A, provider: "claude", app: "pool-app", identity: "bob", failedRequests: 2, firstTs: at(5), lastTs: at(6) }]);
    // The window bound applies to it, and it never leaks a prompt or a token count.
    const before = (await (await call(`/usage/sessions?since=${encodeURIComponent(at(0))}&until=${encodeURIComponent(at(5))}`)).json()) as { failedOnly: unknown[] };
    expect(before.failedOnly).toEqual([]);
  });

  test("a key prefix keeps only the sessions that start with it, as plain text", async () => {
    await inner.appendUsage([
      { ...base, ts: at(5), identity: "bob", sessionKey: TASK_A, inputTokens: 1, outputTokens: 1 },
      { ...base, ts: at(6), identity: "bob", sessionKey: TASK_B, inputTokens: 1, outputTokens: 1 },
    ]);
    const keys = async (q: string) => ((await (await call(`/usage/sessions?days=1${q}`)).json()) as any).sessions.map((s: any) => s.sessionKey).sort();
    expect(await keys("&prefix=task-9f3a")).toEqual([TASK_A, TASK_B]);
    expect(await keys(`&prefix=${TASK_A}`)).toEqual([TASK_A]);
    expect(await keys("&prefix=%25")).toEqual([]);
    expect(((await (await call(`/usage/sessions?days=1&prefix=${TASK_A}`)).json()) as any).prefix).toBe(TASK_A);
    expect((await call(`/usage/sessions?days=1&prefix=${"x".repeat(129)}`)).status).toBe(400);
  });

  test("a control character in the prefix or in a session id is a 400, also DEL", async () => {
    for (const bad of ["%00", "%1f", "%0a", "%7f"]) {
      expect((await call(`/usage/sessions?days=1&prefix=ab${bad}cd`)).status).toBe(400);
      expect((await call(`/usage/sessions?days=1&session=ab${bad}cd`)).status).toBe(400);
      expect((await call(`/usage/sessions?days=1&session=${SID},ab${bad}cd`)).status).toBe(400);
    }
    expect((await call(`/usage/sessions?days=1&session=${"x".repeat(129)}`)).status).toBe(400);
    expect((await call(`/usage/sessions?days=1&session=${"x".repeat(128)}`)).status).toBe(200);
  });

  test("a row cap lists the newest sessions, sets truncated and keeps server totals over every session", async () => {
    const capped = createAdminApp({ store, adminToken: ADMIN, now: () => now, maxSessionRows: 1 });
    const get = async (a: typeof capped) => (await (await a.request("http://admin.test/usage/sessions?days=1", { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as any;
    const cut = await get(capped);
    expect(cut.truncated).toBe(true);
    expect(cut.sessions.map((s: any) => s.sessionKey)).toEqual([CODEX_SID]);
    expect(cut.totals.all).toMatchObject({ sessions: 2, requests: 3, tokens: 19 });
    expect(cut.totals.byProvider.map((p: any) => [p.provider, p.sessions, p.requests])).toEqual([["claude", 1, 2], ["codex", 1, 1]]);
    const whole = await get(admin);
    expect(whole.truncated).toBe(false);
    expect(whole.sessions).toHaveLength(2);
    expect(whole.totals).toEqual(cut.totals);
  });

  test("filters by provider and by session id", async () => {
    const byProvider = (await (await call("/usage/sessions?days=1&provider=codex")).json()) as any;
    expect(byProvider.sessions.map((s: any) => s.sessionKey)).toEqual([CODEX_SID]);
    const byKey = (await (await call(`/usage/sessions?days=1&session=${SID}`)).json()) as any;
    expect(byKey.sessions.map((s: any) => s.sessionKey)).toEqual([SID]);
    expect((await call("/usage/sessions?provider=nope")).status).toBe(400);
  });

  test("the console mapper keeps the shape and drops malformed entries", async () => {
    const body = await (await call("/usage/sessions?days=1")).json();
    const mapped = mapGatewaySessions(body);
    expect(mapped.find((s) => s.sessionKey === SID)!.activeIdentity).toBe("bob");
    expect(mapGatewaySessions({ sessions: [{ sessionKey: "", provider: "claude", identities: [] }, null, { sessionKey: SID, provider: "claude", identities: [] }] })).toEqual([]);
    expect(mapGatewaySessions(null)).toEqual([]);
  });
});

describe("the proxy writes the session key to the ledger", () => {
  async function run(headers: Record<string, string>, body: unknown = { model: "claude-x" }) {
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { await req.arrayBuffer(); return new Response('{"model":"claude-x","usage":{"input_tokens":3,"output_tokens":2}}', { headers: { "content-type": "application/json" } }); } });
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    const t = generateToken();
    await store.putApp({ name: "a", owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
    await store.addToken({ app: "a", prefix: t.prefix, hash: t.hash, createdAt: new Date().toISOString() });
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "x" }), refreshAfter401: async () => ({ identity: "alice", accessToken: "y" }) } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["alice"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${upstream.port}${new URL(String(input)).pathname}`, init)) as typeof fetch,
      now: () => new Date(),
      metrics: noopMetrics,
      log: () => {},
    };
    const res = await createGatewayApp(deps).fetch(new Request("http://gw/a/v1/messages", { method: "POST", headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321", ...headers }, body: JSON.stringify(body) }));
    await res.arrayBuffer();
    await ledger.flush();
    upstream.stop(true);
    const rows = await store.usageBySession(new Date(0), undefined, {});
    await ledger.close();
    return rows;
  }

  test("from the Claude Code header, with the tool family", async () => {
    const rows = await run({ "x-claude-code-session-id": SID, "user-agent": "claude-cli/2.1.321 (external, sdk-cli)" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionKey: SID, provider: "claude", app: "a", client: "claude-cli", identity: "alice", turns: 1, inputTokens: 3, outputTokens: 2 });
  });

  test("from metadata.user_id in the body when no header names it", async () => {
    const rows = await run({}, { model: "claude-x", metadata: { user_id: JSON.stringify({ session_id: SID }) } });
    expect(rows[0]).toMatchObject({ sessionKey: SID, identity: "alice" });
  });

  test("a request with no session id leaves the row out of the session view", async () => {
    expect(await run({})).toEqual([]);
  });
});

describe("multi-provider session aggregation (H7)", () => {
  test("counts distinct sessions across providers while preserving all per-provider spend", () => {
    const folded = foldSessionUsage([
      { sessionKey: SID, provider: "claude", app: "pool-a", client: "claude-cli", identity: "alice", turns: 8, inputTokens: 800, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 1.5, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["sonnet-x"], firstTs: at(1), lastTs: at(5) },
      { sessionKey: SID, provider: "bedrock", app: "pool-b", client: "claude-cli", identity: "aws-main", turns: 3, inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.75, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["sonnet-x"], firstTs: at(6), lastTs: at(9) },
    ]);
    expect(folded).toHaveLength(2);
    const totals = sessionUsageTotals(folded);
    expect(totals.all.sessions).toBe(1);
    expect(totals.all.requests).toBe(11);
    expect(totals.all.tokens).toBe(1500);
    expect(totals.all.estCostUsd).toBeCloseTo(2.25, 9);
    expect(totals.byProvider.map((p) => [p.provider, p.sessions, p.estCostUsd])).toEqual([
      ["bedrock", 1, 0.75],
      ["claude", 1, 1.5],
    ]);

    const agg = aggregateSessionProviders(
      folded.map((s) => ({
        provider: s.provider,
        app: s.app,
        activeIdentity: s.activeIdentity,
        turns: s.turns,
        tokens: s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens,
        estCostUsd: s.estCostUsd,
        firstTs: s.firstTs,
        lastTs: s.lastTs,
      })),
    )!;
    expect(agg.provider).toBe("claude");
    expect(agg.turns).toBe(11);
    expect(agg.tokens).toBe(1500);
    expect(agg.estCostUsd).toBeCloseTo(2.25, 9);
    expect(agg.providers.map((p) => p.provider)).toEqual(["claude", "bedrock"]);
  });
});

describe("session project attribution (mo-hqmckd)", () => {
  test("foldSessionUsage picks the project from the latest row with a non-empty project and ignores blanks", () => {
    const folded = foldSessionUsage([
      { sessionKey: SID, provider: "claude", app: "pool-a", client: "claude-cli", identity: "alice", project: "example-org/old", turns: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.1, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["sonnet-x"], firstTs: at(1), lastTs: at(2) },
      { sessionKey: SID, provider: "claude", app: "pool-a", client: "claude-cli", identity: "bob", project: "  example-org/current  ", turns: 3, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.2, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["sonnet-x"], firstTs: at(3), lastTs: at(5) },
      { sessionKey: SID, provider: "claude", app: "pool-a", client: "claude-cli", identity: "carol", project: "   ", turns: 1, inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.05, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["sonnet-x"], firstTs: at(6), lastTs: at(7) },
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0]!.project).toBe("example-org/current");
  });

  test("MemoryGatewayStore.usageBySession selects latest non-empty project for ok and failed-only rows", async () => {
    const store = new MemoryGatewayStore();
    const baseRow = {
      app: "agents-claude",
      provider: "claude" as const,
      identity: "alice",
      model: "claude-sonnet-4-5",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estCostUsd: 0.01,
      latencyMs: 100,
      httpStatus: 200,
      streamed: false,
    };
    await store.appendUsage([
      { ...baseRow, ts: at(1), status: "ok", sessionKey: SID, project: "example-org/early" },
      { ...baseRow, ts: at(3), status: "ok", sessionKey: SID, project: "  example-org/latest  " },
      { ...baseRow, ts: at(5), status: "ok", sessionKey: SID, project: "   " },
      { ...baseRow, ts: at(6), status: "upstream_500", sessionKey: CODEX_SID, project: "example-org/fail-old" },
      { ...baseRow, ts: at(8), status: "upstream_500", sessionKey: CODEX_SID, project: "example-org/fail-new" },
    ]);

    const rows = await store.usageBySession(new Date(Date.UTC(2026, 10, 22)), undefined, { includeFailedOnly: true });
    const okRow = rows.find((r) => r.sessionKey === SID);
    const failedRow = rows.find((r) => r.sessionKey === CODEX_SID);
    expect(okRow?.project).toBe("example-org/latest");
    expect(failedRow?.project).toBe("example-org/fail-new");
  });
});
