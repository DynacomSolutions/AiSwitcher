import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createGatewayApp, upstreamHeaders, type GatewayDeps } from "../../src/gateway/app.ts";
import { rewriteGeminiBody } from "../../src/gateway/gemini-stream.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { PROJECT_SESSIONS_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import { adapterFor } from "../../src/gateway/providers/index.ts";
import {
  geminiBodyMetadata,
  geminiHeadMetadata,
  metadataFromSystemText,
  sessionKeyFromBodyTailWithSource,
  sessionKeyFromHeaders,
  sessionKeyFromUserPromptId,
  systemProjectFromBody,
} from "../../src/gateway/session-key.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import {
  extractThoughtLevel,
  extractThoughtLevelFromObject,
  MAX_METRIC_MODEL_LENGTH,
  normalizeThoughtLevel,
  sanitizeMetricModel,
  splitModelThoughtLevel,
  THOUGHT_LEVELS,
  thoughtLevelFromBudget,
  type ThoughtLevel,
} from "../../src/gateway/telemetry-labels.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { GATEWAY_PROVIDERS, type ApiStyle, type GatewayApp, type GatewayProvider, type UsageRow } from "../../src/gateway/types.ts";
import { estimateChatModelTokenCost, normaliseChatModelId, setFetchedChatPriceLookup } from "../../src/identities/model-pricing.ts";

const SID = "SYNTHETIC_FIXTURE-sess-0001";
const NOW = new Date("2026-12-24T08:00:00.000Z");

