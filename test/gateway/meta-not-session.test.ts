import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";

/**
 * Owner rule (5 Dec 2026): a model list read, a usage read or any other meta call is not an agent turn. It must create no session, no
 * ledger row and no Console session count, even when the app sends a FIXED session header on every call (T3 OpenCode homes do).
 */
const FIXED = "SYNTHETIC_FIXTURE-app-session";
const NOW = new Date("2026-12-05T08:00:00.000Z");
const live = (u: number) => ({ status: "live" as const, maxUtilization: u, windows: [{ label: "five-hour", utilization: u }], capturedAt: NOW.toISOString() });

/** Usage tap results seen by the last `send` (a meta call must add none). */
const taps: string[] = [];

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Case {
  provider: GatewayProvider;
  style: ApiStyle;
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  answer: string;
}

const MODELS = '{"object":"list","data":[{"id":"m-synthetic"}]}';
const CHAT = '{"model":"m-synthetic","usage":{"prompt_tokens":3,"completion_tokens":2}}';
const MSG = '{"model":"m-synthetic","usage":{"input_tokens":3,"output_tokens":2}}';

const META: Case[] = [
  { provider: "opencode", style: "openai", method: "GET", path: "/v1/models", headers: { "x-opencode-session": FIXED }, answer: MODELS },
  { provider: "opencode", style: "openai", method: "GET", path: "/v1/usage", headers: { "x-opencode-session": FIXED }, answer: "{}" },
  { provider: "claude", style: "anthropic", method: "GET", path: "/v1/models", headers: { "x-claude-code-session-id": FIXED }, answer: MODELS },
  { provider: "claude", style: "anthropic", method: "GET", path: "/api/oauth/usage", headers: { "x-claude-code-session-id": FIXED }, answer: "{}" },
  { provider: "codex", style: "openai", method: "GET", path: "/v1/models", headers: { "session-id": FIXED }, answer: MODELS },
  { provider: "grok", style: "openai", method: "GET", path: "/v1/models", headers: { "x-grok-conv-id": FIXED }, answer: MODELS },
  { provider: "kimi", style: "openai", method: "GET", path: "/models", headers: { "x-session-id": FIXED }, answer: MODELS },
  { provider: "zai", style: "openai", method: "GET", path: "/models", headers: { "x-session-id": FIXED }, answer: MODELS },
  { provider: "subq", style: "openai", method: "GET", path: "/models", headers: { "x-session-id": FIXED }, answer: MODELS },
];

const INFERENCE: Case[] = [
  { provider: "opencode", style: "openai", method: "POST", path: "/v1/chat/completions", headers: { "x-opencode-session": FIXED }, body: { model: "m-synthetic", messages: [] }, answer: CHAT },
  { provider: "claude", style: "anthropic", method: "POST", path: "/v1/messages", headers: { "x-claude-code-session-id": FIXED }, body: { model: "m-synthetic", max_tokens: 1 }, answer: MSG },
];

async function send(c: Case, kinds: string[] = [], extra: Partial<GatewayDeps> = {}): Promise<{ rows: UsageRow[]; logs: Array<Record<string, unknown>>; status: number }> {
  taps.length = 0;
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const t = generateToken();
  const app: GatewayApp = { name: "pool-app", owner: "o", namespace: "agents", consumer: "agents", provider: c.provider, style: c.style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
  await store.putApp(app);
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const logs: Array<Record<string, unknown>> = [];
  const metrics: GatewayMetrics = { ...noopMetrics, usageTap: (e) => void taps.push(e.result), metaRequest: (a, p, k) => void kinds.push(`${a}|${p}|${k}`) };
  const deps = {
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: "SYNTHETIC_FIXTURE-project", region: "eu-west-1" }), loggedOut: async () => false } as unknown as GatewayDeps["creds"],
    usageFor: async (_p: string, id: string) => live(id === "bob" ? 5 : 70),
    poolMembers: async () => ["alice", "bob"],
    fetch: (async () => new Response(c.answer, { headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    now: () => NOW,
    metrics,
    log: (line: string) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not JSON
      }
    },
    sleep: async () => {},
    ...extra,
  } as unknown as GatewayDeps;
  const cliUa =
    c.provider === "claude"
      ? "claude-cli/2.1.321"
      : c.provider === "codex"
        ? "codex_cli_rs/0.167.0"
        : c.provider === "gemini"
          ? "antigravity/cli/1.5.20"
          : c.provider === "grok"
            ? "grok-shell/1.0.79"
            : c.provider === "kimi"
              ? "kimi-code-cli/0.26.0"
              : undefined;
  const res = await createGatewayApp(deps).request(`http://gw.test/${app.name}${c.path}`, {
    method: c.method,
    headers: { authorization: `Bearer ${t.token}`, ...(cliUa ? { "user-agent": cliUa } : {}), ...(c.body ? { "content-type": "application/json" } : {}), ...c.headers },
    ...(c.body ? { body: JSON.stringify(c.body) } : {}),
  });
  await res.arrayBuffer();
  await ledger.flush();
  return { rows: store.written, logs, status: res.status };
}

