import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";
import { sessionKeyFromGeminiBody } from "../../src/gateway/session-key.ts";

/**
 * Owner rule: every gateway request row carries the client's session id and the account (pool member) that served it, for every
 * provider. Each case sends one request the way that client sends it, to a two-member pool where the SECOND member has the most
 * headroom, so a row that named the first member or the pool would fail.
 */
const SID = "SYNTHETIC_FIXTURE-session-0001";
const NOW = new Date("2026-12-05T08:00:00.000Z");
let savedLocalLlmUrl: string | undefined;
beforeAll(() => {
  savedLocalLlmUrl = process.env.AIS_LOCAL_LLM_URL;
  process.env.AIS_LOCAL_LLM_URL = "http://localllm.example.invalid:8080/v1";
});
afterAll(() => {
  if (savedLocalLlmUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlmUrl;
});
const live = (u: number) => ({ status: "live" as const, maxUtilization: u, capturedAt: NOW.toISOString() });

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
  path: string;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
  /** A body written as text, for a field that must sit before the end of a long body. */
  rawBody?: string;
  answer: string;
  /** The answer by member (read from the bearer token), instead of the same answer for every member. */
  by?: (member: string) => Response;
  /** The members' usage readings, instead of the default (bob has the most headroom, alice next). */
  usage?: Record<string, number>;
  /** Optional explicit reservePercent below 100. */
  reservePercent?: number;
}

const OPENAI_ANSWER = '{"model":"m-synthetic","usage":{"prompt_tokens":3,"completion_tokens":2}}';
const ANTHROPIC_ANSWER = '{"model":"m-synthetic","usage":{"input_tokens":3,"output_tokens":2}}';
const GEMINI_ANSWER = `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }, modelVersion: "m-synthetic" } })}\n\n`;
const geminiEnvelope = (request: Record<string, unknown>) => ({ project: "SYNTHETIC_FIXTURE-project-x", requestId: "r", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], ...request }, model: "models/m-synthetic", userAgent: "x", requestType: "agent" });