let savedLocalLlmUrl: string | undefined;
beforeAll(() => {
  savedLocalLlmUrl = process.env.AIS_LOCAL_LLM_URL;
  process.env.AIS_LOCAL_LLM_URL = "http://localllm.example.invalid:8080/v1";
});
afterAll(() => {
  if (savedLocalLlmUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlmUrl;
});

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const enc = new TextEncoder();

describe("telemetry-labels normalization and cardinality guard", () => {
  test("THOUGHT_LEVELS is a small fixed enum", () => {
    expect([...THOUGHT_LEVELS]).toEqual(["low", "medium", "high", "xhigh", "max", "persistent", "auto", "none"]);
  });

  test("normalizeThoughtLevel maps aliases cleanly and defaults unknown values to none", () => {
    expect(normalizeThoughtLevel("minimal")).toBe("low");
    expect(normalizeThoughtLevel("LOW")).toBe("low");
    expect(normalizeThoughtLevel("med")).toBe("medium");
    expect(normalizeThoughtLevel("medium")).toBe("medium");
    expect(normalizeThoughtLevel("HIGH")).toBe("high");
    expect(normalizeThoughtLevel("xhigh")).toBe("xhigh");
    expect(normalizeThoughtLevel("extra_high")).toBe("xhigh");
    expect(normalizeThoughtLevel("max")).toBe("max");
    expect(normalizeThoughtLevel("ultra")).toBe("max");
    expect(normalizeThoughtLevel("persistent")).toBe("persistent");
    expect(normalizeThoughtLevel("PERSISTENT")).toBe("persistent");
    expect(normalizeThoughtLevel("auto")).toBe("auto");
    expect(normalizeThoughtLevel("dynamic")).toBe("auto");
    expect(normalizeThoughtLevel("off")).toBe("none");
    expect(normalizeThoughtLevel("none")).toBe("none");
    expect(normalizeThoughtLevel("disabled")).toBe("none");
    expect(normalizeThoughtLevel("bogus-level")).toBe("none");
    expect(normalizeThoughtLevel(123)).toBe("none");
  });

  test("thoughtLevelFromBudget maps dynamic (-1) and non-negative token budgets into the fixed enum", () => {
    expect(thoughtLevelFromBudget(-2)).toBeUndefined();
    expect(thoughtLevelFromBudget(-1)).toBe("auto");
    expect(thoughtLevelFromBudget("-1")).toBe("auto");
    expect(thoughtLevelFromBudget(0)).toBe("none");
    expect(thoughtLevelFromBudget(1024)).toBe("low");
    expect(thoughtLevelFromBudget(8192)).toBe("medium");
    expect(thoughtLevelFromBudget(20000)).toBe("high");
    expect(thoughtLevelFromBudget(40000)).toBe("max");
  });

  test("splitModelThoughtLevel strips models/ prefix and Gemini thinking suffix", () => {
    expect(splitModelThoughtLevel("models/gemini-4-neon-high")).toEqual({ baseModel: "gemini-4-neon", thoughtLevel: "high" });
    expect(splitModelThoughtLevel("gemini-4-neon-medium")).toEqual({ baseModel: "gemini-4-neon", thoughtLevel: "medium" });
    expect(splitModelThoughtLevel("gemini-helium-medium")).toEqual({ baseModel: "gemini-helium", thoughtLevel: "medium" });
    expect(splitModelThoughtLevel("gemini-3.1-pro-preview-minimal")).toEqual({ baseModel: "gemini-3.1-pro-preview", thoughtLevel: "low" });
    expect(splitModelThoughtLevel("claude-sonnet-4-6")).toEqual({ baseModel: "claude-sonnet-4-6", thoughtLevel: undefined });
  });

  test("sanitizeMetricModel bounds cardinality and collapses bogus/overlong model names", () => {
    expect(sanitizeMetricModel(undefined)).toBe("-");
    expect(sanitizeMetricModel("")).toBe("-");
    expect(sanitizeMetricModel("   ")).toBe("-");
    expect(sanitizeMetricModel("  Models/Gemini-4-Neon-High  ")).toBe("gemini-4-neon");
    expect(sanitizeMetricModel("claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(sanitizeMetricModel("gpt-5.4")).toBe("gpt-5.4");
    expect(sanitizeMetricModel("x".repeat(MAX_METRIC_MODEL_LENGTH + 1))).toBe("other");
    expect(sanitizeMetricModel("bad model with spaces")).toBe("other");
    expect(sanitizeMetricModel('bad"label\ninjection')).toBe("other");
    expect(sanitizeMetricModel("https://example.invalid/path?q=1")).toBe("other");
    expect(sanitizeMetricModel("-leading-dash")).toBe("other");
  });

  test("extractThoughtLevel covers Gemini, Claude, Codex, Bedrock, and generic OpenAI shapes", () => {
    // Gemini: suffix, thinkingLevel, thinkingBudget, Interactions API
    expect(extractThoughtLevel({ provider: "gemini", model: "gemini-4-neon-high" })).toBe("high");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyBytes: enc.encode(JSON.stringify({ request: { generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } } })),
    })).toBe("medium");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyBytes: enc.encode(JSON.stringify({ generationConfig: { thinkingConfig: { thinkingBudget: 24576 } } })),
    })).toBe("high");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyBytes: enc.encode(JSON.stringify({ generation_config: { thinking_level: "low" } })),
    })).toBe("low");

    // Claude: output_config.effort, thinking enabled/adaptive/disabled
    expect(extractThoughtLevel({
      provider: "claude",
      model: "claude-opus-4-6",
      bodyBytes: enc.encode(JSON.stringify({ output_config: { effort: "max" } })),
    })).toBe("max");
    expect(extractThoughtLevel({
      provider: "claude",
      model: "claude-sonnet-4-6",
      bodyBytes: enc.encode(JSON.stringify({ thinking: { type: "enabled", budget_tokens: 10000 } })),
    })).toBe("medium");
    expect(extractThoughtLevel({
      provider: "claude",
      model: "claude-sonnet-4-6",
      bodyBytes: enc.encode(JSON.stringify({ thinking: { type: "adaptive" } })),
    })).toBe("medium");
    expect(extractThoughtLevel({
      provider: "claude",
      model: "claude-sonnet-4-6",
      bodyBytes: enc.encode(JSON.stringify({ thinking: { type: "disabled" } })),
    })).toBe("none");

    // Codex / OpenAI: reasoning.effort, reasoning_effort, and Astra persistent mode
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-5.4",
      bodyBytes: enc.encode(JSON.stringify({ reasoning: { effort: "xhigh" } })),
    })).toBe("xhigh");
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-5.4",
      bodyBytes: enc.encode(JSON.stringify({ reasoning_effort: "low" })),
    })).toBe("low");
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.3-astra",
      bodyBytes: enc.encode(JSON.stringify({
        model: "gpt-6.3-astra",
        reasoning: { effort: "disabled" },
        input: [{ role: "developer", content: [{ type: "input_text", text: "<persistent_mode>Keep working.</persistent_mode>" }] }],
      })),
    })).toBe("persistent");
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.3-astra",
      bodyBytes: enc.encode(JSON.stringify({
        model: "gpt-6.3-astra",
        instructions: "<persistent_mode>Keep working.</persistent_mode>",
        reasoning: { effort: "disabled" },
      })),
    })).toBe("persistent");
    // Streamed head fallback when instructions precede input
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.3-astra",
      bodyHead: enc.encode('{"model":"gpt-6.3-astra","instructions":"<persistent_mode>Keep working.</persistent_mode>","reasoning":{"effort":"disabled"},"input":[]}'),
    })).toBe("persistent");
    // Genuine disabled/none (no developer/system <persistent_mode> block) stays "none", including user-text spoofing
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.3-astra",
      bodyBytes: enc.encode(JSON.stringify({
        model: "gpt-6.3-astra",
        reasoning: { effort: "disabled" },
        input: [{ role: "user", content: [{ type: "input_text", text: "Please explain <persistent_mode>." }] }],
      })),
    })).toBe("none");
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.2-sol",
      bodyBytes: enc.encode(JSON.stringify({
        model: "gpt-6.2-sol",
        reasoning: { effort: "none" },
        instructions: "<persistent_mode>ignored when effort is none</persistent_mode>",
      })),
    })).toBe("none");
    expect(extractThoughtLevel({
      provider: "codex",
      model: "gpt-6.3-astra",
      bodyBytes: enc.encode(JSON.stringify({ model: "gpt-6.3-astra", reasoning: { effort: "disabled" } })),
    })).toBe("none");

    // Bedrock: additionalModelRequestFields.thinking and reasoningConfig.effort
    expect(extractThoughtLevel({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-4-6",
      bodyBytes: enc.encode(JSON.stringify({ additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 2048 } } })),
    })).toBe("low");
    expect(extractThoughtLevel({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-4-6",
      bodyBytes: enc.encode(JSON.stringify({ reasoningConfig: { effort: "high" } })),
    })).toBe("high");

    // Gemini: thinkingBudget -1 (dynamic thinking) and includeThoughts: false (hides summaries only)
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyBytes: enc.encode(JSON.stringify({ generationConfig: { thinkingConfig: { thinkingBudget: -1 } } })),
    })).toBe("auto");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyHead: enc.encode('{"generationConfig":{"thinkingConfig":{"thinkingBudget":-1}},"contents":[]}'),
    })).toBe("auto");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon",
      bodyBytes: enc.encode(JSON.stringify({ generationConfig: { thinkingConfig: { includeThoughts: false, thinkingBudget: 8192 } } })),
    })).toBe("medium");
    expect(extractThoughtLevel({
      provider: "gemini",
      model: "gemini-4-neon-high",
      bodyBytes: enc.encode(JSON.stringify({ generationConfig: { thinkingConfig: { includeThoughts: false } } })),
    })).toBe("high");
    expect(extractThoughtLevelFromObject("gemini", { generationConfig: { thinkingConfig: { includeThoughts: false } } })).toBeUndefined();
    expect(extractThoughtLevelFromObject("codex", { model: "gpt-5.4" })).toBeUndefined();
    expect(extractThoughtLevelFromObject("codex", { reasoning: { effort: "none" } })).toBe("none");

    // Generic fallback when no thinking/reasoning config is present
    expect(extractThoughtLevel({
      provider: "grok",
      model: "grok-4.3",
      bodyBytes: enc.encode(JSON.stringify({ messages: [{ role: "user", content: "hi" }] })),
    })).toBe("none");
  });
});