describe("meta requests are not agent sessions", () => {
  for (const c of META) {
    test(`${c.provider}: ${c.method} ${c.path} makes no row and no session, and logs kind meta`, async () => {
      const kinds: string[] = [];
      const { rows, logs, status } = await send(c, kinds);
      expect(status).toBeLessThan(500);
      expect(rows).toHaveLength(0);
      expect(logs.find((l) => l.event === "request")).toMatchObject({ kind: "meta" });
      expect(kinds).toHaveLength(1);
      expect(kinds[0]).toStartWith(`pool-app|${c.provider}|`);
    });
  }
  for (const c of INFERENCE) {
    test(`${c.provider}: ${c.method} ${c.path} still makes one row with its session, kind inference`, async () => {
      const kinds: string[] = [];
      const { rows, logs } = await send(c, kinds);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: c.provider, sessionKey: FIXED, routeKind: "model" });
      expect(logs.find((l) => l.event === "request")).toMatchObject({ kind: "inference" });
      expect(kinds).toHaveLength(0);
    });
  }
  test("an unknown POST path stays inference, an unknown GET is meta", async () => {
    const post = await send({ provider: "claude", style: "anthropic", method: "POST", path: "/v1/unknown-thing", headers: { "x-claude-code-session-id": FIXED }, body: { x: 1 }, answer: "{}" });
    expect(post.rows).toHaveLength(1);
    expect(post.logs.find((l) => l.event === "request")).toMatchObject({ kind: "inference" });
    for (const [provider, style, path] of [["claude", "anthropic", "/v1/messages/batches"], ["codex", "openai", "/backend-api/codex/unknown"], ["opencode", "openai", "/v1/unknown"], ["grok", "openai", "/v1/unknown"]] as const) {
      const got = await send({ provider, style, method: "GET", path, headers: { "x-session-id": FIXED }, answer: "{}" });
      expect(got.rows).toHaveLength(0);
      expect(got.logs.find((l) => l.event === "request")).toMatchObject({ kind: "meta" });
    }
  });

  test("count_tokens (Anthropic and Gemini) is meta: no row, no affinity lookup or record", async () => {
    const calls: string[] = [];
    const affinity = { enabled: () => true, lookup: async () => (calls.push("lookup"), undefined), reread: async () => (calls.push("reread"), undefined), record: () => (calls.push("record"), true) };
    const kinds: string[] = [];
    const anth = await send({ provider: "claude", style: "anthropic", method: "POST", path: "/v1/messages/count_tokens", headers: { "x-claude-code-session-id": FIXED }, body: { model: "m-synthetic", messages: [] }, answer: '{"input_tokens":5}' }, kinds, { affinity: affinity as unknown as GatewayDeps["affinity"] });
    expect(anth.rows).toHaveLength(0);
    expect(anth.logs.find((l) => l.event === "request")).toMatchObject({ kind: "meta" });
    const gem = await send({ provider: "gemini", style: "gemini", method: "POST", path: "/v1internal:countTokens", headers: {}, body: { project: "SYNTHETIC_FIXTURE-project-x", request: { contents: [], sessionId: FIXED }, model: "models/m-synthetic" }, answer: '{"totalTokens":5}' }, kinds, { affinity: affinity as unknown as GatewayDeps["affinity"] });
    expect(gem.rows).toHaveLength(0);
    expect(gem.logs.find((l) => l.event === "request")).toMatchObject({ kind: "meta" });
    expect(kinds).toHaveLength(2);
    expect(calls).toEqual([]);
    expect(taps).toEqual([]); // a count call is not a tap miss ("absent")
  });

  test("a meta call that the provider billed in tokens keeps its ledger row, with no session key", async () => {
    const got = await send({ provider: "grok", style: "openai", method: "POST", path: "/xai/v1/tokenize-text", headers: { "x-grok-conv-id": FIXED }, body: { text: "x" }, answer: '{"usage":{"prompt_tokens":4,"completion_tokens":1}}' });
    expect(got.rows).toHaveLength(1);
    expect(got.rows[0]).toMatchObject({ inputTokens: 4, outputTokens: 1, routeKind: "side" });
    expect(got.rows[0]!.sessionKey).toBeUndefined();
    expect(got.logs.find((l) => l.event === "request")).toMatchObject({ kind: "meta" });
  });

  test("legacy meta rows with a session key never show in the session view", async () => {
    const store = new MemoryGatewayStore();
    const base = { app: "t3-x", provider: "opencode", identity: "alice", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, sessionKey: FIXED } as const;
    await store.appendUsage([
      { ...base, ts: "2026-12-05T07:00:00.000Z", routeKind: "side" },
      { ...base, ts: "2026-12-05T07:01:00.000Z", routeKind: "account" },
      { ...base, ts: "2026-12-05T07:02:00.000Z", sessionKey: "SYNTHETIC_FIXTURE-real-session", routeKind: "model" },
      { ...base, ts: "2026-12-05T07:03:00.000Z", sessionKey: "SYNTHETIC_FIXTURE-old-session" },
    ]);
    const sessions = await store.usageBySession(new Date("2026-12-05T00:00:00.000Z"));
    expect(sessions.map((s) => s.sessionKey).sort()).toEqual(["SYNTHETIC_FIXTURE-old-session", "SYNTHETIC_FIXTURE-real-session"]);
  });
});