/** What each client sends for its session. A tool with no id is in `NO_ID`. */
const CASES: Case[] = [
  { provider: "claude", style: "anthropic", path: "/v1/messages", headers: { "x-claude-code-session-id": SID, "user-agent": "claude-cli/2.1.321 (external, sdk-cli)" }, body: { model: "m-synthetic", max_tokens: 1 }, answer: ANTHROPIC_ANSWER },
  { provider: "claude", style: "anthropic", path: "/v1/messages", body: { model: "m-synthetic", metadata: { user_id: JSON.stringify({ device_id: "d", session_id: SID }) } }, answer: ANTHROPIC_ANSWER },
  { provider: "codex", style: "openai", path: "/v1/responses", headers: { "session-id": SID, "user-agent": "codex_exec/0.167.0" }, body: { model: "m-synthetic", input: [] }, answer: OPENAI_ANSWER },
  { provider: "codex", style: "openai", path: "/v1/responses", body: { model: "m-synthetic", input: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
  { provider: "opencode", style: "openai", path: "/v1/chat/completions", headers: { "x-opencode-session-id": SID, "x-session-id": "SYNTHETIC_FIXTURE-affinity", "x-opencode-session": "SYNTHETIC_FIXTURE-affinity" }, body: { model: "m-synthetic", messages: [] }, answer: OPENAI_ANSWER },
  { provider: "opencode", style: "openai", path: "/v1/chat/completions", headers: { "x-opencode-session": SID }, body: { model: "m-synthetic", messages: [] }, answer: OPENAI_ANSWER },
  { provider: "grok", style: "openai", path: "/v1/chat/completions", headers: { "x-grok-conv-id": SID }, body: { model: "m-synthetic", messages: [] }, answer: OPENAI_ANSWER },
  { provider: "kimi", style: "openai", path: "/chat/completions", body: { model: "m-synthetic", messages: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
  { provider: "kimi", style: "anthropic", path: "/v1/messages", headers: { "x-claude-code-session-id": SID }, body: { model: "m-synthetic", max_tokens: 1 }, answer: ANTHROPIC_ANSWER },
  { provider: "zai", style: "openai", path: "/chat/completions", body: { model: "m-synthetic", messages: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
  { provider: "zai", style: "anthropic", path: "/v1/messages", headers: { "x-claude-code-session-id": SID }, body: { model: "m-synthetic", max_tokens: 1 }, answer: ANTHROPIC_ANSWER },
  { provider: "subq", style: "openai", path: "/chat/completions", body: { model: "m-synthetic", messages: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
  { provider: "bedrock", style: "anthropic", path: "/model/m-synthetic/invoke", headers: { "x-claude-code-session-id": SID }, body: { anthropic_version: "bedrock-2023-05-31", max_tokens: 1 }, answer: ANTHROPIC_ANSWER },
  { provider: "gemini", style: "gemini", path: "/v1internal:generateContent", body: geminiEnvelope({ sessionId: SID }), answer: GEMINI_ANSWER },
  { provider: "gemini", style: "gemini", path: "/v1internal:generateContent", body: geminiEnvelope({ session_id: SID }), answer: GEMINI_ANSWER },
  { provider: "grokbuild", style: "cursor", path: "/agent.v1.AgentService/RunSSE", headers: { "x-request-id": SID }, body: { requestId: SID }, answer: '{"tokenUsage":{"inputTokens":2,"outputTokens":1}}' },
  { provider: "localllm", style: "openai", path: "/chat/completions", body: { model: "m-synthetic", messages: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
  { provider: "basalt", style: "openai", path: "/chat/completions", body: { model: "m-synthetic", messages: [], prompt_cache_key: SID }, answer: OPENAI_ANSWER },
];

async function rowFor(c: Case, members: string[] = ["alice", "bob"]): Promise<{ rows: UsageRow[]; logs: Array<Record<string, unknown>> }> {
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const t = generateToken();
  const app: GatewayApp = { name: "pool-app", owner: "o", namespace: "agents", consumer: "agents", provider: c.provider, style: c.style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...(c.reservePercent !== undefined ? { reservePercent: c.reservePercent } : {}) };
  await store.putApp(app);
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const logs: Array<Record<string, unknown>> = [];
  const deps = {
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-project-${identity}`, region: "eu-west-1" }), loggedOut: async () => false } as unknown as GatewayDeps["creds"],
    usageFor: async (_p: string, id: string) => live(c.usage?.[id] ?? (id === "bob" ? 5 : 70)),
    poolMembers: async () => members,
    fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const member = /tok-(\w+?)-SYNTHETIC/.exec(headers.get("authorization") ?? "")?.[1] ?? "";
      if (c.provider === "opencode") expect(headers.get("x-opencode-session")).toBe(SID);
      if (c.by) return c.by(member);
      return new Response(c.answer, { headers: { "content-type": c.provider === "gemini" ? "text/event-stream" : "application/json" } });
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line: string) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not JSON
      }
    },
    sleep: async () => {},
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
    method: "POST",
    headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", ...(cliUa ? { "user-agent": cliUa } : {}), ...c.headers },
    body: c.rawBody ?? JSON.stringify(c.body),
  });
  await res.arrayBuffer();
  await ledger.flush();
  return { rows: store.written, logs };
}

describe("ledger: session and serving account per request, every provider", () => {
  test("the case table covers every gateway provider", () => {
    expect(new Set(CASES.map((c) => c.provider))).toEqual(new Set(GATEWAY_PROVIDERS));
  });
  for (const c of CASES) {
    test(`${c.provider} (${c.style}): ${c.path} keeps the client's session id and the member that served it`, async () => {
      const { rows, logs } = await rowFor(c);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: c.provider, identity: "bob", sessionKey: SID, status: "ok" });
      expect(logs.find((l) => l.event === "request")).toMatchObject({ identity: "bob" });
    });
  }
});

describe("Gemini session id inside a long body", () => {
  test("a sessionId before the last 4 KiB is read by the whole-body parse", () => {
    const body = JSON.stringify(geminiEnvelope({ sessionId: SID, padding: "x".repeat(10_000) }));
    expect(sessionKeyFromGeminiBody(new TextEncoder().encode(body))).toBe(SID);
    expect(sessionKeyFromGeminiBody(new TextEncoder().encode("not json"))).toBeUndefined();
  });
});

const CLAUDE_QUOTA = (): Response => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"synthetic"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "3600", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": "1796461200" } });

describe("ledger: the account of a retried or failed-over request", () => {
  const claude: Case = { provider: "claude", style: "anthropic", path: "/v1/messages", headers: { "x-claude-code-session-id": SID }, body: { model: "m-synthetic", max_tokens: 1 }, answer: ANTHROPIC_ANSWER };

  test("the first member is out of quota: the failed attempt and the final answer are both recorded with distinct attempt keys", async () => {
    const { rows } = await rowFor({ ...claude, by: (m) => (m === "bob" ? CLAUDE_QUOTA() : new Response(ANTHROPIC_ANSWER, { headers: { "content-type": "application/json" } })) });
    expect(rows.map((r) => [r.identity, r.sessionKey, r.status, r.httpStatus, r.attempt])).toEqual([
      ["bob", SID, "upstream_error", 429, 1],
      ["alice", SID, "ok", 200, 2],
    ]);
    expect(rows[0]!.attemptKey).toBeTruthy();
    expect(rows[1]!.attemptKey).toBeTruthy();
    expect(rows[0]!.attemptKey).not.toBe(rows[1]!.attemptKey);
  });

  test("every member answers with a quota refusal: each attempt is recorded and the final row keeps the session and names the last member, never the pool", async () => {
    const { rows } = await rowFor({ ...claude, by: () => CLAUDE_QUOTA() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sessionKey: SID, status: "upstream_error", httpStatus: 429, attempt: 1 });
    expect(rows[1]!.sessionKey).toBe(SID);
    expect(rows[1]!.attempt).toBe(2);
    expect(rows[0]!.attemptKey).not.toBe(rows[1]!.attemptKey);
    expect(rows[1]!.identity).not.toBe("-");
    expect(rows[1]!.identity).not.toBe("pool-app");
    expect(["alice", "bob"]).toContain(rows[1]!.identity);
  });

  test("no member could be tried (no headroom for any): the row keeps the session and has no account", async () => {
    const { rows } = await rowFor({ ...claude, reservePercent: 90, usage: { alice: 100, bob: 100 } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identity: "-", sessionKey: SID, status: "rejected", httpStatus: 429 });
  });

  test("Gemini: the first member is out of quota, so the failover member that answered is recorded with the agy session id, and the refused attempt keeps its own row", async () => {
    const quota = JSON.stringify({ error: { code: 429, message: "m", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } }] } });
    const gem: Case = { provider: "gemini", style: "gemini", path: "/v1internal:generateContent", body: geminiEnvelope({ sessionId: SID }), answer: GEMINI_ANSWER };
    const { rows, logs } = await rowFor({ ...gem, by: (m) => (m === "bob" ? new Response(quota, { status: 429, headers: { "content-type": "application/json" } }) : new Response(GEMINI_ANSWER, { headers: { "content-type": "text/event-stream" } })) });
    // The refused attempt keeps a status-only row of its own (`noteRefusedAttempt`), with the same session id. The answer's row names the member that gave it.
    expect(rows.map((r) => [r.identity, r.sessionKey, r.status, r.httpStatus])).toEqual([["bob", SID, "upstream_error", 429], ["alice", SID, "ok", 200]]);
    expect(logs.find((l) => l.event === "request")).toMatchObject({ identity: "alice" });
  });
});