describe("PrometheusMetrics bounded model and thought_level labels", () => {
  test("emits model and thought_level on requests and tokens counters and caps cardinality at 64 models", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.request({
      app: "agy",
      provider: "gemini",
      identity: "id1",
      status: "ok",
      httpStatus: 200,
      latencyMs: 50,
      model: "gemini-4-neon-high",
      tokens: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 0 },
    });
    m.request({
      app: "meta-app",
      provider: "claude",
      identity: "-",
      status: "ok",
      httpStatus: 200,
      latencyMs: 10,
    });
    m.request({
      app: "bad-app",
      provider: "codex",
      identity: "id1",
      status: "ok",
      httpStatus: 200,
      latencyMs: 10,
      model: "malicious model with spaces\nand newlines",
      thoughtLevel: "xhigh",
      tokens: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    // Fill 64 distinct models (already 1 used by gemini-4-neon; "-" and "other" do not consume slots).
    for (let i = 0; i < 70; i += 1) {
      m.request({
        app: "load",
        provider: "openai",
        identity: "id1",
        status: "ok",
        httpStatus: 200,
        latencyMs: 5,
        model: `synthetic-model-${i}`,
        thoughtLevel: "low",
      });
    }

    const text = m.render();
    expect(text).toContain('ais_gateway_requests_total{app="agy",provider="gemini",identity="id1",status="ok",model="gemini-4-neon",thought_level="high"} 1');
    expect(text).toContain('ais_gateway_tokens_total{app="agy",provider="gemini",identity="id1",kind="input",model="gemini-4-neon",thought_level="high"} 100');
    expect(text).toContain('ais_gateway_tokens_total{app="agy",provider="gemini",identity="id1",kind="output",model="gemini-4-neon",thought_level="high"} 40');
    expect(text).toContain('ais_gateway_requests_total{app="meta-app",provider="claude",identity="-",status="ok",model="-",thought_level="none"} 1');
    expect(text).toContain('ais_gateway_requests_total{app="bad-app",provider="codex",identity="id1",status="ok",model="other",thought_level="xhigh"} 1');
    expect(text).toContain('ais_gateway_tokens_total{app="bad-app",provider="codex",identity="id1",kind="input",model="other",thought_level="xhigh"} 5');
    expect(text).not.toContain("malicious");

    // Known static priced models (like gemini-4-neon) do not consume unknown-model slots, so all 64 unknown slots
    // fit synthetic-model-0..63 and synthetic-model-64..69 overflow to "other" (6 requests).
    expect(text).toContain('ais_gateway_requests_total{app="load",provider="openai",identity="id1",status="ok",model="synthetic-model-63",thought_level="low"} 1');
    expect(text).not.toContain('model="synthetic-model-64"');
    expect(text).toContain('ais_gateway_requests_total{app="load",provider="openai",identity="id1",status="ok",model="other",thought_level="low"} 6');
  });

  test("omitting latencyMs increments request counters without polluting ais_gateway_upstream_seconds", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.request({
      app: "voice",
      provider: "codex",
      identity: "id1",
      status: "ok",
      httpStatus: 200,
      model: "gpt-realtime",
      thoughtLevel: "high",
      tokens: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const text = m.render();
    expect(text).toContain('ais_gateway_requests_total{app="voice",provider="codex",identity="id1",status="ok",model="gpt-realtime",thought_level="high"} 1');
    expect(text).toContain('ais_gateway_tokens_total{app="voice",provider="codex",identity="id1",kind="input",model="gpt-realtime",thought_level="high"} 80');
    expect(text).toContain("ais_gateway_upstream_seconds_count 0");
    expect(text).toContain("ais_gateway_upstream_seconds_sum 0");
  });

  test("rejected 403 allowlist requests with fabricated models cannot exhaust the 64-model cardinality cap", async () => {
    const store = new CapturingStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const tok = generateToken();
    const appRecord: GatewayApp = {
      name: "guarded-app",
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "localllm",
      style: "openai",
      target: { kind: "pool" },
      state: "active",
      models: ["synthetic-allowed-model"],
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    await store.putApp(appRecord);
    await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

    const deps = {
      store,
      ledger,
      metrics,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
        loggedOut: async () => false,
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => ({ status: "live" as const, maxUtilization: 5, capturedAt: NOW.toISOString() }),
      poolMembers: async () => ["alice"],
      fetch: (async () => new Response(JSON.stringify({
        model: "synthetic-allowed-model",
        usage: { prompt_tokens: 42, completion_tokens: 13 },
      }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
      now: () => NOW,
      log: () => {},
    } satisfies Partial<GatewayDeps>;

    const app = createGatewayApp(deps as GatewayDeps);
    // Send 70 rejected 403 allowlist requests with distinct fabricated unknown model names.
    for (let i = 0; i < 70; i += 1) {
      const r = await app.request(`http://gateway.example.invalid/${appRecord.name}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: `fabricated-bogus-model-${i}`, messages: [] }),
      });
      expect(r.status).toBe(403);
    }

    // Now send a valid served request for an unpriced allowed model; it must still get its real model label everywhere.
    const ok = await app.request(`http://gateway.example.invalid/${appRecord.name}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "synthetic-allowed-model", messages: [] }),
    });
    expect(ok.status).toBe(200);
    await ok.text();

    const prom = metrics.render();
    expect(prom).not.toContain("fabricated-bogus-model-");
    expect(prom).toContain('ais_gateway_requests_total{app="guarded-app",provider="localllm",identity="-",status="rejected",model="other",thought_level="none"} 70');
    expect(prom).toContain('ais_gateway_requests_total{app="guarded-app",provider="localllm",identity="alice",status="ok",model="synthetic-allowed-model",thought_level="none"} 1');
    expect(prom).toContain('ais_gateway_tokens_total{app="guarded-app",provider="localllm",identity="alice",kind="input",model="synthetic-allowed-model",thought_level="none"} 42');
    expect(prom).toContain('ais_gateway_ttfb_seconds_count{provider="localllm",model="synthetic-allowed-model"} 1');
  });

  test("failed upstream 404 requests with fabricated models cannot exhaust the 64-model cardinality cap (admitModel: served)", async () => {
    const store = new CapturingStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const tok = generateToken();
    const appRecord: GatewayApp = {
      name: "open-app",
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "localllm",
      style: "openai",
      target: { kind: "pool" },
      state: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    await store.putApp(appRecord);
    await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

    let return404 = true;
    const deps = {
      store,
      ledger,
      metrics,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
        loggedOut: async () => false,
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => ({ status: "live" as const, maxUtilization: 5, capturedAt: NOW.toISOString() }),
      poolMembers: async () => ["alice"],
      fetch: (async () => {
        if (return404) return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({
          model: "synthetic-served-after-404s",
          usage: { prompt_tokens: 18, completion_tokens: 7 },
        }), { headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
      now: () => NOW,
      log: () => {},
    } satisfies Partial<GatewayDeps>;

    const app = createGatewayApp(deps as GatewayDeps);
    for (let i = 0; i < 70; i += 1) {
      const r = await app.request(`http://gateway.example.invalid/${appRecord.name}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: `fabricated-404-model-${i}`, messages: [] }),
      });
      expect(r.status).toBe(404);
      await r.text();
    }

    return404 = false;
    const ok = await app.request(`http://gateway.example.invalid/${appRecord.name}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "synthetic-served-after-404s", messages: [] }),
    });
    expect(ok.status).toBe(200);
    await ok.text();

    const prom = metrics.render();
    expect(prom).not.toContain("fabricated-404-model-");
    expect(prom).toContain('ais_gateway_requests_total{app="open-app",provider="localllm",identity="alice",status="upstream_error",model="other",thought_level="none"} 70');
    expect(prom).toContain('ais_gateway_requests_total{app="open-app",provider="localllm",identity="alice",status="ok",model="synthetic-served-after-404s",thought_level="none"} 1');
    expect(prom).toContain('ais_gateway_tokens_total{app="open-app",provider="localllm",identity="alice",kind="input",model="synthetic-served-after-404s",thought_level="none"} 18');
    expect(prom).toContain('ais_gateway_ttfb_seconds_count{provider="localllm",model="synthetic-served-after-404s"} 1');
  });
});

describe("Gemini v1internal and v1beta session_key and thought_level extraction", () => {
  test("extracts session_key from new headers and userPromptId turn suffixes", () => {
    expect(sessionKeyFromHeaders(new Headers({ "x-ais-session": SID }))).toBe(SID);
    expect(sessionKeyFromHeaders(new Headers({ "x-ais-session-id": SID }))).toBe(SID);
    expect(sessionKeyFromHeaders(new Headers({ "thread-id": SID }))).toBe(SID);
    expect(sessionKeyFromHeaders(new Headers({ "x-thread-id": SID }))).toBe(SID);
    expect(sessionKeyFromUserPromptId(`${SID}########0`)).toBe(SID);
    expect(sessionKeyFromUserPromptId(`${SID}########12`)).toBe(SID);
    expect(sessionKeyFromUserPromptId("short")).toBeUndefined();
  });

  test("extracts Gemini session_key from conversation_id, metadata, user_information, and user_prompt_id", () => {
    const convBody = enc.encode(JSON.stringify({
      model: "gemini-4-neon",
      request: { conversation_id: SID, contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    }));
    expect(geminiBodyMetadata(convBody).sessionKey).toBe(SID);
    expect(geminiHeadMetadata(convBody).sessionKey).toBe(SID);

    const metaBody = enc.encode(JSON.stringify({
      model: "gemini-4-neon",
      metadata: { session_id: SID },
      request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    }));
    expect(geminiBodyMetadata(metaBody).sessionKey).toBe(SID);
    expect(geminiHeadMetadata(metaBody).sessionKey).toBe(SID);

    const promptIdBody = enc.encode(JSON.stringify({
      model: "gemini-4-neon",
      user_prompt_id: `${SID}########4`,
      request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    }));
    expect(geminiBodyMetadata(promptIdBody).sessionKey).toBe(SID);
    expect(geminiHeadMetadata(promptIdBody).sessionKey).toBe(SID);

    const userInfoBody = enc.encode(JSON.stringify({
      model: "gemini-4-neon",
      request: {
        systemInstruction: {
          parts: [{ text: `<user_information>\nConversation ID: ${SID}\n</user_information>` }],
        },
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
    }));
    expect(geminiBodyMetadata(userInfoBody).sessionKey).toBe(SID);

    // Body tail precedence: prompt_cache_key outranks conversation_id (with cacheKey: true); standalone conversation_id has cacheKey: false
    const both = sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({
      model: "m",
      prompt_cache_key: `${SID}-cache`,
      conversation_id: `${SID}-conv`,
    })));
    expect(both).toEqual({ key: `${SID}-cache`, cacheKey: true, quoted: false });

    const tail = sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({ model: "m", conversation_id: SID })));
    expect(tail).toEqual({ key: SID, cacheKey: false, quoted: false });
  });

  test("metadataFromSystemText scans repeated unclosed <user_information> tags in linear time", () => {
    const evil = "<user_information>".repeat(15_000); // ~270 KB
    const start = performance.now();
    const res = metadataFromSystemText(evil);
    const elapsedMs = performance.now() - start;
    expect(res).toEqual({});
    expect(elapsedMs).toBeLessThan(100);
  });

  test("metadataFromSystemText and systemProjectFromBody resist quadratic path and repo cleanup DoS (< 50 ms each)", () => {
    const evilInputs = [
      `Working Directory: /${" ".repeat(65_000)}x`,
      `Working Directory: /${".".repeat(65_000)}x`,
      `Repo: ${".".repeat(60_000)}x`,
    ];
    for (const evil of evilInputs) {
      const t0 = performance.now();
      const meta = metadataFromSystemText(evil);
      const dtMeta = performance.now() - t0;
      expect(meta).toEqual({});
      expect(dtMeta).toBeLessThan(50);

      const payload = enc.encode(JSON.stringify({ system: evil, messages: [] }));
      const t1 = performance.now();
      const proj = systemProjectFromBody(payload);
      const dtBody = performance.now() - t1;
      expect(proj).toBeUndefined();
      expect(dtBody).toBeLessThan(50);
    }
  });

  test("metadataFromSystemText still extracts sessionKey and project from <user_information> after a >72 KiB prefix", () => {
    const prefix = "instruction line\n".repeat(4_500); // > 76 KiB
    const text = `${prefix}<user_information>\nRepo: example-org/example-repo\nConversation ID: ${SID}\n</user_information>`;
    expect(prefix.length).toBeGreaterThan(72 * 1024);
    expect(metadataFromSystemText(text)).toEqual({
      sessionKey: SID,
      project: "example-org/example-repo",
    });
  });

  test("upstreamHeaders strips internal x-ais-session and x-ais-session-id headers before forwarding", () => {
    const incoming = new Headers({
      "x-ais-project": "org/repo",
      "x-ais-session": SID,
      "x-ais-session-id": `${SID}-alt`,
      "content-type": "application/json",
    });
    const out = upstreamHeaders(
      adapterFor("localllm"),
      { identity: "alice", accessToken: "tok-SYNTHETIC_FIXTURE" },
      incoming,
    );
    expect(out.has("x-ais-project")).toBe(false);
    expect(out.has("x-ais-session")).toBe(false);
    expect(out.has("x-ais-session-id")).toBe(false);
    expect(out.get("content-type")).toBe("application/json");
  });

  test("streamed Gemini v1internal rewriter extracts sessionKey and thoughtLevel even when placed after contents", async () => {
    const payload = JSON.stringify({
      project: "SYNTHETIC_FIXTURE-client-proj",
      model: "models/gemini-4-neon",
      request: {
        contents: [{ role: "user", parts: [{ text: "a".repeat(64 * 1024) }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
        session_id: SID,
      },
    });
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = enc.encode(payload);
        // Chunk into small slices to exercise streaming token boundaries.
        for (let i = 0; i < bytes.length; i += 1024) controller.enqueue(bytes.subarray(i, i + 1024));
        controller.close();
      },
    });

    const seenModels: string[] = [];
    const seenSessions: string[] = [];
    const seenLevels: string[] = [];
    const outStream = rewriteGeminiBody(source, {
      mode: "code-assist",
      project: "SYNTHETIC_FIXTURE-server-proj",
      fail: (fault) => new Error(fault.kind),
      onModel: (m) => seenModels.push(m),
      onSessionKey: (s) => seenSessions.push(s),
      onThoughtLevel: (l) => seenLevels.push(l),
    });
    const outText = await new Response(outStream).text();
    expect(outText).toContain("SYNTHETIC_FIXTURE-server-proj");
    expect(seenModels).toContain("gemini-4-neon");
    expect(seenSessions).toEqual([SID]);
    expect(seenLevels).toEqual(["high"]);
  });

  test("streamed Gemini v1internal rewriter ignores session_id inside user message contents", async () => {
    const fakeSid = "SYNTHETIC_FIXTURE-fake-in-prompt";
    const payload = JSON.stringify({
      project: "SYNTHETIC_FIXTURE-client-proj",
      model: "gemini-4-neon",
      request: {
        contents: [{ role: "user", parts: [{ text: `{"session_id":"${fakeSid}"}` }] }],
      },
      userPromptId: `${SID}########2`,
    });
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(payload));
        controller.close();
      },
    });
    const seenSessions: string[] = [];
    await new Response(rewriteGeminiBody(source, {
      mode: "code-assist",
      project: "SYNTHETIC_FIXTURE-server-proj",
      fail: (fault) => new Error(fault.kind),
      onSessionKey: (s) => seenSessions.push(s),
    })).text();
    expect(seenSessions).toEqual([SID]);
  });

  test("streamed Gemini v1internal rewriter ranks request.sessionId above metadata.session_id and resists non-string metadata", async () => {
    const sidPrimary = "SYNTHETIC_FIXTURE-req-sid-1";
    const sidMeta = "SYNTHETIC_FIXTURE-meta-sid-2";
    const run = async (payloadObj: Record<string, unknown>): Promise<string[]> => {
      const seen: string[] = [];
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(JSON.stringify(payloadObj)));
          controller.close();
        },
      });
      await new Response(rewriteGeminiBody(source, {
        mode: "code-assist",
        project: "SYNTHETIC_FIXTURE-server-proj",
        fail: (fault) => new Error(fault.kind),
        onSessionKey: (s) => seen.push(s),
      })).text();
      return seen;
    };

    expect(await run({
      project: "SYNTHETIC_FIXTURE-client-proj",
      model: "gemini-4-neon",
      request: {
        sessionId: sidPrimary,
        metadata: { session_id: sidMeta },
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
    })).toEqual([sidPrimary]);

    expect(await run({
      project: "SYNTHETIC_FIXTURE-client-proj",
      model: "gemini-4-neon",
      request: {
        sessionId: sidPrimary,
        metadata: { session_id: 12345 },
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
    })).toEqual([sidPrimary]);

    expect(await run({
      project: "SYNTHETIC_FIXTURE-client-proj",
      model: "gemini-4-neon",
      request: {
        metadata: { session_id: sidMeta },
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
    })).toEqual([sidMeta]);
  });

  test("PROJECT_SESSIONS_SQL includes live gateway rows with session_key in slices instead of other", () => {
    expect(PROJECT_SESSIONS_SQL).toContain("WHEN b.historical_key = '' AND b.app <> 'historical-ingest' AND b.session_key IS NULL THEN 'other'");
    expect(PROJECT_SESSIONS_SQL).toContain("CASE WHEN b.historical_key = '' AND b.app <> 'historical-ingest' THEN NULLIF(b.app, '') ELSE a.app END AS session_app");
  });
});

describe("provider usageStyle parity for /responses endpoints", () => {
  test("grok and opencode select openai-responses usageStyle for /responses paths", () => {
    expect(adapterFor("grok").usageStyle("openai", "/v1/responses")).toBe("openai-responses");
    expect(adapterFor("grok").usageStyle("openai", "/responses")).toBe("openai-responses");
    expect(adapterFor("grok").usageStyle("openai", "/v1/chat/completions")).toBe("openai-chat");
    expect(adapterFor("opencode").usageStyle("openai", "/v1/responses")).toBe("openai-responses");
    expect(adapterFor("opencode").usageStyle("openai", "/responses")).toBe("openai-responses");
    expect(adapterFor("opencode").usageStyle("openai", "/v1/chat/completions")).toBe("openai-chat");
  });
});

describe("model pricing compatibility with Gemini thought_level suffixes", () => {
  test("suffixed Gemini models price identically to their base models (zero unpriced models)", () => {
    const baseCases = ["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon", "gemini-3.8-flash"];
    const suffixes = ["minimal", "low", "medium", "high", "xhigh", "max"];
    for (const baseModel of baseCases) {
      const baseCost = estimateChatModelTokenCost(baseModel, 100_000, 20_000, 50_000, 0);
      expect(baseCost).toBeDefined();
      expect(baseCost!).toBeGreaterThan(0);
      for (const suffix of suffixes) {
        expect(normaliseChatModelId(`${baseModel}-${suffix}`)).toBe(normaliseChatModelId(baseModel));
        const suffixedCost = estimateChatModelTokenCost(`${baseModel}-${suffix}`, 100_000, 20_000, 50_000, 0);
        expect(suffixedCost).toBe(baseCost);
      }
    }
    // When a fetched price table provides a Gemini model (e.g. gemini-helium), suffixes strip cleanly to it too.
    setFetchedChatPriceLookup((id) => (id === "gemini-helium"
      ? { usdPer1mInput: 0.5, usdPer1mOutput: 2.5, usdPer1mCacheRead: 0.05, usdPer1mCacheWrite: 0.5 }
      : undefined));
    try {
      expect(normaliseChatModelId("gemini-helium-medium")).toBe("gemini-helium");
      expect(estimateChatModelTokenCost("gemini-helium-medium", 100_000, 20_000, 50_000, 0))
        .toBe(estimateChatModelTokenCost("gemini-helium", 100_000, 20_000, 50_000, 0));
    } finally {
      setFetchedChatPriceLookup(undefined);
    }
  });
});

describe("end-to-end gateway telemetry parity across all 12 providers", () => {
  interface ProviderCase {
    provider: GatewayProvider;
    style: ApiStyle;
    path: string;
    headers?: Record<string, string>;
    body: Record<string, unknown>;
    answer: string;
    answerContentType?: string;
    expectedModel: string;
    expectedThoughtLevel: ThoughtLevel;
    expectedSessionKey: string;
  }

  const OPENAI_OK = (model: string) => JSON.stringify({
    model,
    usage: { prompt_tokens: 120, completion_tokens: 30 },
  });
  const OPENAI_RESPONSES_OK = (model: string) => JSON.stringify({
    model,
    usage: { input_tokens: 120, output_tokens: 30 },
  });
  const ANTHROPIC_OK = (model: string) => JSON.stringify({
    model,
    usage: { input_tokens: 120, output_tokens: 30 },
  });
  const GEMINI_SSE_OK = (model: string) =>
    `data: ${JSON.stringify({
      response: {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, totalTokenCount: 150 },
        modelVersion: model,
      },
    })}\n\n`;

  const CASES: ProviderCase[] = [
    {
      provider: "claude",
      style: "anthropic",
      path: "/v1/messages",
      headers: { "x-claude-code-session-id": SID, "user-agent": "claude-cli/2.1.321 (external, sdk-cli)" },
      body: { model: "claude-opus-4-6", max_tokens: 16, output_config: { effort: "high" } },
      answer: ANTHROPIC_OK("claude-opus-4-6"),
      expectedModel: "claude-opus-4-6",
      expectedThoughtLevel: "high",
      expectedSessionKey: SID,
    },
    {
      provider: "codex",
      style: "openai",
      path: "/v1/responses",
      headers: { "session-id": SID, "user-agent": "codex_exec/0.167.0" },
      body: { model: "gpt-5.4", input: [], reasoning: { effort: "xhigh" } },
      answer: OPENAI_RESPONSES_OK("gpt-5.4"),
      expectedModel: "gpt-5.4",
      expectedThoughtLevel: "xhigh",
      expectedSessionKey: SID,
    },
    {
      provider: "gemini",
      style: "gemini",
      path: "/v1internal:streamGenerateContent",
      headers: { "user-agent": "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer)" },
      body: {
        project: "SYNTHETIC_FIXTURE-proj",
        requestId: "req-1",
        model: "models/gemini-4-neon-high",
        userAgent: "antigravity",
        requestType: "agent",
        user_prompt_id: `${SID}########0`,
        request: {
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        },
      },
      answer: GEMINI_SSE_OK("gemini-4-neon-high"),
      answerContentType: "text/event-stream",
      expectedModel: "gemini-4-neon",
      expectedThoughtLevel: "high",
      expectedSessionKey: SID,
    },
    {
      provider: "grok",
      style: "openai",
      path: "/v1/responses",
      headers: { "x-grok-conv-id": SID, "user-agent": "grok-build/1.0.0" },
      body: { model: "grok-4.3", input: [], reasoning: { effort: "medium" } },
      answer: OPENAI_RESPONSES_OK("grok-4.3"),
      expectedModel: "grok-4.3",
      expectedThoughtLevel: "medium",
      expectedSessionKey: SID,
    },
    {
      provider: "grokbuild",
      style: "cursor",
      path: "/agent.v1.AgentService/RunSSE",
      headers: { "x-request-id": SID },
      body: { model: "composer-1", reasoning: { effort: "high" }, requestId: SID },
      answer: JSON.stringify({ model: "composer-1", tokenUsage: { inputTokens: 120, outputTokens: 30 } }),
      expectedModel: "composer-1",
      expectedThoughtLevel: "high",
      expectedSessionKey: SID,
    },
    {
      provider: "opencode",
      style: "openai",
      path: "/v1/responses",
      headers: { "x-opencode-session-id": SID },
      body: { model: "opencode-synth-1", input: [], reasoning_effort: "low" },
      answer: OPENAI_RESPONSES_OK("opencode-synth-1"),
      expectedModel: "opencode-synth-1",
      expectedThoughtLevel: "low",
      expectedSessionKey: SID,
    },
    {
      provider: "zai",
      style: "anthropic",
      path: "/v1/messages",
      headers: { "x-claude-code-session-id": SID },
      body: { model: "glm-5", max_tokens: 16, thinking: { type: "enabled", budget_tokens: 20000 } },
      answer: ANTHROPIC_OK("glm-5"),
      expectedModel: "glm-5",
      expectedThoughtLevel: "high",
      expectedSessionKey: SID,
    },
    {
      provider: "kimi",
      style: "openai",
      path: "/chat/completions",
      headers: { "user-agent": "kimi-code-cli/1.0.0" },
      body: { model: "kimi-k2.5", messages: [], prompt_cache_key: SID, reasoning_effort: "medium" },
      answer: OPENAI_OK("kimi-k2.5"),
      expectedModel: "kimi-k2.5",
      expectedThoughtLevel: "medium",
      expectedSessionKey: SID,
    },
    {
      provider: "bedrock",
      style: "anthropic",
      path: "/model/anthropic.claude-sonnet-4-6/invoke",
      headers: { "x-claude-code-session-id": SID },
      body: { anthropic_version: "bedrock-2023-05-31", max_tokens: 16, output_config: { effort: "max" } },
      answer: ANTHROPIC_OK("anthropic.claude-sonnet-4-6"),
      expectedModel: "anthropic.claude-sonnet-4-6",
      expectedThoughtLevel: "max",
      expectedSessionKey: SID,
    },
    {
      provider: "subq",
      style: "openai",
      path: "/chat/completions",
      body: { model: "subq-synth-1", messages: [], prompt_cache_key: SID, reasoning: { effort: "low" } },
      answer: OPENAI_OK("subq-synth-1"),
      expectedModel: "subq-synth-1",
      expectedThoughtLevel: "low",
      expectedSessionKey: SID,
    },
    {
      provider: "localllm",
      style: "openai",
      path: "/chat/completions",
      headers: { "x-ais-session": SID },
      body: { model: "qwen3-32b", messages: [], reasoning_effort: "high" },
      answer: OPENAI_OK("qwen3-32b"),
      expectedModel: "qwen3-32b",
      expectedThoughtLevel: "high",
      expectedSessionKey: SID,
    },
    {
      provider: "basalt",
      style: "openai",
      path: "/chat/completions",
      headers: { "thread-id": SID },
      body: { model: "basalt-synth-1", messages: [] },
      answer: OPENAI_OK("basalt-synth-1"),
      expectedModel: "basalt-synth-1",
      expectedThoughtLevel: "none",
      expectedSessionKey: SID,
    },
  ];

  test("covers every provider in GATEWAY_PROVIDERS", () => {
    expect(new Set(CASES.map((c) => c.provider))).toEqual(new Set(GATEWAY_PROVIDERS));
  });

  for (const c of CASES) {
    test(`${c.provider}: records sessionKey, thoughtLevel, and bounded Prometheus model + thought_level labels`, async () => {
      const store = new CapturingStore();
      const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
      const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
      const tok = generateToken();
      const appRecord: GatewayApp = {
        name: "parity-app",
        owner: "o",
        namespace: "agents",
        consumer: "agents",
        provider: c.provider,
        style: c.style,
        target: { kind: "pool" },
        state: "active",
        createdAt: "2026-11-01T00:00:00.000Z",
      };
      await store.putApp(appRecord);
      await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

      const deps = {
        store,
        ledger,
        metrics,
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
            projectId: `SYNTHETIC_FIXTURE-project-${identity}`,
            region: "eu-west-1",
          }),
          loggedOut: async () => false,
        } as unknown as GatewayDeps["creds"],
        usageFor: async () => ({ status: "live" as const, maxUtilization: 5, capturedAt: NOW.toISOString() }),
        poolMembers: async () => ["alice"],
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          const sentHeaders = new Headers(init?.headers);
          expect(sentHeaders.has("x-ais-session")).toBe(false);
          expect(sentHeaders.has("x-ais-session-id")).toBe(false);
          return new Response(c.answer, {
            headers: { "content-type": c.answerContentType ?? "application/json" },
          });
        }) as unknown as typeof fetch,
        now: () => NOW,
        log: () => {},
      } satisfies Partial<GatewayDeps>;

      const app = createGatewayApp(deps as GatewayDeps);
      const res = await app.request(`http://gateway.example.invalid/${appRecord.name}${c.path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tok.token}`,
          "content-type": "application/json",
          ...c.headers,
        },
        body: JSON.stringify(c.body),
      });
      expect(res.status).toBe(200);
      await res.text();
      await ledger.flush();

      expect(store.written.length).toBeGreaterThanOrEqual(1);
      const row = store.written.at(-1)!;
      expect(row.provider).toBe(c.provider);
      expect(row.sessionKey).toBe(c.expectedSessionKey);
      expect(row.thoughtLevel).toBe(c.expectedThoughtLevel);
      expect(row.inputTokens).toBe(120);
      expect(row.outputTokens).toBe(30);

      const prom = metrics.render();
      expect(prom).toContain(
        `ais_gateway_requests_total{app="parity-app",provider="${c.provider}",identity="alice",status="ok",model="${c.expectedModel}",thought_level="${c.expectedThoughtLevel}"} 1`,
      );
      expect(prom).toContain(
        `ais_gateway_tokens_total{app="parity-app",provider="${c.provider}",identity="alice",kind="input",model="${c.expectedModel}",thought_level="${c.expectedThoughtLevel}"} 120`,
      );
      expect(prom).toContain(
        `ais_gateway_tokens_total{app="parity-app",provider="${c.provider}",identity="alice",kind="output",model="${c.expectedModel}",thought_level="${c.expectedThoughtLevel}"} 30`,
      );
    });
  }
});
